const mongoose = require("mongoose");

const wfhPolicySchema = new mongoose.Schema({
  policyName: { type: String, required: true, trim: true },
  eligibleEmployees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  eligibleDepartments: [{ type: String, trim: true }],
  eligibleDesignations: [{ type: String, trim: true }],
  maximumWFHDays: { type: Number, min: 0, default: 0 },
  allowedDurations: [{ type: String, enum: ["full-day", "first-half", "second-half"], default: ["full-day"] }],
  attachmentRequired: { type: Boolean, default: false },
  approvalHierarchy: [{
    stage: { type: Number, required: true },
    role: { type: String, enum: ["team_lead", "hr", "admin"], required: true },
  }],
  weeklyOffRules: { type: mongoose.Schema.Types.Mixed, default: {} },
  holidayRules: { type: mongoose.Schema.Types.Mixed, default: {} },
  editingRules: { type: mongoose.Schema.Types.Mixed, default: {} },
  cancellationRules: { type: mongoose.Schema.Types.Mixed, default: {} },
  leaveConflictPolicy: { type: String, enum: ["prevent", "allow"], default: "prevent" },
  effectiveFrom: { type: Date, required: true, default: Date.now },
  effectiveTo: { type: Date, default: null },
  status: { type: String, enum: ["active", "inactive"], default: "active" },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

wfhPolicySchema.index({ status: 1, effectiveFrom: 1, effectiveTo: 1 });

module.exports = mongoose.model("WFHPolicy", wfhPolicySchema);
