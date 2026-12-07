const mongoose = require("mongoose");

const shiftChangeRequestSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  currentShiftId: { type: mongoose.Schema.Types.ObjectId, ref: "Shift", default: null },
  requestedShiftId: { type: mongoose.Schema.Types.ObjectId, ref: "Shift", required: true },
  requestedEffectiveDate: { type: Date, required: true },
  reason: { type: String, required: true, trim: true },
  attachments: [{ type: String, trim: true }],
  status: { type: String, enum: ["pending", "approved", "rejected", "cancelled"], default: "pending", index: true },
  currentApproverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  approvalHistory: [{
    approverId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    action: { type: String, enum: ["approved", "rejected", "cancelled", "clarification"] },
    reason: String,
    actedAt: { type: Date, default: Date.now },
  }],
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  rejectionReason: { type: String, default: null },
}, { timestamps: true, optimisticConcurrency: true });

shiftChangeRequestSchema.index({ employeeId: 1, status: 1, requestedEffectiveDate: 1 });

module.exports = mongoose.model("ShiftChangeRequest", shiftChangeRequestSchema);
