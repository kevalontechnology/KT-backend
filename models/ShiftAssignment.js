const mongoose = require("mongoose");

const shiftAssignmentSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  shiftId: { type: mongoose.Schema.Types.ObjectId, ref: "Shift", required: true, index: true },
  assignmentType: { type: String, enum: ["permanent", "temporary", "individual", "bulk", "department"], default: "permanent" },
  effectiveFrom: { type: Date, required: true },
  effectiveTo: { type: Date, default: null },
  status: { type: String, enum: ["active", "inactive", "expired"], default: "active" },
  assignmentReason: { type: String, default: "", trim: true },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

shiftAssignmentSchema.index({ employeeId: 1, effectiveFrom: 1, effectiveTo: 1, status: 1 });
shiftAssignmentSchema.index({ shiftId: 1, status: 1 });

module.exports = mongoose.model("ShiftAssignment", shiftAssignmentSchema);
