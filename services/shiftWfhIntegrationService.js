const mongoose = require("mongoose");
const ShiftAssignment = require("../models/ShiftAssignment");
const WFHRequest = require("../models/WFHRequest");
const ShiftWfhException = require("../models/ShiftWfhException");

const toWorkDate = (value = new Date()) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid work date");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};

const resolveEffectiveShift = async (employeeId, workDate) => {
  if (!mongoose.Types.ObjectId.isValid(String(employeeId))) return null;
  const date = new Date(`${toWorkDate(workDate)}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  const assignment = await ShiftAssignment.findOne({
    employeeId,
    status: "active",
    effectiveFrom: { $lte: date },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: date } }],
  }).sort({ effectiveFrom: -1 }).lean();
  return assignment?.shiftId || null;
};

const resolveApprovedWFH = async (employeeId, workDate) => {
  if (!mongoose.Types.ObjectId.isValid(String(employeeId))) return null;
  const start = new Date(`${toWorkDate(workDate)}T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return WFHRequest.findOne({
    employeeId,
    status: "approved",
    startDate: { $lt: end },
    endDate: { $gte: start },
  }).lean();
};

const resolveAttendanceContext = async (employeeId, workDate) => {
  const [shiftId, wfhRequest] = await Promise.all([
    resolveEffectiveShift(employeeId, workDate),
    resolveApprovedWFH(employeeId, workDate),
  ]);
  return {
    workDate: toWorkDate(workDate),
    shiftId,
    wfhRequest,
  };
};

const createExceptionOnce = async ({
  employeeId,
  exceptionType,
  affectedDate,
  description,
  severity = "medium",
}) => {
  if (!mongoose.Types.ObjectId.isValid(String(employeeId))) return null;
  const existing = await ShiftWfhException.findOne({
    employeeId,
    exceptionType,
    affectedDate,
    status: "open",
  }).lean();
  if (existing) return existing;
  return ShiftWfhException.create({
    employeeId,
    exceptionType,
    affectedDate,
    description,
    severity,
  });
};

module.exports = {
  toWorkDate,
  resolveEffectiveShift,
  resolveApprovedWFH,
  resolveAttendanceContext,
  createExceptionOnce,
};
