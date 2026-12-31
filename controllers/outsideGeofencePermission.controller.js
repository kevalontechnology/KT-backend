const mongoose = require("mongoose");
const Attendance = require("../models/Attendance");
const Department = require("../models/Department");
const OutsideGeofencePermission = require("../models/OutsideGeofencePermission");
const { recordAuditEvent } = require("../services/auditLog.service");
const { createNotification } = require("../services/notification.service");
const {
  acquireAttendancePermissionLock,
  expireEndedPermissions,
  getActiveAttendance,
  getActiveOutsidePermission,
  getAuthenticatedIdentity,
  getAuthorizedApproverIds,
  isAuthorizedApprover,
  releaseAttendancePermissionLock,
} = require("../services/outsideGeofencePermission.service");

const respondError = (res, status, code, message) =>
  res.status(status).json({ success: false, errorCode: code, message });

const getPermissionId = (req) => req.params?.permissionId || req.params?.id;

const parseTimestamp = (value) => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    return null;
  }
  const datePart = value.slice(0, 10);
  const validDate = new Date(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(validDate.getTime()) || validDate.toISOString().slice(0, 10) !== datePart) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const getPermissionSource = (req) => {
  const source = String(req.headers?.["x-client-platform"] || "").toLowerCase();
  if (source) {
    return /mobile|android|ios|flutter/.test(source) ? "MOBILE" : "WEB";
  }
  const userAgent = String(req.headers?.["user-agent"] || "").toLowerCase();
  return /mobile|android|ios|flutter/.test(userAgent) ? "MOBILE" : "WEB";
};

const getPagination = (query) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
};

const toResponse = (permission, now = new Date()) => {
  const value = typeof permission.toObject === "function" ? permission.toObject() : permission;
  const expired = value.status === "APPROVED" && new Date(value.endAt) <= now;
  return {
    ...value,
    status: expired ? "EXPIRED" : value.status,
    isActive: value.status === "APPROVED" &&
      new Date(value.startAt) <= now &&
      new Date(value.endAt) > now,
  };
};

const toHistoryResponse = (permission, departmentNames, now) => {
  const response = toResponse(permission, now);
  const employee = response.employeeId;
  if (!employee || typeof employee !== "object") return response;

  const departmentId = employee.department?._id || employee.department;
  const department = departmentNames.get(String(departmentId)) ||
    employee.department?.departmentName ||
    employee.department?.name ||
    employee.department ||
    null;
  const nameParts = String(employee.name || "").trim().split(/\s+/);
  const requester = {
    ...employee,
    firstName: employee.firstName || nameParts[0] || "",
    lastName: employee.lastName || nameParts.slice(1).join(" "),
    department,
    departmentName: department,
  };

  return { ...response, employeeId: requester, userId: requester };
};

const notifyUser = async ({ userId, companyId, type, title, message, permission }) =>
  createNotification({
    userId,
    companyId,
    type,
    title,
    message,
    channel: "PUSH",
    meta: {
      referenceId: String(permission._id),
      permissionId: String(permission._id),
      referenceType: "OUTSIDE_GEOFENCE_PERMISSION",
      status: permission.status,
    },
  });

const writeAudit = (req, employee, permission, action, status) =>
  recordAuditEvent({
    req,
    companyId: employee.companyId,
    module: "ATTENDANCE",
    action,
    actionType: `OUTSIDE_GEOFENCE_PERMISSION_${action}`,
    entityType: "OutsideGeofencePermission",
    entityId: permission._id,
    description: `Outside-geofence permission ${String(permission._id)} changed to ${status}.`,
    metadata: {
      permissionId: String(permission._id),
      employeeId: String(permission.employeeId),
      attendanceId: String(permission.attendanceId),
      status,
      startAt: permission.startAt,
      endAt: permission.endAt,
    },
  });

const getMyPermissions = async (req, res) => {
  try {
    const identity = await getAuthenticatedIdentity(req);
    if (!identity) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");
    const now = new Date();
    const isAdminOrHr = ["admin", "hr", "super admin", "superadmin"]
      .includes(String(identity.role || "").trim().toLowerCase());
    await expireEndedPermissions({
      ...(isAdminOrHr ? {} : { employeeId: identity._id }),
      companyId: identity.companyId,
      now,
    });
    const { page, limit, skip } = getPagination(req.query);
    const filter = {
      companyId: identity.companyId,
      ...(!isAdminOrHr ? { employeeId: identity._id } : {}),
    };
    if (req.query.status) {
      const status = String(req.query.status).trim().toUpperCase();
      if (!["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "EXPIRED"].includes(status)) {
        return respondError(res, 400, "INVALID_STATUS", "status is not a supported permission status.");
      }
      filter.status = status;
    }

    const [permissions, total] = await Promise.all([
      OutsideGeofencePermission.find(filter)
        .sort({ requestedAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("employeeId", "name firstName lastName email uniqueID department")
        .populate("approvedBy rejectedBy cancelledBy revokedBy", "name email role")
        .lean(),
      OutsideGeofencePermission.countDocuments(filter),
    ]);

    const departmentIds = [...new Set(permissions
      .map((permission) => permission.employeeId?.department)
      .filter((department) => mongoose.Types.ObjectId.isValid(department))
      .map(String))];
    const departments = departmentIds.length
      ? await Department.find({
        _id: { $in: departmentIds },
        companyId: identity.companyId,
      }).select("_id departmentName name").lean()
      : [];
    const departmentNames = new Map(departments.map((department) => [
      String(department._id),
      department.departmentName || department.name,
    ]));
    const items = permissions.map((permission) =>
      toHistoryResponse(permission, departmentNames, now)
    );

    return res.status(200).json({
      success: true,
      data: { items, total, page, limit },
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      serverTime: now,
    });
  } catch (error) {
    console.error("List outside-geofence permissions error:", error);
    return respondError(res, 500, "PERMISSION_LIST_FAILED", "Could not load permission requests.");
  }
};

const createPermission = async (req, res) => {
  try {
    const employee = await getAuthenticatedIdentity(req);
    if (!employee) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");

    const startAt = parseTimestamp(req.body?.startAt ?? req.body?.requestedStartAt);
    const endAt = parseTimestamp(req.body?.endAt ?? req.body?.requestedEndAt);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!startAt || !endAt) {
      return respondError(res, 400, "INVALID_TIME", "startAt and endAt must be ISO-8601 timestamps with a timezone.");
    }
    if (endAt <= startAt) {
      return respondError(res, 400, "INVALID_TIME_RANGE", "endAt must be later than startAt.");
    }
    if (endAt <= new Date()) {
      return respondError(res, 400, "PERMISSION_EXPIRED", "The requested permission period has already expired.");
    }
    if (!reason || reason.length > 1000) {
      return respondError(res, 400, "INVALID_REASON", "reason is required and must be no more than 1000 characters.");
    }

    const attendance = await getActiveAttendance(employee._id);
    if (!attendance) {
      return respondError(res, 409, "ACTIVE_ATTENDANCE_REQUIRED", "An approved, active attendance session is required.");
    }

    const suppliedSessionId = req.body?.attendanceId ?? req.body?.attendanceSessionId ?? req.body?.sessionId;
    if (
      suppliedSessionId &&
      String(suppliedSessionId) !== String(attendance._id) &&
      String(suppliedSessionId) !== String(attendance.sessionId || "")
    ) {
      return respondError(res, 409, "ATTENDANCE_SESSION_MISMATCH", "The supplied session does not match your active attendance.");
    }

    const lock = await acquireAttendancePermissionLock(attendance._id);
    if (!lock) return respondError(res, 409, "ATTENDANCE_BUSY", "Attendance is being updated; retry the request.");
    let permission;
    try {
      if (endAt <= new Date()) {
        return respondError(res, 400, "PERMISSION_EXPIRED", "The requested permission period has already expired.");
      }
      const overlap = await OutsideGeofencePermission.exists({
        employeeId: employee._id,
        companyId: employee.companyId,
        attendanceId: attendance._id,
        status: { $in: ["PENDING", "APPROVED"] },
        startAt: { $lt: endAt },
        endAt: { $gt: startAt },
      });
      if (overlap) {
        return respondError(res, 409, "OVERLAPPING_PERMISSION", "A pending or approved permission already overlaps this period.");
      }

      const istDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(startAt);

      permission = await OutsideGeofencePermission.create({
        employeeId: employee._id,
        companyId: employee.companyId,
        attendanceId: attendance._id,
        attendanceSessionId: attendance.sessionId || null,
        permissionDate: istDate,
        startAt,
        endAt,
        reason,
        source: getPermissionSource(req),
        status: "PENDING",
      });
    } finally {
      await releaseAttendancePermissionLock(attendance._id, lock.token);
    }

    await writeAudit(req, employee, permission, "CREATE", permission.status);
    const approverIds = await getAuthorizedApproverIds(employee);
    await Promise.all(approverIds.map((userId) =>
      notifyUser({
        userId,
        companyId: employee.companyId,
        type: "OUTSIDE_GEOFENCE_PERMISSION_REQUESTED",
        title: "Outside-geofence permission requested",
        message: `${employee.name || employee.email} requested permission to leave the office geofence.`,
        permission,
      })
    ));

    return res.status(201).json({
      success: true,
      message: "Outside-geofence permission request submitted.",
      data: toResponse(permission),
      serverTime: new Date(),
    });
  } catch (error) {
    console.error("Create outside-geofence permission error:", error);
    return respondError(res, 500, "PERMISSION_CREATE_FAILED", "Could not submit the permission request.");
  }
};

const getPendingApprovals = async (req, res) => {
  try {
    const approver = await getAuthenticatedIdentity(req);
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");

    const { page, limit, skip } = getPagination(req.query);
    await expireEndedPermissions({ companyId: approver.companyId });
    const candidates = await OutsideGeofencePermission.find({
      companyId: approver.companyId,
      status: "PENDING",
    })
      .sort({ requestedAt: 1 })
      .populate("employeeId", "name email role")
      .lean();
    const authorized = [];
    for (const permission of candidates) {
      if (await isAuthorizedApprover(approver, permission)) authorized.push(permission);
    }
    const data = authorized.slice(skip, skip + limit);

    return res.status(200).json({
      success: true,
      data: data.map((permission) => toResponse(permission)),
      pagination: { page, limit, total: authorized.length, pages: Math.ceil(authorized.length / limit) },
      serverTime: new Date(),
    });
  } catch (error) {
    console.error("List outside-geofence approvals error:", error);
    return respondError(res, 500, "PERMISSION_APPROVAL_LIST_FAILED", "Could not load pending permission approvals.");
  }
};

const getPermission = async (req, res) => {
  try {
    const identity = await getAuthenticatedIdentity(req);
    const permissionId = getPermissionId(req);
    if (!identity) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    if (!mongoose.Types.ObjectId.isValid(permissionId)) {
      return respondError(res, 400, "INVALID_PERMISSION_ID", "permissionId is invalid.");
    }

    const permission = await OutsideGeofencePermission.findOne({
      _id: permissionId,
      companyId: identity.companyId,
    }).populate("employeeId approvedBy rejectedBy cancelledBy revokedBy", "name email role");
    if (!permission) return respondError(res, 404, "PERMISSION_NOT_FOUND", "Permission request not found.");

    const isOwner = String(permission.employeeId?._id || permission.employeeId) === String(identity._id);
    if (!isOwner && !(await isAuthorizedApprover(identity, permission))) {
      return respondError(res, 403, "PERMISSION_FORBIDDEN", "You are not authorized to view this permission request.");
    }

    await expireEndedPermissions({ employeeId: permission.employeeId?._id || permission.employeeId, companyId: identity.companyId });
    const updatedPermission = await OutsideGeofencePermission.findById(permission._id)
      .populate("employeeId approvedBy rejectedBy cancelledBy revokedBy", "name email role");
    return res.status(200).json({
      success: true,
      data: toResponse(updatedPermission),
      serverTime: new Date(),
    });
  } catch (error) {
    console.error("Get outside-geofence permission error:", error);
    return respondError(res, 500, "PERMISSION_GET_FAILED", "Could not load the permission request.");
  }
};

const getActivePermission = async (req, res) => {
  try {
    const employee = await getAuthenticatedIdentity(req);
    if (!employee) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");
    const now = new Date();
    const attendance = await getActiveAttendance(employee._id);
    const permission = attendance
      ? await getActiveOutsidePermission({
        userId: employee._id,
        companyId: employee.companyId,
        attendanceId: attendance._id,
        now,
      })
      : null;

    return res.status(200).json({
      success: true,
      data: permission ? toResponse(permission, now) : null,
      attendanceSession: attendance
        ? { attendanceId: String(attendance._id), sessionId: attendance.sessionId || null, active: true }
        : null,
      autoCheckoutEligible: Boolean(attendance && !permission),
      serverTime: now,
    });
  } catch (error) {
    console.error("Get active outside-geofence permission error:", error);
    return respondError(res, 500, "ACTIVE_PERMISSION_FAILED", "Could not load the active permission.");
  }
};

const approvePermission = async (req, res) => {
  try {
    const approver = await getAuthenticatedIdentity(req);
    const permissionId = getPermissionId(req);
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    if (!mongoose.Types.ObjectId.isValid(permissionId)) {
      return respondError(res, 400, "INVALID_PERMISSION_ID", "permissionId is invalid.");
    }

    const existing = await OutsideGeofencePermission.findOne({
      _id: permissionId,
      companyId: approver.companyId,
    });
    if (!existing) return respondError(res, 404, "PERMISSION_NOT_FOUND", "Permission request not found.");
    if (!(await isAuthorizedApprover(approver, existing))) {
      return respondError(res, 403, "PERMISSION_FORBIDDEN", "You are not authorized to approve this request.");
    }
    if (existing.status !== "PENDING") {
      return respondError(res, 409, "INVALID_STATUS_TRANSITION", "Only pending permission requests can be approved.");
    }

    const lock = await acquireAttendancePermissionLock(existing.attendanceId);
    if (!lock) {
      return res.status(409).json({
        success: false,
        errorCode: "ATTENDANCE_CLOSED_OR_BUSY",
        message: "The attendance session is closed or being updated.",
        retryable: true,
        retryAfterMs: 5000,
      });
    }
    let permission;
    try {
      const attendance = await Attendance.findOne({
        _id: existing.attendanceId,
        userId: existing.employeeId,
        checkInTime: { $ne: null },
        checkOutTime: null,
        approvalStatus: "approved",
      });
      if (!attendance) {
        return respondError(res, 409, "ATTENDANCE_CLOSED", "Permission cannot be approved after attendance has ended.");
      }

      const now = new Date();
      if (existing.endAt <= now) {
        await expireEndedPermissions({
          employeeId: existing.employeeId,
          companyId: existing.companyId,
          now,
        });
        return respondError(res, 409, "PERMISSION_EXPIRED", "An expired permission request cannot be approved.");
      }

      const approverRemarks = String(req.body?.approverRemarks ?? req.body?.remarks ?? "").trim();
      if (approverRemarks.length > 1000) {
        return respondError(res, 400, "INVALID_REMARKS", "approverRemarks must be no more than 1000 characters.");
      }
      permission = await OutsideGeofencePermission.findOneAndUpdate(
        { _id: existing._id, status: "PENDING", endAt: { $gt: now } },
        {
          $set: {
            status: "APPROVED",
            approvedBy: approver._id,
            approvedAt: now,
            approverRemarks,
            remarks: approverRemarks,
          },
        },
        { new: true, runValidators: true }
      );
      if (!permission) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "The request was already changed.");
    } finally {
      await releaseAttendancePermissionLock(existing.attendanceId, lock.token);
    }

    const employee = await getAuthenticatedIdentity({ user: { _id: existing.employeeId } });
    await writeAudit(req, employee || { companyId: existing.companyId }, permission, "APPROVE", permission.status);
    await notifyUser({
      userId: existing.employeeId,
      companyId: existing.companyId,
      type: "OUTSIDE_GEOFENCE_PERMISSION_APPROVED",
      title: "Outside-geofence permission approved",
      message: "Your outside-geofence permission request was approved.",
      permission,
    });
    return res.status(200).json({ success: true, data: toResponse(permission), serverTime: new Date() });
  } catch (error) {
    console.error("Approve outside-geofence permission error:", error);
    return respondError(res, 500, "PERMISSION_APPROVE_FAILED", "Could not approve the permission request.");
  }
};

const rejectPermission = async (req, res) => {
  try {
    const approver = await getAuthenticatedIdentity(req);
    const permissionId = getPermissionId(req);
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    if (!mongoose.Types.ObjectId.isValid(permissionId)) {
      return respondError(res, 400, "INVALID_PERMISSION_ID", "permissionId is invalid.");
    }
    const existing = await OutsideGeofencePermission.findOne({ _id: permissionId, companyId: approver.companyId });
    if (!existing) return respondError(res, 404, "PERMISSION_NOT_FOUND", "Permission request not found.");
    if (!(await isAuthorizedApprover(approver, existing))) {
      return respondError(res, 403, "PERMISSION_FORBIDDEN", "You are not authorized to reject this request.");
    }
    if (existing.endAt <= new Date()) {
      await expireEndedPermissions({
        employeeId: existing.employeeId,
        companyId: existing.companyId,
      });
      return respondError(res, 409, "PERMISSION_EXPIRED", "An expired permission request cannot be rejected.");
    }
    const remarks = String(req.body?.approverRemarks ?? req.body?.remarks ?? "").trim();
    if (remarks.length > 1000) return respondError(res, 400, "INVALID_REMARKS", "approverRemarks must be no more than 1000 characters.");
    const permission = await OutsideGeofencePermission.findOneAndUpdate(
      { _id: existing._id, status: "PENDING" },
      {
        $set: {
          status: "REJECTED",
          rejectedBy: approver._id,
          rejectedAt: new Date(),
          approverRemarks: remarks,
          remarks,
        },
      },
      { new: true, runValidators: true }
    );
    if (!permission) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "Only pending permission requests can be rejected.");

    await writeAudit(req, approver, permission, "REJECT", permission.status);
    await notifyUser({
      userId: existing.employeeId,
      companyId: existing.companyId,
      type: "OUTSIDE_GEOFENCE_PERMISSION_REJECTED",
      title: "Outside-geofence permission rejected",
      message: remarks || "Your outside-geofence permission request was rejected.",
      permission,
    });
    return res.status(200).json({ success: true, data: toResponse(permission), serverTime: new Date() });
  } catch (error) {
    console.error("Reject outside-geofence permission error:", error);
    return respondError(res, 500, "PERMISSION_REJECT_FAILED", "Could not reject the permission request.");
  }
};

const cancelPermission = async (req, res) => {
  try {
    const employee = await getAuthenticatedIdentity(req);
    const permissionId = getPermissionId(req);
    if (!employee) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");
    if (!mongoose.Types.ObjectId.isValid(permissionId)) {
      return respondError(res, 400, "INVALID_PERMISSION_ID", "permissionId is invalid.");
    }
    const reason = String(req.body?.reason || "").trim();
    if (reason.length > 1000) return respondError(res, 400, "INVALID_REASON", "reason must be no more than 1000 characters.");
    const existing = await OutsideGeofencePermission.findOne({
      _id: permissionId,
      employeeId: employee._id,
      companyId: employee.companyId,
    });
    if (existing?.endAt <= new Date()) {
      await expireEndedPermissions({ employeeId: employee._id, companyId: employee.companyId });
      return respondError(res, 409, "PERMISSION_EXPIRED", "An expired permission request cannot be cancelled.");
    }
    const permission = await OutsideGeofencePermission.findOneAndUpdate(
      { _id: permissionId, employeeId: employee._id, companyId: employee.companyId, status: "PENDING" },
      {
        $set: {
          status: "CANCELLED",
          cancelledBy: employee._id,
          cancelledAt: new Date(),
          cancellationReason: reason,
        },
      },
      { new: true, runValidators: true }
    );
    if (!permission) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "Only your pending permission requests can be cancelled.");

    await writeAudit(req, employee, permission, "CANCEL", permission.status);
    const approverIds = await getAuthorizedApproverIds(employee);
    await Promise.all(approverIds.map((userId) =>
      notifyUser({
        userId,
        companyId: employee.companyId,
        type: "OUTSIDE_GEOFENCE_PERMISSION_CANCELLED",
        title: "Outside-geofence permission cancelled",
        message: `${employee.name || employee.email} cancelled a permission request.`,
        permission,
      })
    ));
    return res.status(200).json({ success: true, data: toResponse(permission), serverTime: new Date() });
  } catch (error) {
    console.error("Cancel outside-geofence permission error:", error);
    return respondError(res, 500, "PERMISSION_CANCEL_FAILED", "Could not cancel the permission request.");
  }
};

const revokePermission = async (req, res) => {
  try {
    const approver = await getAuthenticatedIdentity(req);
    const permissionId = getPermissionId(req);
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    if (!mongoose.Types.ObjectId.isValid(permissionId)) {
      return respondError(res, 400, "INVALID_PERMISSION_ID", "permissionId is invalid.");
    }
    const existing = await OutsideGeofencePermission.findOne({ _id: permissionId, companyId: approver.companyId });
    if (!existing) return respondError(res, 404, "PERMISSION_NOT_FOUND", "Permission request not found.");
    if (!(await isAuthorizedApprover(approver, existing))) {
      return respondError(res, 403, "PERMISSION_FORBIDDEN", "You are not authorized to revoke this request.");
    }
    if (existing.endAt <= new Date()) {
      await expireEndedPermissions({
        employeeId: existing.employeeId,
        companyId: existing.companyId,
      });
      return respondError(res, 409, "PERMISSION_EXPIRED", "An expired permission request cannot be revoked.");
    }
    const reason = String(req.body?.reason || "").trim();
    if (!reason || reason.length > 1000) {
      return respondError(res, 400, "INVALID_REASON", "A reason of no more than 1000 characters is required.");
    }
    const permission = await OutsideGeofencePermission.findOneAndUpdate(
      { _id: existing._id, status: "APPROVED" },
      { $set: { status: "REVOKED", revokedBy: approver._id, revokedAt: new Date(), revocationReason: reason } },
      { new: true, runValidators: true }
    );
    if (!permission) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "Only approved permission requests can be revoked.");

    await writeAudit(req, approver, permission, "REVOKE", permission.status);
    await notifyUser({
      userId: existing.employeeId,
      companyId: existing.companyId,
      type: "OUTSIDE_GEOFENCE_PERMISSION_REVOKED",
      title: "Outside-geofence permission revoked",
      message: reason,
      permission,
    });
    return res.status(200).json({ success: true, data: toResponse(permission), serverTime: new Date() });
  } catch (error) {
    console.error("Revoke outside-geofence permission error:", error);
    return respondError(res, 500, "PERMISSION_REVOKE_FAILED", "Could not revoke the permission request.");
  }
};

module.exports = {
  approvePermission,
  cancelPermission,
  createPermission,
  getActivePermission,
  getMyPermissions,
  getPendingApprovals,
  getPermission,
  rejectPermission,
  revokePermission,
};
