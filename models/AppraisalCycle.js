const mongoose = require('mongoose');

const appraisalCycleSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '', trim: true },
  frequency: { type: String, enum: ['Quarterly', 'Half-Yearly', 'Yearly', 'Custom'], default: 'Half-Yearly' },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  selfAssessmentDeadline: { type: Date, required: true },
  teamLeadReviewDeadline: { type: Date, required: true },
  hrReviewDeadline: { type: Date, required: true },
  adminApprovalDeadline: { type: Date, required: true },
  publicationDeadline: { type: Date, required: true },
  eligibleEmployees: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],
  eligibleDepartments: [{ type: mongoose.Schema.Types.Mixed }],
  eligibleTeams: [{ type: mongoose.Schema.Types.Mixed }],
  eligibleEmploymentTypes: [{ type: String, trim: true }],
  excludedEmployees: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],
  reviewerAssignments: [{
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    teamLeadId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    supportingReviewerIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  }],
  evaluationTemplate: {
    name: { type: String, default: 'Default Appraisal Template', trim: true },
    ratingScale: { type: Number, default: 5, enum: [5] },
    criteria: [{
      key: { type: String, required: true, trim: true },
      name: { type: String, required: true, trim: true },
      weight: { type: Number, required: true, min: 0, max: 100 },
    }],
  },
  goalsSettings: {
    enabled: { type: Boolean, default: true },
  },
  pipSettings: {
    enabled: { type: Boolean, default: false },
  },
  status: { type: String, enum: ['Draft', 'Scheduled', 'Active', 'Under Review', 'Completed', 'Archived', 'Cancelled'], default: 'Draft' },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', default: null, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  activatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  activatedAt: { type: Date, default: null },
  version: { type: Number, default: 1 },
}, { timestamps: true });

appraisalCycleSchema.index({ status: 1, startDate: 1, endDate: 1 });
appraisalCycleSchema.index({ companyId: 1, status: 1, startDate: 1 });

module.exports = mongoose.models.AppraisalCycle || mongoose.model('AppraisalCycle', appraisalCycleSchema);
