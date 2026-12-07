const ShiftAssignment = require("../models/ShiftAssignment");
const WFHRequest = require("../models/WFHRequest");
const ShiftWfhException = require("../models/ShiftWfhException");
const ShiftWfhAuditLog = require("../models/ShiftWfhAuditLog");
const Notification = require("../models/notification");

let schedulerTimer = null;
let schedulerStarted = false;

const notifyOnce = async (userId, title, message, type, meta) => {
  const duplicate = await Notification.findOne({
    userId,
    type,
    "meta.dedupeKey": meta.dedupeKey,
  }).lean();
  if (duplicate) return null;
  return Notification.create({ userId, title, message, type, meta });
};

const runShiftWfhJobs = async () => {
  const now = new Date();

  const expiredAssignments = await ShiftAssignment.find({
    status: "active",
    effectiveTo: { $ne: null, $lt: now },
  }).lean();
  for (const assignment of expiredAssignments) {
    await ShiftAssignment.updateOne(
      { _id: assignment._id, status: "active" },
      { $set: { status: "expired" } }
    );
    const dedupeKey = `shift-expired:${assignment._id}:${assignment.effectiveTo.toISOString().slice(0, 10)}`;
    await notifyOnce(
      assignment.employeeId,
      "Shift Assignment Expired",
      "Your temporary shift assignment has expired.",
      "SHIFT_ASSIGNMENT_EXPIRED",
      { dedupeKey, assignmentId: assignment._id }
    );
    const exceptionExists = await ShiftWfhException.exists({
      employeeId: assignment.employeeId,
      exceptionType: "EXPIRED_ASSIGNMENT",
      affectedDate: assignment.effectiveTo,
      status: "open",
    });
    if (!exceptionExists) {
      await ShiftWfhException.create({
        employeeId: assignment.employeeId,
        exceptionType: "EXPIRED_ASSIGNMENT",
        affectedDate: assignment.effectiveTo,
        description: "Temporary shift assignment expired.",
        severity: "medium",
      });
    }
  }

  const pending = await WFHRequest.find({
    status: { $in: ["pending", "clarification_requested"] },
  }).lean();
  for (const request of pending) {
    const delayHours = (now.getTime() - new Date(request.createdAt).getTime()) / 3600000;
    if (delayHours < 24 || !request.currentApproverId) continue;
    const dedupeKey = `wfh-reminder:${request._id}:${Math.floor(delayHours / 24)}days`;
    await notifyOnce(
      request.currentApproverId,
      "WFH Approval Reminder",
      "A WFH request is awaiting your approval.",
      "WFH_APPROVAL_REMINDER",
      { dedupeKey, requestId: request._id }
    );
  }

  return {
    expiredAssignments: expiredAssignments.length,
    pendingRequestsChecked: pending.length,
  };
};

const startShiftWfhScheduler = () => {
  if (schedulerStarted) return;
  schedulerStarted = true;
  runShiftWfhJobs().catch((error) => console.error("Shift/WFH scheduler startup error:", error.message));
  schedulerTimer = setInterval(() => {
    runShiftWfhJobs().catch((error) => console.error("Shift/WFH scheduler error:", error.message));
  }, 60 * 1000);
};

const stopShiftWfhScheduler = () => {
  schedulerStarted = false;
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
};

module.exports = {
  runShiftWfhJobs,
  startShiftWfhScheduler,
  stopShiftWfhScheduler,
};
