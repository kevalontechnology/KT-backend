const mongoose = require("mongoose");
const Attendance = require("../models/Attendance");
const AttendanceAmendment = require("../models/AttendanceAmendment");
const { recordAuditEvent } = require("../services/auditLog.service");
const { createNotification } = require("../services/notification.service");
const {
  determineAttendanceStatus,
} = require("../services/attendanceCalculationService");
const { resolveEffectiveAttendance } = require("../utils/attendanceTimeline");
const {
  getAuthenticatedIdentity,
  getAuthorizedApproverIds,
  isAuthorizedApprover,
} = require("../services/outsideGeofencePermission.service");

const respondError = (res, status, errorCode, message) =>
  res.status(status).json({ success: false, errorCode, message });

const getPagination = (query) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
};

const isValidTimestamp = (value) => {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return false;
  }
  const parsed = new Date(value);
  const datePart = value.slice(0, 10);
  const date = new Date(`${datePart}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === datePart;
};

const canReviewAmendment = async (approver, amendment) => {
  const isAssigned = amendment.assignedReviewerIds.some(
    (reviewerId) => String(reviewerId?._id || reviewerId) === String(approver._id)
  );
  return isAssigned && isAuthorizedApprover(approver, amendment);
};

const parseProposedValues = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "proposedValues must be an object." };
  }
  const allowedFields = new Set(["checkInTime", "checkOutTime", "totalBreakTime"]);
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !allowedFields.has(key))) {
    return { error: "proposedValues must include only checkInTime, checkOutTime, or totalBreakTime." };
  }

  const parsed = {};
  for (const key of keys) {
    const item = value[key];
    if (key === "totalBreakTime") {
      if (typeof item !== "number" || !Number.isFinite(item) || item < 0 || item > 1440) {
        return { error: "totalBreakTime must be a number between 0 and 1440 minutes." };
      }
      parsed[key] = item;
    } else if (item === null) {
      parsed[key] = null;
    } else if (isValidTimestamp(item)) {
      parsed[key] = new Date(item);
    } else {
      return { error: `${key} must be a timezone-qualified ISO-8601 timestamp or null.` };
    }
  }
  return { values: parsed };
};

const snapshotValues = (attendance) => ({
  checkInTime: attendance.checkInTime || null,
  checkOutTime: attendance.checkOutTime || null,
  totalBreakTime: Number(attendance.totalBreakTime) || 0,
});

const isAutoGeofenceCheckout = (attendance) =>
  attendance.checkoutType === "OUTSIDE_GEOFENCE" ||
  attendance.isAutoCheckout === true ||
  attendance.autoCheckedOut === true ||
  attendance.autoCheckedOutBy === "OUTSIDE_GEOFENCE";

const validateTimeRange = (values, current) => {
  const checkInTime = Object.prototype.hasOwnProperty.call(values, "checkInTime")
    ? values.checkInTime
    : current.checkInTime;
  const checkOutTime = Object.prototype.hasOwnProperty.call(values, "checkOutTime")
    ? values.checkOutTime
    : current.checkOutTime;
  return checkInTime && checkOutTime && checkOutTime < checkInTime;
};

const notifyUser = (userId, companyId, type, title, referenceId) =>
  createNotification({
    userId,
    companyId,
    type,
    title,
    message: title,
    channel: "PUSH",
    meta: {
      referenceId: String(referenceId),
      amendmentId: String(referenceId),
      referenceType: "ATTENDANCE_AMENDMENT",
    },
  });

const toAuditValues = (attendance) => ({
  checkInTime: attendance.checkInTime || null,
  checkOutTime: attendance.checkOutTime || null,
  totalBreakTime: Number(attendance.totalBreakTime) || 0,
  totalWorkTime: Number(attendance.totalWorkTime) || 0,
  status: attendance.status,
});

const createAmendment = async (req, res) => {
  try {
    const employee = await getAuthenticatedIdentity(req);
    if (!employee) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");

    const attendanceId = req.body?.attendanceId;
    if (!mongoose.Types.ObjectId.isValid(attendanceId)) {
      return respondError(res, 400, "INVALID_ATTENDANCE_ID", "attendanceId is invalid.");
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason || reason.length > 1000) {
      return respondError(res, 400, "INVALID_REASON", "reason is required and must be no more than 1000 characters.");
    }
    const parsed = parseProposedValues(req.body?.proposedValues);
    if (parsed.error) return respondError(res, 400, "INVALID_PROPOSED_VALUES", parsed.error);

    const attendance = await Attendance.findOne({ _id: attendanceId, userId: employee._id }).lean();
    if (!attendance) return respondError(res, 404, "ATTENDANCE_NOT_FOUND", "Attendance record not found.");
    if (attendance.checkInTime && !attendance.checkOutTime) {
      return respondError(res, 409, "ACTIVE_ATTENDANCE", "An active attendance session cannot be amended.");
    }
    if (Object.prototype.hasOwnProperty.call(parsed.values, "checkOutTime") && isAutoGeofenceCheckout(attendance)) {
      return respondError(res, 409, "GEOFENCE_CHECKOUT_PROTECTED", "An automatic geofence checkout cannot be amended through this workflow.");
    }
    if (validateTimeRange(parsed.values, attendance)) {
      return respondError(res, 400, "INVALID_TIME_RANGE", "checkOutTime must not be earlier than checkInTime.");
    }

    const approverIds = (await getAuthorizedApproverIds(employee))
      .filter((id) => String(id) !== String(employee._id));
    if (!approverIds.length) {
      return respondError(res, 409, "NO_REVIEWER_AVAILABLE", "No authorized reviewer is currently assigned to this employee.");
    }
    const amendment = await AttendanceAmendment.create({
      attendanceId: attendance._id,
      employeeId: employee._id,
      companyId: employee.companyId,
      requesterId: employee._id,
      assignedReviewerIds: approverIds,
      reason,
      originalValues: snapshotValues(attendance),
      proposedValues: parsed.values,
      originalAttendanceUpdatedAt: attendance.updatedAt || null,
    });

    await recordAuditEvent({
      req,
      companyId: employee.companyId,
      module: "ATTENDANCE",
      action: "CREATE",
      actionType: "ATTENDANCE_AMENDMENT_REQUESTED",
      entityType: "AttendanceAmendment",
      entityId: amendment._id,
      description: `Attendance amendment requested for ${attendance.date}.`,
      newValues: amendment,
    });
    await Promise.all(approverIds.map((id) =>
      notifyUser(id, employee.companyId, "ATTENDANCE_AMENDMENT_REQUESTED", "Attendance amendment requires review", amendment._id)
    ));

    return res.status(201).json({ success: true, data: amendment });
  } catch (error) {
    if (error?.code === 11000) {
      return respondError(res, 409, "PENDING_AMENDMENT_EXISTS", "A pending amendment already exists for this attendance record.");
    }
    console.error("Create attendance amendment error:", error);
    return respondError(res, 500, "AMENDMENT_CREATE_FAILED", "Could not submit the attendance amendment.");
  }
};

const getMyAmendments = async (req, res) => {
  try {
    const employee = await getAuthenticatedIdentity(req);
    if (!employee) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");
    const { page, limit, skip } = getPagination(req.query);
    const filter = { employeeId: employee._id, companyId: employee.companyId };
    if (req.query.status) {
      const status = String(req.query.status).toUpperCase();
      if (!["PENDING", "APPROVING", "APPROVED", "REJECTED", "CANCELLED", "CONFLICT"].includes(status)) {
        return respondError(res, 400, "INVALID_STATUS", "status is not a supported amendment status.");
      }
      filter.status = status;
    }
    const [data, total] = await Promise.all([
      AttendanceAmendment.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      AttendanceAmendment.countDocuments(filter),
    ]);
    return res.status(200).json({
      success: true,
      data,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error("List attendance amendments error:", error);
    return respondError(res, 500, "AMENDMENT_LIST_FAILED", "Could not load attendance amendments.");
  }
};

const getPendingAmendments = async (req, res) => {
  try {
    const approver = await getAuthenticatedIdentity(req);
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    const { page, limit, skip } = getPagination(req.query);
    const candidates = await AttendanceAmendment.find({
      companyId: approver.companyId,
      status: "PENDING",
    }).sort({ createdAt: 1 }).populate("employeeId", "name email role").lean();
    const authorized = [];
    for (const amendment of candidates) {
      if (await canReviewAmendment(approver, amendment)) authorized.push(amendment);
    }
    const data = authorized.slice(skip, skip + limit);
    return res.status(200).json({
      success: true,
      data,
      pagination: { page, limit, total: authorized.length, pages: Math.ceil(authorized.length / limit) },
    });
  } catch (error) {
    console.error("List pending attendance amendments error:", error);
    return respondError(res, 500, "AMENDMENT_APPROVAL_LIST_FAILED", "Could not load pending amendments.");
  }
};

const approveAmendment = async (req, res) => {
  let claimedAmendmentId = null;
  try {
    const approver = await getAuthenticatedIdentity(req);
    const { amendmentId } = req.params;
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    if (!mongoose.Types.ObjectId.isValid(amendmentId)) {
      return respondError(res, 400, "INVALID_AMENDMENT_ID", "amendmentId is invalid.");
    }
    const remarks = typeof req.body?.remarks === "string" ? req.body.remarks.trim() : "";
    if (remarks.length > 1000) return respondError(res, 400, "INVALID_REMARKS", "remarks must be no more than 1000 characters.");
    const existing = await AttendanceAmendment.findOne({ _id: amendmentId, companyId: approver.companyId });
    if (!existing) return respondError(res, 404, "AMENDMENT_NOT_FOUND", "Amendment not found.");
    if (!(await canReviewAmendment(approver, existing))) {
      return respondError(res, 403, "AMENDMENT_FORBIDDEN", "You are not authorized to review this amendment.");
    }

    const claimed = await AttendanceAmendment.findOneAndUpdate(
      { _id: existing._id, status: "PENDING" },
      { $set: { status: "APPROVING", reviewedBy: approver._id, reviewedAt: new Date(), reviewRemarks: remarks } },
      { new: true }
    );
    if (!claimed) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "The amendment is no longer pending.");
    claimedAmendmentId = claimed._id;

    const attendance = await Attendance.findOne({
      _id: claimed.attendanceId,
      userId: claimed.employeeId,
      updatedAt: claimed.originalAttendanceUpdatedAt || { $exists: false },
    });
    if (!attendance || (attendance.checkInTime && !attendance.checkOutTime)) {
      await AttendanceAmendment.updateOne(
        { _id: claimed._id, status: "APPROVING" },
        { $set: { status: "CONFLICT", conflictReason: "Attendance changed or is still active." } }
      );
      return respondError(res, 409, "STALE_ATTENDANCE", "Attendance changed after this request; submit a new amendment.");
    }

    if (
      Object.prototype.hasOwnProperty.call(claimed.proposedValues.toObject(), "checkOutTime") &&
      isAutoGeofenceCheckout(attendance)
    ) {
      await AttendanceAmendment.updateOne(
        { _id: claimed._id, status: "APPROVING" },
        { $set: { status: "CONFLICT", conflictReason: "Automatic geofence checkout is protected." } }
      );
      return respondError(res, 409, "GEOFENCE_CHECKOUT_PROTECTED", "An automatic geofence checkout cannot be amended.");
    }

    const proposedValues = claimed.proposedValues.toObject();
    if (validateTimeRange(proposedValues, attendance)) {
      await AttendanceAmendment.updateOne(
        { _id: claimed._id, status: "APPROVING" },
        { $set: { status: "CONFLICT", conflictReason: "Proposed timestamps are no longer valid." } }
      );
      return respondError(res, 409, "INVALID_TIME_RANGE", "The proposed timestamps are no longer valid for this attendance record.");
    }

    const oldValues = toAuditValues(attendance);
    const checkInTime = Object.prototype.hasOwnProperty.call(proposedValues, "checkInTime")
      ? proposedValues.checkInTime
      : attendance.checkInTime;
    const checkOutTime = Object.prototype.hasOwnProperty.call(proposedValues, "checkOutTime")
      ? proposedValues.checkOutTime
      : attendance.checkOutTime;
    const totalBreakTime = Object.prototype.hasOwnProperty.call(proposedValues, "totalBreakTime")
      ? proposedValues.totalBreakTime
      : Number(attendance.totalBreakTime) || 0;
    const totalWorkTime = Number(
      (
        resolveEffectiveAttendance({
          ...attendance.toObject(),
          ...proposedValues,
          checkInTime,
          approvedCheckInTime: checkInTime,
          checkOutTime,
          totalBreakTime,
          approvalStatus: "approved",
          isApproved: true,
        }).effectiveWorkMinutes / 60
      ).toFixed(2)
    );
    const calculated = determineAttendanceStatus(
      { ...attendance.toObject(), checkInTime, checkOutTime, totalBreakTime, totalWorkTime },
      {
        officeStartTime: attendance.officeStartTime,
        presentUntilTime: attendance.presentUntilTime || attendance.lateCutoffTime,
        lateFromTime: attendance.lateFromTime,
        halfDayFromTime: attendance.halfDayFromTime,
        absentFromTime: attendance.absentFromTime || attendance.absentCutoffTime,
        officeEndTime: attendance.officeEndTime,
        presentHours: attendance.presentHours,
        halfDayHours: attendance.halfDayHours,
      },
      { isEvaluationFinal: Boolean(checkOutTime) }
    );
    const update = {
      ...proposedValues,
      totalWorkTime,
      totalWorkTimeDisplay: `${Math.floor(Math.round(totalWorkTime * 60) / 60)}h ${Math.round(totalWorkTime * 60) % 60}m`,
      status: calculated.status,
      isLate: calculated.isLate,
      halfDayType: calculated.halfDayType || null,
      adjustmentReason: claimed.reason,
      isAdjusted: true,
      adjustmentRevision: Math.max(0, Number(attendance.adjustmentRevision) || 0) + 1,
      adjustedAt: new Date(),
      adjustedBy: approver._id,
    };
    if (Object.prototype.hasOwnProperty.call(proposedValues, "checkInTime")) {
      update.approvedCheckInTime = proposedValues.checkInTime;
    }

    const updatedAttendance = await Attendance.findOneAndUpdate(
      {
        _id: attendance._id,
        userId: claimed.employeeId,
        updatedAt: claimed.originalAttendanceUpdatedAt || { $exists: false },
      },
      { $set: update },
      { new: true, runValidators: true }
    );
    if (!updatedAttendance) {
      await AttendanceAmendment.updateOne(
        { _id: claimed._id, status: "APPROVING" },
        { $set: { status: "CONFLICT", conflictReason: "Attendance changed while applying the amendment." } }
      );
      return respondError(res, 409, "STALE_ATTENDANCE", "Attendance changed while applying this amendment.");
    }

    const amendment = await AttendanceAmendment.findOneAndUpdate(
      { _id: claimed._id, status: "APPROVING" },
      { $set: { status: "APPROVED", executedAt: new Date() } },
      { new: true }
    );
    await recordAuditEvent({
      req,
      companyId: approver.companyId,
      module: "ATTENDANCE",
      action: "UPDATE",
      actionType: "ATTENDANCE_AMENDMENT_APPROVED",
      entityType: "Attendance",
      entityId: updatedAttendance._id,
      description: `Attendance amendment ${String(claimed._id)} was approved and applied.`,
      oldValues,
      newValues: toAuditValues(updatedAttendance),
      metadata: { amendmentId: String(claimed._id) },
    });
    await notifyUser(claimed.employeeId, claimed.companyId, "ATTENDANCE_AMENDMENT_APPROVED", "Your attendance amendment was approved", claimed._id);
    return res.status(200).json({ success: true, data: amendment, attendance: updatedAttendance });
  } catch (error) {
    console.error("Approve attendance amendment error:", error);
    if (claimedAmendmentId) {
      try {
        await AttendanceAmendment.updateOne(
          { _id: claimedAmendmentId, status: "APPROVING" },
          {
            $set: {
              status: "CONFLICT",
              conflictReason: "Approval failed during execution; verify attendance before resubmitting.",
            },
          }
        );
      } catch (recoveryError) {
        console.error("Could not finalize failed attendance amendment:", recoveryError);
      }
    }
    return respondError(res, 500, "AMENDMENT_APPROVE_FAILED", "Could not approve the attendance amendment.");
  }
};

const rejectAmendment = async (req, res) => {
  try {
    const approver = await getAuthenticatedIdentity(req);
    const { amendmentId } = req.params;
    if (!approver) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked account is required.");
    if (!mongoose.Types.ObjectId.isValid(amendmentId)) {
      return respondError(res, 400, "INVALID_AMENDMENT_ID", "amendmentId is invalid.");
    }
    const remarks = typeof req.body?.remarks === "string" ? req.body.remarks.trim() : "";
    if (!remarks || remarks.length > 1000) return respondError(res, 400, "INVALID_REMARKS", "remarks are required and must be no more than 1000 characters.");
    const existing = await AttendanceAmendment.findOne({ _id: amendmentId, companyId: approver.companyId });
    if (!existing) return respondError(res, 404, "AMENDMENT_NOT_FOUND", "Amendment not found.");
    if (!(await canReviewAmendment(approver, existing))) {
      return respondError(res, 403, "AMENDMENT_FORBIDDEN", "You are not authorized to review this amendment.");
    }
    const amendment = await AttendanceAmendment.findOneAndUpdate(
      { _id: existing._id, status: "PENDING" },
      { $set: { status: "REJECTED", reviewedBy: approver._id, reviewedAt: new Date(), reviewRemarks: remarks } },
      { new: true }
    );
    if (!amendment) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "Only pending amendments can be rejected.");
    await recordAuditEvent({
      req,
      companyId: approver.companyId,
      module: "ATTENDANCE",
      action: "REJECT",
      actionType: "ATTENDANCE_AMENDMENT_REJECTED",
      entityType: "AttendanceAmendment",
      entityId: amendment._id,
      description: `Attendance amendment ${String(amendment._id)} was rejected.`,
      newValues: amendment,
    });
    await notifyUser(amendment.employeeId, amendment.companyId, "ATTENDANCE_AMENDMENT_REJECTED", "Your attendance amendment was rejected", amendment._id);
    return res.status(200).json({ success: true, data: amendment });
  } catch (error) {
    console.error("Reject attendance amendment error:", error);
    return respondError(res, 500, "AMENDMENT_REJECT_FAILED", "Could not reject the attendance amendment.");
  }
};

const cancelAmendment = async (req, res) => {
  try {
    const employee = await getAuthenticatedIdentity(req);
    const { amendmentId } = req.params;
    if (!employee) return respondError(res, 403, "COMPANY_REQUIRED", "A company-linked employee account is required.");
    if (!mongoose.Types.ObjectId.isValid(amendmentId)) {
      return respondError(res, 400, "INVALID_AMENDMENT_ID", "amendmentId is invalid.");
    }
    const amendment = await AttendanceAmendment.findOneAndUpdate(
      {
        _id: amendmentId,
        employeeId: employee._id,
        companyId: employee.companyId,
        status: "PENDING",
      },
      { $set: { status: "CANCELLED", reviewedBy: employee._id, reviewedAt: new Date() } },
      { new: true }
    );
    if (!amendment) return respondError(res, 409, "INVALID_STATUS_TRANSITION", "Only your pending amendments can be cancelled.");
    await recordAuditEvent({
      req,
      companyId: employee.companyId,
      module: "ATTENDANCE",
      action: "CANCEL",
      actionType: "ATTENDANCE_AMENDMENT_CANCELLED",
      entityType: "AttendanceAmendment",
      entityId: amendment._id,
      description: `Attendance amendment ${String(amendment._id)} was cancelled.`,
      newValues: amendment,
    });
    await Promise.all(amendment.assignedReviewerIds
      .filter((id) => String(id) !== String(employee._id))
      .map((id) => notifyUser(id, employee.companyId, "ATTENDANCE_AMENDMENT_CANCELLED", "An attendance amendment was cancelled", amendment._id)));
    return res.status(200).json({ success: true, data: amendment });
  } catch (error) {
    console.error("Cancel attendance amendment error:", error);
    return respondError(res, 500, "AMENDMENT_CANCEL_FAILED", "Could not cancel the attendance amendment.");
  }
};

module.exports = {
  approveAmendment,
  cancelAmendment,
  createAmendment,
  getMyAmendments,
  getPendingAmendments,
  rejectAmendment,
};
