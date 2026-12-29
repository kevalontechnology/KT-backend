const mongoose = require("mongoose");
const Shift = require("../models/Shift");
const ShiftAssignment = require("../models/ShiftAssignment");
const ShiftRotation = require("../models/ShiftRotation");
const ShiftChangeRequest = require("../models/ShiftChangeRequest");
const WFHPolicy = require("../models/WFHPolicy");
const WFHRequest = require("../models/WFHRequest");
const ShiftWfhException = require("../models/ShiftWfhException");
const ShiftWfhAuditLog = require("../models/ShiftWfhAuditLog");
const User = require("../models/User");
const Employee = require("../models/Employee");
const Team = require("../models/Team");
const Leave = require("../models/Leave");
const Holiday = require("../models/Holiday");
const Notification = require("../models/notification");
const { excludeArchivedEmployeeUsers } = require("../services/employeeArchive.service");

const success = (res, data, message = "Operation completed successfully", status = 200, pagination = null) =>
  res.status(status).json({ success: true, message, data, pagination });

const failure = (res, message, status = 400, errors = []) =>
  res.status(status).json({ success: false, message, errors });

const isObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value));
const normalizeRole = (role) => {
  const value = String(role || "").toLowerCase().replace(/[_\s-]/g, "");
  if (["teamlead", "teamleader", "tl"].includes(value)) return "teamlead";
  if (value.includes("admin")) return "admin";
  if (value.includes("hr")) return "hr";
  return value;
};

async function resolveEmployee(employeeId) {
  if (!isObjectId(employeeId)) return null;
  const user = await User.findOne(await excludeArchivedEmployeeUsers({
    _id: employeeId,
    isDeleted: { $ne: true },
  })).lean();
  if (user) {
    return {
      user,
      employee: await Employee.findOne({
        $or: [{ userID: user._id }, { userId: user._id }, { user: user._id }],
      }).lean(),
    };
  }
  const employee = await Employee.findById(employeeId).lean();
  if (!employee) return null;
  const linkedUser = employee.userID || employee.userId
    ? await User.findOne(await excludeArchivedEmployeeUsers({
      _id: employee.userID || employee.userId,
      isDeleted: { $ne: true },
    })).lean()
    : null;
  return { user: linkedUser, employee };
}

async function canonicalEmployeeId(employeeId) {
  const resolved = await resolveEmployee(employeeId);
  if (!resolved) return null;
  return String(resolved.user ? resolved.user._id : resolved.employee._id);
}

async function isTeamMember(actor, employeeId) {
  const employee = await Employee.findById(employeeId).lean();
  const actorId = String(actor._id);
  const teams = await Team.find({
    $or: [
      { teamLeadUser: actor._id },
      { teamLeadEmployee: actor._id },
      { teamLeadId: actorId },
    ],
  }).lean();
  if (!teams.length) return false;
  for (const team of teams) {
    if ((team.employees || []).some((id) => String(id) === String(employeeId))) return true;
  }
  if (employee) {
    if (String(employee.teamLeadUser || "") === actorId) return true;
    if (String(employee.teamLeadEmployee || "") === actorId) return true;
  }
  return false;
}

async function canAccessEmployee(actor, employeeId) {
  const role = normalizeRole(actor.role);
  if (role === "admin" || role === "hr") return true;
  if (String(actor._id) === String(employeeId)) return true;
  if (role === "teamlead" || actor.isTeamLead) return isTeamMember(actor, employeeId);
  return false;
}

async function audit(actor, action, entityType, entityId, employeeId = null, beforeData = null, afterData = null, reason = null) {
  await ShiftWfhAuditLog.create({
    action, entityType, entityId,
    actorId: actor._id,
    employeeId,
    reason,
    beforeData,
    afterData,
  });
}

async function notify(userId, title, message, type, meta = {}) {
  if (!userId) return;
  await Notification.create({ userId, title, message, type, meta });
}

function validateTimeRange(startTime, endTime) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)) {
    return "startTime and endTime must use HH:mm format";
  }
  return null;
}

exports.createShift = async (req, res) => {
  try {
    if (!req.body.name || !req.body.code) return failure(res, "name and code are required", 400);
    const timeError = validateTimeRange(req.body.startTime, req.body.endTime);
    if (timeError) return failure(res, timeError, 400);
    if (req.body.workingHours == null || Number(req.body.workingHours) < 0) return failure(res, "workingHours is required", 400);
    if (req.body.minimumWorkingHours != null && Number(req.body.minimumWorkingHours) > Number(req.body.workingHours)) return failure(res, "minimumWorkingHours cannot exceed workingHours", 400);
    if (await Shift.exists({ code: String(req.body.code).trim().toUpperCase(), status: "active" })) return failure(res, "An active shift with this code already exists", 409);
    const crossesMidnight = req.body.crossesMidnight != null
      ? Boolean(req.body.crossesMidnight)
      : (req.body.endTime && req.body.startTime && req.body.endTime < req.body.startTime);
    const shift = await Shift.create({
      ...req.body,
      crossesMidnight,
      code: String(req.body.code).trim().toUpperCase(),
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });
    await audit(req.user, "SHIFT_CREATED", "Shift", shift._id, null, null, shift.toObject());
    return success(res, shift, "Shift created successfully", 201);
  } catch (error) {
    return failure(res, error.message || "Unable to create shift", error.name === "ValidationError" ? 400 : 500);
  }
};

exports.listShifts = async (req, res) => {
  const page = Math.max(parseInt(req.query.page || "1", 10), 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit || "20", 10), 1), 100);
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.code) filter.code = new RegExp(String(req.query.code), "i");
  const [items, total] = await Promise.all([
    Shift.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Shift.countDocuments(filter),
  ]);
  return success(res, items, "Shifts retrieved successfully", 200, { page, limit, total, pages: Math.ceil(total / limit) });
};

exports.getShift = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid shift ID", 400);
  const shift = await Shift.findById(req.params.id).lean();
  return shift ? success(res, shift) : failure(res, "Shift not found", 404);
};

exports.updateShift = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid shift ID", 400);
  const before = await Shift.findById(req.params.id);
  if (!before) return failure(res, "Shift not found", 404);
  if (req.body.startTime || req.body.endTime) {
    const start = req.body.startTime || before.startTime;
    const end = req.body.endTime || before.endTime;
    const timeError = validateTimeRange(start, end);
    if (timeError) return failure(res, timeError, 400);
  }
  const duplicate = await Shift.exists({ _id: { $ne: before._id }, code: String(req.body.code || before.code).toUpperCase(), status: "active" });
  if (duplicate) return failure(res, "An active shift with this code already exists", 409);
  const update = { ...req.body };
  delete update._id;
  delete update.createdBy;
  delete update.createdAt;
  delete update.updatedAt;
  delete update.version;
  update.code = req.body.code ? String(req.body.code).toUpperCase() : before.code;
  update.updatedBy = req.user._id;
  const updated = await Shift.findOneAndUpdate(
    { _id: before._id },
    { $set: update, $inc: { version: 1 } },
    { new: true, runValidators: true }
  );
  await audit(req.user, "SHIFT_UPDATED", "Shift", before._id, null, before.toObject(), updated.toObject());
  return success(res, updated, "Shift updated successfully");
};

exports.setShiftStatus = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid shift ID", 400);
  if (!["active", "inactive"].includes(req.body.status)) return failure(res, "Invalid shift status", 400);
  const before = await Shift.findById(req.params.id);
  if (!before) return failure(res, "Shift not found", 404);
  before.status = req.body.status;
  before.updatedBy = req.user._id;
  await before.save();
  await audit(req.user, req.body.status === "active" ? "SHIFT_ACTIVATED" : "SHIFT_DEACTIVATED", "Shift", before._id, null, before.toObject(), before.toObject(), req.body.reason);
  return success(res, before, "Shift status updated");
};

exports.getShiftHistory = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid shift ID", 400);
  const logs = await ShiftWfhAuditLog.find({ entityType: "Shift", entityId: req.params.id }).sort({ timestamp: -1 }).lean();
  return success(res, logs);
};

async function validateAssignmentConflict(employeeId, effectiveFrom, effectiveTo, excludeId = null) {
  const start = new Date(effectiveFrom);
  const end = effectiveTo ? new Date(effectiveTo) : null;
  if (Number.isNaN(start.getTime()) || (end && Number.isNaN(end.getTime())) || (end && end < start)) return "Invalid assignment dates";
  const overlapFilter = {
    employeeId,
    status: "active",
    effectiveFrom: { $lte: end || new Date("9999-12-31T23:59:59.999Z") },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: start } }],
  };
  if (excludeId) overlapFilter._id = { $ne: excludeId };
  if (await ShiftAssignment.exists(overlapFilter)) return "Overlapping active shift assignment";
  return null;
}

exports.listShiftAssignments = async (req, res) => {
  const filter = {};
  if (req.query.employeeId) {
    if (!await canAccessEmployee(req.user, req.query.employeeId)) return failure(res, "Forbidden", 403);
    const employeeId = await canonicalEmployeeId(req.query.employeeId);
    if (!employeeId) return failure(res, "Employee not found", 404);
    filter.employeeId = employeeId;
  } else if (normalizeRole(req.user.role) === "employee") {
    filter.employeeId = req.user._id;
  } else if (normalizeRole(req.user.role) === "teamlead") {
    const teams = await Team.find({
      $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
    }).lean();
    filter.employeeId = { $in: (teams.flatMap((team) => team.employees || [])).map(String) };
  }
  const page = Math.max(parseInt(req.query.page || "1", 10), 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit || "20", 10), 1), 100);
  const [items, total] = await Promise.all([
    ShiftAssignment.find(filter).populate("shiftId", "name code startTime endTime crossesMidnight").sort({ effectiveFrom: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ShiftAssignment.countDocuments(filter),
  ]);
  return success(res, items, "Assignments retrieved successfully", 200, { page, limit, total, pages: Math.ceil(total / limit) });
};

exports.createShiftAssignment = async (req, res) => {
  try {
    const employeeId = await canonicalEmployeeId(req.body.employeeId);
    if (!employeeId) return failure(res, "Employee not found", 404);
    const resolved = await resolveEmployee(req.body.employeeId);
    if (resolved.employee && (resolved.employee.isDeactivated || ["inactive", "resigned", "terminated"].includes(String(resolved.employee.employeeStatus || resolved.employee.status).toLowerCase()) )) {
      return failure(res, "Employee is inactive", 400);
    }
    if (!isObjectId(req.body.shiftId)) return failure(res, "Invalid shift ID", 400);
    const shift = await Shift.findOne({ _id: req.body.shiftId, status: "active" });
    if (!shift) return failure(res, "Active shift not found", 404);
    const conflict = await validateAssignmentConflict(employeeId, req.body.effectiveFrom, req.body.effectiveTo);
    if (conflict) return failure(res, conflict, 409);
    const assignment = await ShiftAssignment.create({
      employeeId,
      shiftId: shift._id,
      assignmentType: req.body.assignmentType || "permanent",
      effectiveFrom: req.body.effectiveFrom,
      effectiveTo: req.body.effectiveTo || null,
      status: req.body.effectiveTo && new Date(req.body.effectiveTo) < new Date() ? "expired" : "active",
      assignmentReason: req.body.assignmentReason || "",
      assignedBy: req.user._id,
    });
    await audit(req.user, "SHIFT_ASSIGNED", "ShiftAssignment", assignment._id, assignment.employeeId, null, assignment.toObject());
    await notify(assignment.employeeId, "Shift Assigned", `You have been assigned shift ${shift.name}.`, "SHIFT_ASSIGNED", { assignmentId: assignment._id });
    return success(res, assignment, "Shift assigned successfully", 201);
  } catch (error) {
    return failure(res, error.message || "Unable to assign shift", error.name === "ValidationError" ? 400 : 500);
  }
};

exports.bulkAssignShifts = async (req, res) => {
  const employeeIds = Array.isArray(req.body.employeeIds) ? req.body.employeeIds : [];
  if (!employeeIds.length) return failure(res, "employeeIds must contain at least one employee", 400);
  if (!req.body.confirmed) return failure(res, "Bulk assignment requires confirmation", 400);
  if (!isObjectId(req.body.shiftId)) return failure(res, "Invalid shift ID", 400);
  const shift = await Shift.findOne({ _id: req.body.shiftId, status: "active" });
  if (!shift) return failure(res, "Active shift not found", 404);
  const canonical = [];
  for (const rawId of employeeIds) {
    const id = await canonicalEmployeeId(rawId);
    if (!id) return failure(res, `Invalid or inactive employee: ${rawId}`, 400);
    const resolved = await resolveEmployee(rawId);
    if (resolved.employee && (resolved.employee.isDeactivated || ["inactive", "resigned", "terminated"].includes(String(resolved.employee.employeeStatus || resolved.employee.status).toLowerCase()))) {
      return failure(res, `Employee is inactive: ${rawId}`, 400);
    }
    if (canonical.includes(id)) return failure(res, "Duplicate employee IDs are not allowed", 400);
    canonical.push(id);
  }
  for (const employeeId of canonical) {
    const conflict = await validateAssignmentConflict(employeeId, req.body.effectiveFrom, req.body.effectiveTo);
    if (conflict) return failure(res, `${conflict} for employee ${employeeId}`, 409);
  }
  const docs = canonical.map((employeeId) => ({
    employeeId,
    shiftId: shift._id,
    assignmentType: req.body.assignmentType || "bulk",
    effectiveFrom: req.body.effectiveFrom,
    effectiveTo: req.body.effectiveTo || null,
    status: req.body.effectiveTo && new Date(req.body.effectiveTo) < new Date() ? "expired" : "active",
    assignmentReason: req.body.assignmentReason || "",
    assignedBy: req.user._id,
  }));
  const assignments = await ShiftAssignment.insertMany(docs, { ordered: true });
  for (const assignment of assignments) {
    await audit(req.user, "BULK_SHIFT_ASSIGNED", "ShiftAssignment", assignment._id, assignment.employeeId, null, assignment.toObject());
    await notify(assignment.employeeId, "Shift Assigned", `You have been assigned shift ${shift.name}.`, "SHIFT_ASSIGNED");
  }
  return success(res, { summary: { requested: canonical.length, assigned: assignments.length }, assignments }, "Bulk shift assignment completed", 201);
};

exports.getShiftAssignment = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid assignment ID", 400);
  const assignment = await ShiftAssignment.findById(req.params.id).lean();
  if (!assignment) return failure(res, "Shift assignment not found", 404);
  if (!await canAccessEmployee(req.user, assignment.employeeId)) return failure(res, "Forbidden", 403);
  return success(res, assignment);
};

exports.updateShiftAssignment = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid assignment ID", 400);
  const before = await ShiftAssignment.findById(req.params.id);
  if (!before) return failure(res, "Shift assignment not found", 404);
  if (!await canAccessEmployee(req.user, before.employeeId)) return failure(res, "Forbidden", 403);
  if (req.body.shiftId) {
    if (!await Shift.exists({ _id: req.body.shiftId, status: "active" })) return failure(res, "Active shift not found", 404);
  }
  const from = req.body.effectiveFrom || before.effectiveFrom;
  const to = req.body.effectiveTo !== undefined ? req.body.effectiveTo : before.effectiveTo;
  const conflict = await validateAssignmentConflict(before.employeeId, from, to, before._id);
  if (conflict) return failure(res, conflict, 409);
  Object.assign(before, req.body, { updatedAt: new Date() });
  await before.save();
  await audit(req.user, "SHIFT_ASSIGNMENT_UPDATED", "ShiftAssignment", before._id, before.employeeId, before.toObject(), before.toObject());
  return success(res, before, "Shift assignment updated");
};

exports.getEmployeeAssignments = async (req, res) => {
  if (!isObjectId(req.params.employeeId)) return failure(res, "Invalid employee ID", 400);
  if (!await canAccessEmployee(req.user, req.params.employeeId)) return failure(res, "Forbidden", 403);
  const employeeId = await canonicalEmployeeId(req.params.employeeId);
  if (!employeeId) return failure(res, "Employee not found", 404);
  const items = await ShiftAssignment.find({ employeeId }).populate("shiftId").sort({ effectiveFrom: -1 }).lean();
  return success(res, items);
};

exports.createRotation = async (req, res) => {
  if (!Array.isArray(req.body.shiftSequence) || !req.body.shiftSequence.length) return failure(res, "shiftSequence is required", 400);
  for (const shiftId of req.body.shiftSequence) {
    if (!await Shift.exists({ _id: shiftId, status: "active" })) return failure(res, "Rotation contains an inactive or missing shift", 400);
  }
  const rotation = await ShiftRotation.create({ ...req.body, createdBy: req.user._id });
  await audit(req.user, "SHIFT_ROTATION_CREATED", "ShiftRotation", rotation._id, null, null, rotation.toObject());
  return success(res, rotation, "Shift rotation created", 201);
};

exports.listRotations = async (req, res) => success(res, await ShiftRotation.find().populate("shiftSequence").sort({ createdAt: -1 }).lean());

exports.updateRotation = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid rotation ID", 400);
  const before = await ShiftRotation.findById(req.params.id);
  if (!before) return failure(res, "Shift rotation not found", 404);
  Object.assign(before, req.body);
  await before.save();
  await audit(req.user, "SHIFT_ROTATION_UPDATED", "ShiftRotation", before._id, null, before.toObject(), before.toObject());
  return success(res, before);
};

exports.previewRotation = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid rotation ID", 400);
  const rotation = await ShiftRotation.findById(req.params.id).populate("shiftSequence").lean();
  if (!rotation) return failure(res, "Shift rotation not found", 404);
  const days = Math.max(parseInt(req.query.days || "14", 10), 1);
  const start = new Date(rotation.cycleStartDate);
  const sequence = rotation.shiftSequence || [];
  const preview = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + i);
    preview.push({ date: date.toISOString().slice(0, 10), shift: sequence[i % sequence.length] });
  }
  return success(res, preview);
};

exports.assignRotation = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid rotation ID", 400);
  const rotation = await ShiftRotation.findById(req.params.id);
  if (!rotation) return failure(res, "Shift rotation not found", 404);
  const assignments = [];
  for (const rawEmployeeId of rotation.employeeIds) {
    const employeeId = await canonicalEmployeeId(rawEmployeeId);
    if (!employeeId) continue;
    for (let i = 0; i < rotation.shiftSequence.length; i++) {
      const date = new Date(rotation.cycleStartDate);
      date.setUTCDate(date.getUTCDate() + i);
      const key = { employeeId, shiftId: rotation.shiftSequence[i], effectiveFrom: date };
      const exists = await ShiftAssignment.exists({
        employeeId,
        shiftId: rotation.shiftSequence[i],
        effectiveFrom: date,
        status: "active",
      });
      if (!exists) assignments.push(await ShiftAssignment.create({ ...key, assignmentType: "permanent", status: "active", assignedBy: req.user._id }));
    }
  }
  await audit(req.user, "SHIFT_ROTATION_ASSIGNED", "ShiftRotation", rotation._id, null, null, { assigned: assignments.length });
  return success(res, { assigned: assignments.length, assignments }, "Rotation assignments applied");
};

exports.listShiftChangeRequests = async (req, res) => {
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  const role = normalizeRole(req.user.role);
  if (role === "employee") filter.employeeId = req.user._id;
  else if (role === "teamlead") {
    const teams = await Team.find({
      $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
    }).lean();
    const ids = teams.flatMap((team) => team.employees || []).map(String);
    filter.employeeId = { $in: ids };
  }
  const items = await ShiftChangeRequest.find(filter).populate("requestedShiftId").sort({ createdAt: -1 }).lean();
  return success(res, items);
};

exports.createShiftChangeRequest = async (req, res) => {
  if (!req.body.reason || !String(req.body.reason).trim()) return failure(res, "Reason is required", 400);
  if (!isObjectId(req.body.requestedShiftId)) return failure(res, "Invalid requested shift", 400);
  const requestedShift = await Shift.findOne({ _id: req.body.requestedShiftId, status: "active" });
  if (!requestedShift) return failure(res, "Requested shift is not active", 404);
  if (!req.body.requestedEffectiveDate || Number.isNaN(new Date(req.body.requestedEffectiveDate).getTime())) return failure(res, "Valid requestedEffectiveDate is required", 400);
  const employeeId = normalizeRole(req.user.role) === "employee" ? req.user._id : await canonicalEmployeeId(req.body.employeeId);
  if (!employeeId) return failure(res, "Employee not found", 404);
  if (!await canAccessEmployee(req.user, employeeId) && normalizeRole(req.user.role) !== "admin" && normalizeRole(req.user.role) !== "hr") return failure(res, "Forbidden", 403);
  const current = await ShiftAssignment.findOne({ employeeId, status: "active", effectiveFrom: { $lte: new Date(req.body.requestedEffectiveDate) }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: new Date(req.body.requestedEffectiveDate) } }] }).sort({ effectiveFrom: -1 });
  if (!current) return failure(res, "No valid current shift assignment found", 400);
  const conflict = await validateAssignmentConflict(employeeId, req.body.requestedEffectiveDate, null);
  if (conflict) return failure(res, conflict, 409);
  const request = await ShiftChangeRequest.create({
    employeeId,
    currentShiftId: current.shiftId,
    requestedShiftId: requestedShift._id,
    requestedEffectiveDate: req.body.requestedEffectiveDate,
    reason: req.body.reason,
    attachments: req.body.attachments || [],
    status: "pending",
  });
  await audit(req.user, "SHIFT_CHANGE_REQUESTED", "ShiftChangeRequest", request._id, employeeId, null, request.toObject());
  await notify(employeeId, "Shift Change Submitted", "Your shift change request has been submitted.", "SHIFT_CHANGE_REQUEST");
  return success(res, request, "Shift change request submitted", 201);
};

exports.getShiftChangeRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await ShiftChangeRequest.findById(req.params.id).lean();
  if (!request) return failure(res, "Shift change request not found", 404);
  if (!await canAccessEmployee(req.user, request.employeeId)) return failure(res, "Forbidden", 403);
  return success(res, request);
};

exports.approveShiftChangeRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  if (!["admin", "hr", "teamlead"].includes(normalizeRole(req.user.role))) return failure(res, "Forbidden", 403);
  const request = await ShiftChangeRequest.findById(req.params.id);
  if (!request) return failure(res, "Shift change request not found", 404);
  if (request.status !== "pending") return failure(res, "Request is not pending", 409);
  if (!await canAccessEmployee(req.user, request.employeeId)) return failure(res, "Forbidden", 403);
  const now = new Date(request.requestedEffectiveDate);
  await ShiftAssignment.updateMany({ employeeId: request.employeeId, status: "active", effectiveFrom: { $lte: now } }, { $set: { status: "inactive", effectiveTo: new Date(now.getTime() - 1) } });
  const assignment = await ShiftAssignment.create({
    employeeId: request.employeeId,
    shiftId: request.requestedShiftId,
    assignmentType: "permanent",
    effectiveFrom: now,
    effectiveTo: null,
    status: "active",
    assignmentReason: request.reason,
    assignedBy: req.user._id,
  });
  request.status = "approved";
  request.approvedBy = req.user._id;
  request.approvalHistory.push({ approverId: req.user._id, action: "approved", reason: req.body.reason || "", actedAt: new Date() });
  await request.save();
  await audit(req.user, "SHIFT_CHANGE_APPROVED", "ShiftChangeRequest", request._id, request.employeeId, null, request.toObject());
  await notify(request.employeeId, "Shift Change Approved", "Your shift change request was approved.", "SHIFT_CHANGE_APPROVED");
  return success(res, { request, assignment }, "Shift change request approved");
};

exports.rejectShiftChangeRequest = async (req, res) => {
  if (!req.body.rejectionReason || !String(req.body.rejectionReason).trim()) return failure(res, "Rejection reason is required", 400);
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await ShiftChangeRequest.findById(req.params.id);
  if (!request) return failure(res, "Shift change request not found", 404);
  if (request.status !== "pending") return failure(res, "Request is not pending", 409);
  if (!await canAccessEmployee(req.user, request.employeeId)) return failure(res, "Forbidden", 403);
  request.status = "rejected";
  request.rejectedBy = req.user._id;
  request.rejectionReason = req.body.rejectionReason;
  request.approvalHistory.push({ approverId: req.user._id, action: "rejected", reason: req.body.rejectionReason, actedAt: new Date() });
  await request.save();
  await audit(req.user, "SHIFT_CHANGE_REJECTED", "ShiftChangeRequest", request._id, request.employeeId, null, request.toObject(), req.body.rejectionReason);
  await notify(request.employeeId, "Shift Change Rejected", "Your shift change request was rejected.", "SHIFT_CHANGE_REJECTED");
  return success(res, request, "Shift change request rejected");
};

exports.cancelShiftChangeRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await ShiftChangeRequest.findById(req.params.id);
  if (!request) return failure(res, "Shift change request not found", 404);
  if (normalizeRole(req.user.role) === "employee" && String(req.user._id) !== String(request.employeeId)) return failure(res, "Forbidden", 403);
  if (!["pending", "approved"].includes(request.status)) return failure(res, "Request cannot be cancelled", 409);
  request.status = "cancelled";
  request.approvalHistory.push({ approverId: req.user._id, action: "cancelled", reason: req.body.reason || "", actedAt: new Date() });
  await request.save();
  await audit(req.user, "SHIFT_CHANGE_CANCELLED", "ShiftChangeRequest", request._id, request.employeeId, null, request.toObject(), req.body.reason);
  return success(res, request, "Shift change request cancelled");
};

async function findActivePolicy(employee) {
  const now = new Date();
  const policies = await WFHPolicy.find({ status: "active", effectiveFrom: { $lte: now }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: now } }] }).sort({ effectiveFrom: -1 }).lean();
  return policies.find((policy) => {
    if (policy.eligibleEmployees && policy.eligibleEmployees.length) {
      if (policy.eligibleEmployees.some((id) => String(id) === String(employee._id))) return true;
    }
    if (policy.eligibleDepartments && policy.eligibleDepartments.length) {
      if (policy.eligibleDepartments.some((v) => v === employee.department || v === String(employee.departmentId))) return true;
    }
    if (policy.eligibleDesignations && policy.eligibleDesignations.length) {
      if (policy.eligibleDesignations.includes(employee.designation)) return true;
    }
    if (!policy.eligibleEmployees?.length && !policy.eligibleDepartments?.length && !policy.eligibleDesignations?.length) return true;
    return false;
  }) || null;
}

exports.listWFHRequests = async (req, res) => {
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  const role = normalizeRole(req.user.role);
  if (role === "employee") filter.employeeId = req.user._id;
  else if (role === "teamlead") {
    const teams = await Team.find({
      $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
    }).lean();
    const ids = teams.flatMap((team) => team.employees || []).map(String);
    filter.employeeId = { $in: ids };
  }
  const page = Math.max(parseInt(req.query.page || "1", 10), 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit || "20", 10), 1), 100);
  const [items, total] = await Promise.all([
    WFHRequest.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WFHRequest.countDocuments(filter),
  ]);
  return success(res, items, "WFH requests retrieved successfully", 200, { page, limit, total, pages: Math.ceil(total / limit) });
};

exports.createWFHRequest = async (req, res) => {
  if (!req.body.reason || !String(req.body.reason).trim()) return failure(res, "Reason is required", 400);
  const start = new Date(req.body.startDate);
  const end = new Date(req.body.endDate || req.body.startDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return failure(res, "Invalid WFH date range", 400);
  const duration = req.body.duration || (req.body.halfDayType ? (req.body.halfDayType === "first-half" ? "first-half" : "second-half") : "full-day");
  if (!["full-day", "first-half", "second-half"].includes(duration)) return failure(res, "Invalid WFH duration", 400);
  const employeeId = normalizeRole(req.user.role) === "employee" ? req.user._id : await canonicalEmployeeId(req.body.employeeId);
  if (!employeeId) return failure(res, "Employee not found", 404);
  if (!await canAccessEmployee(req.user, employeeId)) return failure(res, "Forbidden", 403);
  const resolved = await resolveEmployee(employeeId);
  const employee = resolved?.employee || req.user;
  if (resolved?.employee && (resolved.employee.isDeactivated || ["inactive", "resigned", "terminated"].includes(String(resolved.employee.employeeStatus || resolved.employee.status).toLowerCase()))) {
    return failure(res, "Employee is inactive", 400);
  }
  const policy = await findActivePolicy(employee);
  if (!policy) return failure(res, "Employee is not eligible for WFH", 403, [{ code: "WFH_INELIGIBLE" }]);
  if (!policy.allowedDurations.includes(duration)) return failure(res, "WFH duration is not allowed by policy", 400);
  if (policy.attachmentRequired && (!Array.isArray(req.body.attachments) || !req.body.attachments.length)) return failure(res, "Attachment is required", 400);

  const holidays = await Holiday.find({ holidayDate: { $gte: start, $lte: end } }).lean();
  if (policy.holidayRules?.preventOnHoliday !== false && holidays.length) return failure(res, "WFH overlaps a configured holiday", 409);

  const overlap = await WFHRequest.exists({
    employeeId,
    status: { $in: ["pending", "clarification_requested", "approved"] },
    startDate: { $lte: end },
    endDate: { $gte: start },
  });
  if (overlap) return failure(res, "Duplicate or overlapping WFH request", 409);

  if (policy.leaveConflictPolicy !== "allow") {
    const leaveConflict = await Leave.exists({
      employeeId,
      status: "approved",
      startDate: { $lte: end },
      endDate: { $gte: start },
    });
    if (leaveConflict) return failure(res, "WFH conflicts with an approved leave", 409);
  }

  if (policy.maximumWFHDays > 0) {
    const monthStart = new Date(start.getFullYear(), start.getMonth(), 1);
    const monthEnd = new Date(start.getFullYear(), start.getMonth() + 1, 0, 23, 59, 59, 999);
    const approved = await WFHRequest.find({ employeeId, status: "approved", startDate: { $gte: monthStart, $lte: monthEnd } }).lean();
    const used = approved.reduce((sum, item) => sum + Math.max(1, Math.ceil((new Date(item.endDate) - new Date(item.startDate)) / 86400000) + 1), 0);
    const requested = Math.max(1, Math.ceil((end - start) / 86400000) + 1);
    if (used + requested > policy.maximumWFHDays) return failure(res, "WFH monthly limit exceeded", 409);
  }

  const hierarchy = [...(policy.approvalHierarchy || [])].sort((a, b) => a.stage - b.stage);
  let currentApproverId = null;
  if (hierarchy[0]?.role === "team_lead") {
    const employeeRecord = resolved?.employee;
    if (employeeRecord?.teamLeadUser) currentApproverId = employeeRecord.teamLeadUser;
    else if (employeeRecord?.teamLeadEmployee) {
      const lead = await Employee.findById(employeeRecord.teamLeadEmployee).lean();
      if (lead?.userID || lead?.userId) currentApproverId = lead.userID || lead.userId;
    }
  }
  if (hierarchy.length && !currentApproverId && hierarchy[0].role === "team_lead") {
    const lead = await User.findOne({ role: "team lead" }).sort({ createdAt: 1 }).lean();
    currentApproverId = lead ? lead._id : null;
  }
  if (hierarchy.length && hierarchy[0].role === "hr" && !currentApproverId) {
    const hr = await User.findOne({ role: "hr" }).sort({ createdAt: 1 }).lean();
    currentApproverId = hr ? hr._id : null;
  }
  if (hierarchy.length && hierarchy[0].role === "admin" && !currentApproverId) {
    const admin = await User.findOne({ role: "admin" }).sort({ createdAt: 1 }).lean();
    currentApproverId = admin ? admin._id : null;
  }

  const request = await WFHRequest.create({
    employeeId,
    departmentId: employee.departmentId || req.body.departmentId || null,
    designation: employee.designation || req.body.designation || "",
    startDate: start,
    endDate: end,
    duration,
    halfDayType: ["first-half", "second-half"].includes(duration) ? duration : req.body.halfDayType || null,
    reason: req.body.reason,
    attachments: req.body.attachments || [],
    status: "pending",
    policyId: policy._id,
    currentApproverId,
    approvalLevel: 0,
    approvalHistory: [{ approverId: employeeId, stage: 0, action: "submitted", actedAt: new Date() }],
    workLocation: req.body.workLocation || null,
  });
  await audit(req.user, "WFH_SUBMITTED", "WFHRequest", request._id, employeeId, null, request.toObject());
  await notify(employeeId, "WFH Submitted", "Your WFH request has been submitted.", "WFH_SUBMITTED");
  if (currentApproverId) await notify(currentApproverId, "WFH Approval Required", "A WFH request requires your approval.", "WFH_APPROVAL_REQUIRED");
  return success(res, request, "WFH request submitted", 201);
};

exports.getWFHRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await WFHRequest.findById(req.params.id).lean();
  if (!request) return failure(res, "WFH request not found", 404);
  if (!await canAccessEmployee(req.user, request.employeeId)) return failure(res, "Forbidden", 403);
  return success(res, request);
};

async function isAuthorizedWFHApprover(actor, request) {
  const role = normalizeRole(actor.role);
  if (role === "admin") return true;
  if (!request.currentApproverId) return false;
  if (String(request.currentApproverId) === String(actor._id)) return true;
  if (role === "hr") return true;
  return false;
}

exports.approveWFHRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await WFHRequest.findOne({ _id: req.params.id });
  if (!request) return failure(res, "WFH request not found", 404);
  if (request.status !== "pending" && request.status !== "clarification_requested") return failure(res, "Request is not pending", 409);
  if (!await isAuthorizedWFHApprover(req.user, request)) return failure(res, "Forbidden or not the current approver", 403);
  const policy = request.policyId ? await WFHPolicy.findById(request.policyId).lean() : null;
  const hierarchy = policy?.approvalHierarchy ? [...policy.approvalHierarchy].sort((a, b) => a.stage - b.stage) : [];
  const stageIndex = request.approvalLevel || 0;
  const lastStage = Math.max(0, hierarchy.length - 1);
  request.approvalHistory.push({ approverId: req.user._id, stage: stageIndex, action: "approved", reason: req.body.reason || "", actedAt: new Date() });
  if (!hierarchy.length || stageIndex >= lastStage) {
    request.status = "approved";
    request.approvedBy = req.user._id;
    request.currentApproverId = null;
  } else {
    request.approvalLevel = stageIndex + 1;
    const nextRole = hierarchy[stageIndex + 1].role;
    let nextApprover = null;
    if (nextRole === "hr") nextApprover = await User.findOne({ role: "hr" }).sort({ createdAt: 1 }).lean();
    if (nextRole === "admin") nextApprover = await User.findOne({ role: "admin" }).sort({ createdAt: 1 }).lean();
    if (nextRole === "team_lead") {
      const employee = await resolveEmployee(request.employeeId);
      const emp = employee?.employee;
      if (emp?.teamLeadUser) nextApprover = await User.findById(emp.teamLeadUser).lean();
    }
    request.currentApproverId = nextApprover ? nextApprover._id : null;
  }
  await request.save();
  await audit(req.user, request.status === "approved" ? "WFH_APPROVED" : "WFH_APPROVAL_STAGE_COMPLETED", "WFHRequest", request._id, request.employeeId, null, request.toObject());
  await notify(request.employeeId, request.status === "approved" ? "WFH Approved" : "WFH Approval Updated", `Your WFH request is ${request.status}.`, request.status === "approved" ? "WFH_APPROVED" : "WFH_APPROVAL_UPDATED");
  return success(res, request, request.status === "approved" ? "WFH request approved" : "Approval stage completed");
};

exports.rejectWFHRequest = async (req, res) => {
  if (!req.body.rejectionReason || !String(req.body.rejectionReason).trim()) return failure(res, "Rejection reason is required", 400);
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await WFHRequest.findById(req.params.id);
  if (!request) return failure(res, "WFH request not found", 404);
  if (!["pending", "clarification_requested"].includes(request.status)) return failure(res, "Request is not pending", 409);
  if (!await isAuthorizedWFHApprover(req.user, request)) return failure(res, "Forbidden", 403);
  request.status = "rejected";
  request.rejectedBy = req.user._id;
  request.rejectionReason = req.body.rejectionReason;
  request.currentApproverId = null;
  request.approvalHistory.push({ approverId: req.user._id, action: "rejected", reason: req.body.rejectionReason, actedAt: new Date() });
  await request.save();
  await audit(req.user, "WFH_REJECTED", "WFHRequest", request._id, request.employeeId, null, request.toObject(), req.body.rejectionReason);
  await notify(request.employeeId, "WFH Rejected", "Your WFH request was rejected.", "WFH_REJECTED");
  return success(res, request, "WFH request rejected");
};

exports.requestWFHClarification = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  if (!req.body.reason || !String(req.body.reason).trim()) return failure(res, "Clarification reason is required", 400);
  const request = await WFHRequest.findById(req.params.id);
  if (!request) return failure(res, "WFH request not found", 404);
  if (!["pending", "clarification_requested"].includes(request.status)) return failure(res, "Request is not pending", 409);
  if (!await isAuthorizedWFHApprover(req.user, request)) return failure(res, "Forbidden", 403);
  request.status = "clarification_requested";
  request.approvalHistory.push({ approverId: req.user._id, action: "clarification", reason: req.body.reason, actedAt: new Date() });
  await request.save();
  await audit(req.user, "WFH_CLARIFICATION_REQUESTED", "WFHRequest", request._id, request.employeeId, null, request.toObject(), req.body.reason);
  await notify(request.employeeId, "WFH Clarification Required", req.body.reason, "WFH_CLARIFICATION");
  return success(res, request, "Clarification requested");
};

exports.withdrawWFHRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  const request = await WFHRequest.findById(req.params.id);
  if (!request) return failure(res, "WFH request not found", 404);
  if (String(req.user._id) !== String(request.employeeId)) return failure(res, "Forbidden", 403);
  if (!["pending", "clarification_requested"].includes(request.status)) return failure(res, "Request cannot be withdrawn", 409);
  request.status = "cancelled";
  request.cancellationReason = req.body.reason || "Withdrawn by employee";
  request.approvalHistory.push({ approverId: req.user._id, action: "withdrawn", reason: request.cancellationReason, actedAt: new Date() });
  await request.save();
  await audit(req.user, "WFH_WITHDRAWN", "WFHRequest", request._id, request.employeeId, null, request.toObject(), request.cancellationReason);
  return success(res, request, "WFH request withdrawn");
};

exports.cancelWFHRequest = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid request ID", 400);
  if (!req.body.reason || !String(req.body.reason).trim()) return failure(res, "Cancellation reason is required", 400);
  const request = await WFHRequest.findById(req.params.id);
  if (!request) return failure(res, "WFH request not found", 404);
  if (!await canAccessEmployee(req.user, request.employeeId)) return failure(res, "Forbidden", 403);
  if (normalizeRole(req.user.role) === "employee" && String(req.user._id) !== String(request.employeeId)) return failure(res, "Forbidden", 403);
  if (request.status === "cancelled") return failure(res, "WFH request is already cancelled", 409);
  request.status = "cancelled";
  request.cancellationReason = req.body.reason;
  request.currentApproverId = null;
  request.approvalHistory.push({ approverId: req.user._id, action: "cancelled", reason: req.body.reason, actedAt: new Date() });
  await request.save();
  await audit(req.user, "WFH_CANCELLED", "WFHRequest", request._id, request.employeeId, null, request.toObject(), req.body.reason);
  await notify(request.employeeId, "WFH Cancelled", "Your WFH request was cancelled.", "WFH_CANCELLED");
  return success(res, request, "WFH request cancelled");
};

exports.listWFHPolicies = async (req, res) => {
  const filter = req.query.status ? { status: req.query.status } : {};
  const items = await WFHPolicy.find(filter).sort({ createdAt: -1 }).lean();
  return success(res, items);
};

exports.createWFHPolicy = async (req, res) => {
  if (!req.body.policyName) return failure(res, "policyName is required", 400);
  if (req.body.maximumWFHDays != null && Number(req.body.maximumWFHDays) < 0) return failure(res, "maximumWFHDays cannot be negative", 400);
  const policy = await WFHPolicy.create({ ...req.body, createdBy: req.user._id });
  await audit(req.user, "WFH_POLICY_CHANGED", "WFHPolicy", policy._id, null, null, policy.toObject());
  return success(res, policy, "WFH policy created", 201);
};

exports.getWFHPolicy = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid policy ID", 400);
  const policy = await WFHPolicy.findById(req.params.id).lean();
  return policy ? success(res, policy) : failure(res, "WFH policy not found", 404);
};

exports.updateWFHPolicy = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid policy ID", 400);
  const before = await WFHPolicy.findById(req.params.id);
  if (!before) return failure(res, "WFH policy not found", 404);
  Object.assign(before, req.body);
  await before.save();
  await audit(req.user, "WFH_POLICY_CHANGED", "WFHPolicy", before._id, null, before.toObject(), before.toObject());
  return success(res, before, "WFH policy updated");
};

exports.setWFHPolicyStatus = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid policy ID", 400);
  if (!["active", "inactive"].includes(req.body.status)) return failure(res, "Invalid policy status", 400);
  const before = await WFHPolicy.findById(req.params.id);
  if (!before) return failure(res, "WFH policy not found", 404);
  before.status = req.body.status;
  await before.save();
  await audit(req.user, "WFH_POLICY_STATUS_CHANGED", "WFHPolicy", before._id, null, before.toObject(), before.toObject(), req.body.reason);
  return success(res, before, "WFH policy status updated");
};

exports.listExceptions = async (req, res) => {
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.employeeId) {
    if (!await canAccessEmployee(req.user, req.query.employeeId)) return failure(res, "Forbidden", 403);
    filter.employeeId = req.query.employeeId;
  } else {
    const role = normalizeRole(req.user.role);
    if (role === "employee") filter.employeeId = req.user._id;
    if (role === "teamlead") {
      const teams = await Team.find({
        $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
      }).lean();
      filter.employeeId = { $in: teams.flatMap((team) => team.employees || []).map(String) };
    }
  }
  const items = await ShiftWfhException.find(filter).sort({ createdAt: -1 }).lean();
  return success(res, items);
};

exports.resolveException = async (req, res) => {
  if (!isObjectId(req.params.id)) return failure(res, "Invalid exception ID", 400);
  if (!req.body.resolution || !String(req.body.resolution).trim()) return failure(res, "Resolution is required", 400);
  const exception = await ShiftWfhException.findById(req.params.id);
  if (!exception) return failure(res, "Exception not found", 404);
  if (!await canAccessEmployee(req.user, exception.employeeId)) return failure(res, "Forbidden", 403);
  exception.status = "resolved";
  exception.resolution = req.body.resolution;
  exception.resolvedBy = req.user._id;
  exception.resolvedAt = new Date();
  await exception.save();
  await audit(req.user, "SHIFT_WFH_EXCEPTION_RESOLVED", "ShiftWfhException", exception._id, exception.employeeId, null, exception.toObject(), req.body.resolution);
  return success(res, exception, "Exception resolved");
};

exports.getDashboard = async (req, res) => {
  const role = normalizeRole(req.user.role);
  let employeeFilter = {};
  if (role === "employee") employeeFilter = { employeeId: req.user._id };
  if (role === "teamlead") {
    const teams = await Team.find({
      $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
    }).lean();
    employeeFilter = { employeeId: { $in: teams.flatMap((team) => team.employees || []).map(String) } };
  }
  const [activeShifts, assignments, pendingWfh, approvedWfh, openExceptions] = await Promise.all([
    Shift.countDocuments({ status: "active" }),
    ShiftAssignment.countDocuments({ ...employeeFilter, status: "active" }),
    WFHRequest.countDocuments({ ...employeeFilter, status: "pending" }),
    WFHRequest.countDocuments({ ...employeeFilter, status: "approved" }),
    ShiftWfhException.countDocuments({ ...employeeFilter, status: "open" }),
  ]);
  return success(res, {
    activeShifts,
    activeAssignments: assignments,
    pendingWFHRequests: pendingWfh,
    approvedWFHRequests: approvedWfh,
    openExceptions,
  });
};

exports.getReports = async (req, res) => {
  const role = normalizeRole(req.user.role);
  const filter = {};
  if (role === "employee") filter.employeeId = req.user._id;
  if (role === "teamlead") {
    const teams = await Team.find({
      $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
    }).lean();
    filter.employeeId = { $in: teams.flatMap((team) => team.employees || []).map(String) };
  }
  const report = String(req.query.type || "employee-wfh");
  if (report === "employee-shift" || report === "shift-history") {
    const rows = await ShiftAssignment.find(filter).populate("shiftId", "name code").sort({ effectiveFrom: -1 }).lean();
    return success(res, rows);
  }
  if (report === "pending-wfh") filter.status = "pending";
  if (report === "rejected-wfh") filter.status = "rejected";
  if (report === "cancelled-wfh") filter.status = "cancelled";
  if (report === "wfh-attendance-exceptions") {
    const rows = await ShiftWfhException.find({ ...filter, exceptionType: { $in: ["WFH_NO_CHECKIN", "ATTENDANCE_MISMATCH", "MISSING_PUNCH"] } }).lean();
    return success(res, rows);
  }
  const rows = await WFHRequest.find(filter).sort({ startDate: -1 }).lean();
  return success(res, rows);
};

exports.getAuditLogs = async (req, res) => {
  const role = normalizeRole(req.user.role);
  const filter = {};
  if (role === "employee") filter.employeeId = req.user._id;
  if (role === "teamlead") {
    const teams = await Team.find({
      $or: [{ teamLeadUser: req.user._id }, { teamLeadEmployee: req.user._id }, { teamLeadId: String(req.user._id) }],
    }).lean();
    filter.employeeId = { $in: teams.flatMap((team) => team.employees || []).map(String) };
  }
  if (req.query.entityType) filter.entityType = req.query.entityType;
  const items = await ShiftWfhAuditLog.find(filter).sort({ timestamp: -1 }).limit(500).lean();
  return success(res, items);
};
