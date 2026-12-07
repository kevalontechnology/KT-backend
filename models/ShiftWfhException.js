const mongoose = require("mongoose");

const exceptionSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  exceptionType: { type: String, enum: [
    "INVALID_SHIFT", "MISSING_SHIFT", "EXPIRED_ASSIGNMENT", "OVERLAPPING_ASSIGNMENT",
    "ROTATION_CONFLICT", "WFH_INELIGIBLE", "DUPLICATE_WFH", "LEAVE_WFH_CONFLICT",
    "MISSING_APPROVER", "APPROVAL_DELAY", "MISSING_PUNCH", "DUPLICATE_PUNCH",
    "WFH_NO_CHECKIN", "ATTENDANCE_MISMATCH", "HISTORICAL_SHIFT_CONFLICT"
  ], required: true },
  affectedDate: { type: Date, required: true },
  description: { type: String, required: true, trim: true },
  severity: { type: String, enum: ["low", "medium", "high", "critical"], default: "medium" },
  status: { type: String, enum: ["open", "resolved", "dismissed"], default: "open", index: true },
  resolution: { type: String, default: null },
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  resolvedAt: { type: Date, default: null },
}, { timestamps: true });

exceptionSchema.index({ employeeId: 1, exceptionType: 1, affectedDate: 1, status: 1 });

module.exports = mongoose.model("ShiftWfhException", exceptionSchema);
