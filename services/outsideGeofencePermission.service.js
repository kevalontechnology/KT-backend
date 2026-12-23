const mongoose = require("mongoose");
const Attendance = require("../models/Attendance");
const Employee = require("../models/Employee");
const OutsideGeofencePermission = require("../models/OutsideGeofencePermission");
const User = require("../models/User");
const { recordAuditEvent } = require("./auditLog.service");
const { createNotification } = require("./notification.service");

const getAuthenticatedIdentity = async (req) => {
  const userId = req.user?._id || req.user?.id || req.user?.userId;
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return null;
  }

  const user = await User.findById(userId)
    .select("_id name email role companyId uniqueID")
    .lean();
  if (!user || !user.companyId) {
    return null;
  }

  return user;
};

const getActiveAttendance = async (userId) =>
  Attendance.findOne({
    userId,
    checkInTime: { $ne: null },
    checkOutTime: null,
    approvalStatus: "approved",
  }).sort({ date: -1, createdAt: -1 });

const getActiveOutsidePermission = async ({
  userId,
  companyId,
  attendanceId,
  now = new Date(),
}) => {
  if (!userId || !companyId || !attendanceId) return null;

  return OutsideGeofencePermission.findOne({
    employeeId: userId,
    companyId,
    attendanceId,
    status: "APPROVED",
    startAt: { $lte: now },
    endAt: { $gt: now },
  }).sort({ endAt: -1 });
};

const getOutsidePermissionAtTime = async ({
  userId,
  companyId,
  attendanceId,
  attendanceSessionId,
  eventTime,
}) => {
  if (!userId || !companyId || !attendanceId || !(eventTime instanceof Date)) {
    return null;
  }

  const permissions = await OutsideGeofencePermission.find({
    employeeId: userId,
    companyId,
    attendanceId,
    status: { $in: ["APPROVED", "EXPIRED", "REVOKED", "CANCELLED"] },
    startAt: { $lte: eventTime },
    endAt: { $gt: eventTime },
    $or: [
      { approvedAt: { $lte: eventTime } },
      { status: "APPROVED", approvedAt: null },
    ],
    ...(attendanceSessionId
      ? {
          $and: [
            {
              $or: [
                { attendanceSessionId: null },
                { attendanceSessionId },
              ],
            },
          ],
        }
      : {}),
  }).lean();

  return permissions.find((permission) => {
    const revokedAt = permission.revokedAt
      ? new Date(permission.revokedAt)
      : null;
    const cancelledAt = permission.cancelledAt
      ? new Date(permission.cancelledAt)
      : null;
    return (
      (!revokedAt || revokedAt > eventTime) &&
      (!cancelledAt || cancelledAt > eventTime)
    );
  }) || null;
};

const getOutsidePermissionDuringInterval = async ({
  userId,
  companyId,
  attendanceId,
  attendanceSessionId,
  startAt,
  endAt,
}) => {
  if (
    !userId ||
    !companyId ||
    !attendanceId ||
    !(startAt instanceof Date) ||
    !(endAt instanceof Date) ||
    startAt >= endAt
  ) {
    return null;
  }

  const permissions = await OutsideGeofencePermission.find({
    employeeId: userId,
    companyId,
    attendanceId,
    status: { $in: ["APPROVED", "EXPIRED", "REVOKED", "CANCELLED"] },
    startAt: { $lt: endAt },
    endAt: { $gt: startAt },
    $or: [
      { approvedAt: { $lte: endAt } },
      { status: "APPROVED", approvedAt: null },
    ],
    ...(attendanceSessionId
      ? {
          $and: [
            {
              $or: [
                { attendanceSessionId: null },
                { attendanceSessionId },
              ],
            },
          ],
        }
      : {}),
  }).lean();

  return permissions.find((permission) => {
    const approvedAt = permission.approvedAt
      ? new Date(permission.approvedAt)
      : new Date(permission.startAt);
    const revokedAt = permission.revokedAt
      ? new Date(permission.revokedAt)
      : null;
    const cancelledAt = permission.cancelledAt
      ? new Date(permission.cancelledAt)
      : null;
    const effectiveEnd = [revokedAt, cancelledAt, new Date(permission.endAt)]
      .filter(Boolean)
      .reduce((earliest, value) => (value < earliest ? value : earliest));
    return approvedAt < endAt && effectiveEnd > startAt;
  }) || null;
};

const acquireAttendancePermissionLock = async (attendanceId) => {
  const now = new Date();
  const token = new mongoose.Types.ObjectId().toString();
  const attendance = await Attendance.findOneAndUpdate(
    {
      _id: attendanceId,
      checkInTime: { $ne: null },
      checkOutTime: null,
      $or: [
        { geofencePermissionLockUntil: null },
        { geofencePermissionLockUntil: { $exists: false } },
        { geofencePermissionLockUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        geofencePermissionLockToken: token,
        geofencePermissionLockUntil: new Date(now.getTime() + 120000),
      },
    },
    { new: true }
  );

  return attendance ? { attendance, token } : null;
};

const releaseAttendancePermissionLock = async (attendanceId, token) => {
  if (!attendanceId || !token) return;
  await Attendance.updateOne(
    { _id: attendanceId, geofencePermissionLockToken: token },
    {
      $unset: {
        geofencePermissionLockToken: 1,
        geofencePermissionLockUntil: 1,
      },
    }
  );
};

const getEmployeeRecordForUser = async (user) =>
  Employee.findOne({
    companyId: user.companyId,
    $or: [
      { userID: user._id },
      { userId: user._id },
      { email: String(user.email || "").toLowerCase() },
    ],
  })
    .select("_id userID userId email employeeID employeeCode teamLeadUser teamLeadEmployee teamLeadId")
    .lean();

const isAuthorizedApprover = async (approver, permission) => {
  const employeeUserId = permission?.employeeId?._id || permission?.employeeId;
  if (
    !approver ||
    !permission ||
    String(approver.companyId) !== String(permission.companyId) ||
    String(approver._id) === String(employeeUserId)
  ) {
    return false;
  }

  const role = String(approver.role || "").trim().toLowerCase();
  if (role === "admin" || role === "super admin" || role === "superadmin" || role === "hr") {
    return true;
  }
  if (role !== "team lead") return false;

  const [approverEmployee, employee] = await Promise.all([
    getEmployeeRecordForUser(approver),
    Employee.findOne({
      companyId: permission.companyId,
      $or: [
        { userID: employeeUserId },
        { userId: employeeUserId },
      ],
    })
      .select("teamLeadUser teamLeadEmployee teamLeadId")
      .lean(),
  ]);
  if (!employee) return false;

  const approverIds = [approver._id, approverEmployee?._id].filter(Boolean).map(String);
  const leadCodes = [
    approver.uniqueID,
    approverEmployee?._id,
    approverEmployee?.employeeID,
    approverEmployee?.employeeCode,
  ]
    .filter(Boolean)
    .map(String);

  return (
    approverIds.includes(String(employee.teamLeadUser || "")) ||
    approverIds.includes(String(employee.teamLeadEmployee || "")) ||
    leadCodes.includes(String(employee.teamLeadId || ""))
  );
};

const getAuthorizedApproverIds = async (employee) => {
  const recipients = new Set();
  const companyApprovers = await User.find({
    companyId: employee.companyId,
    role: { $in: ["admin", "super admin", "superadmin", "hr"] },
    isDeactivated: { $ne: true },
  })
    .select("_id")
    .lean();
  companyApprovers.forEach((user) => recipients.add(String(user._id)));

  const employeeRecord = await getEmployeeRecordForUser(employee);
  if (!employeeRecord) return [...recipients];

  const leadQuery = [];
  if (employeeRecord.teamLeadUser) leadQuery.push({ _id: employeeRecord.teamLeadUser });
  if (employeeRecord.teamLeadEmployee) leadQuery.push({ _id: employeeRecord.teamLeadEmployee });
  const employeeLeadQuery = [];
  if (employeeRecord.teamLeadEmployee) {
    employeeLeadQuery.push({ _id: employeeRecord.teamLeadEmployee });
  }
  if (employeeRecord.teamLeadId) {
    leadQuery.push(
      { uniqueID: employeeRecord.teamLeadId },
      { email: employeeRecord.teamLeadId.toLowerCase() }
    );
    leadQuery.push(
      { employeeID: employeeRecord.teamLeadId },
      { employeeCode: employeeRecord.teamLeadId }
    );
    if (mongoose.Types.ObjectId.isValid(employeeRecord.teamLeadId)) {
      employeeLeadQuery.push({ _id: employeeRecord.teamLeadId });
    }
  }

  if (leadQuery.length) {
    const userQuery = leadQuery.filter((condition) => "_id" in condition || "uniqueID" in condition || "email" in condition);
    if (userQuery.length) {
      const leads = await User.find({
        companyId: employee.companyId,
        role: "team lead",
        isDeactivated: { $ne: true },
        $or: userQuery,
      })
        .select("_id")
        .lean();
      leads.forEach((user) => recipients.add(String(user._id)));
    }

    employeeLeadQuery.push(
      ...leadQuery.filter((condition) => "employeeID" in condition || "employeeCode" in condition)
    );
    if (employeeLeadQuery.length) {
      const leads = await Employee.find({
        companyId: employee.companyId,
        $or: employeeLeadQuery,
      })
        .select("userID userId email")
        .lean();
      const emails = leads.map((lead) => lead.email).filter(Boolean).map((email) => email.toLowerCase());
      const leadUsers = await User.find({
        companyId: employee.companyId,
        role: "team lead",
        isDeactivated: { $ne: true },
        $or: [
          { _id: { $in: leads.flatMap((lead) => [lead.userID, lead.userId]).filter(Boolean) } },
          ...(emails.length ? [{ email: { $in: emails } }] : []),
        ],
      })
        .select("_id")
        .lean();
      leadUsers.forEach((user) => recipients.add(String(user._id)));
    }
  }

  return [...recipients];
};

const expireEndedPermissions = async ({ employeeId, companyId, now = new Date() }) => {
  const filter = {
    companyId,
    status: { $in: ["APPROVED", "PENDING"] },
    endAt: { $lte: now },
  };
  if (employeeId) filter.employeeId = employeeId;
  const ended = await OutsideGeofencePermission.find({
    ...filter,
  }).select("_id attendanceId endAt");

  for (const permission of ended) {
    const expired = await OutsideGeofencePermission.findOneAndUpdate(
      {
        _id: permission._id,
        status: { $in: ["APPROVED", "PENDING"] },
        endAt: { $lte: now },
      },
      { $set: { status: "EXPIRED" } },
      { new: true }
    );
    if (!expired) continue;

    await recordAuditEvent({
      companyId,
      actorName: "System",
      actorRole: "system",
      module: "ATTENDANCE",
      action: "EXPIRE",
      actionType: "OUTSIDE_GEOFENCE_PERMISSION_EXPIRED",
      entityType: "OutsideGeofencePermission",
      entityId: expired._id,
      description: `Outside-geofence permission ${String(expired._id)} expired.`,
      metadata: {
        permissionId: String(expired._id),
        employeeId: String(employeeId),
        attendanceId: String(expired.attendanceId),
        status: "EXPIRED",
        startAt: expired.startAt,
        endAt: expired.endAt,
      },
    });
    await createNotification({
      userId: employeeId,
      companyId,
      type: "OUTSIDE_GEOFENCE_PERMISSION_EXPIRED",
      title: "Outside-geofence permission expired",
      message: "Your approved outside-geofence permission period has ended.",
      channel: "PUSH",
      meta: {
        referenceId: String(expired._id),
        permissionId: String(expired._id),
        referenceType: "OUTSIDE_GEOFENCE_PERMISSION",
        status: "EXPIRED",
      },
    });
  }
};

module.exports = {
  acquireAttendancePermissionLock,
  expireEndedPermissions,
  getActiveAttendance,
  getActiveOutsidePermission,
  getOutsidePermissionAtTime,
  getOutsidePermissionDuringInterval,
  getAuthenticatedIdentity,
  getAuthorizedApproverIds,
  isAuthorizedApprover,
  releaseAttendancePermissionLock,
};
