const mongoose = require("mongoose");

const wfhRequestSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  departmentId: { type: mongoose.Schema.Types.ObjectId, ref: "Department", default: null },
  designation: { type: String, default: "", trim: true },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  duration: { type: String, enum: ["full-day", "first-half", "second-half"], required: true },
  halfDayType: { type: String, enum: ["first-half", "second-half", null], default: null },
  reason: { type: String, required: true, trim: true },
  attachments: [{ type: String, trim: true }],
  status: { type: String, enum: ["pending", "clarification_requested", "approved", "rejected", "cancelled"], default: "pending", index: true },
  policyId: { type: mongoose.Schema.Types.ObjectId, ref: "WFHPolicy", default: null },
  currentApproverId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  approvalLevel: { type: Number, default: 0 },
  approvalHistory: [{
    approverId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    stage: Number,
    action: { type: String, enum: ["submitted", "approved", "rejected", "clarification", "cancelled", "withdrawn"] },
    reason: String,
    actedAt: { type: Date, default: Date.now },
  }],
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  rejectionReason: { type: String, default: null },
  cancellationReason: { type: String, default: null },
  workLocation: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true, optimisticConcurrency: true });

wfhRequestSchema.index({ employeeId: 1, startDate: 1, endDate: 1, status: 1 });
wfhRequestSchema.index({ status: 1, startDate: 1, endDate: 1 });

module.exports = mongoose.model("WFHRequest", wfhRequestSchema);
