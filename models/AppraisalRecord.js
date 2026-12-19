const mongoose = require('mongoose');

const appraisalRecordSchema = new mongoose.Schema({
  cycleId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalCycle', required: true, index: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
  employeeSnapshot: {
    department: { type: String, default: '' },
    departmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', default: null },
    designation: { type: String, default: '' },
    employmentType: { type: String, default: '' },
  },
  currentStage: { type: String, enum: ['Self Assessment', 'Team Lead Review', 'HR Review', 'Admin Decision', 'Publication', 'Acknowledgement'], default: 'Self Assessment' },
  status: { type: String, enum: ['Draft', 'Submitted', 'Pending review', 'Review completed', 'Returned', 'Approved', 'Rejected', 'Published', 'Acknowledged'], default: 'Draft' },
  assignedTeamLeadId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  supportingReviewerIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  selfAssessmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalSelfAssessment', default: null },
  teamLeadReviewId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalPerformanceReview', default: null },
  hrReviewId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalPerformanceReview', default: null },
  approvalId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalApproval', default: null },
  finalScore: { type: Number, default: null, min: 0, max: 100 },
  decision: { type: String, enum: ['None', 'Approved', 'Returned', 'Rejected'], default: 'None' },
  nextResponsibleOwner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  returnedStage: { type: String, default: null },
  returnReason: { type: String, default: null },
  returnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  returnedAt: { type: Date, default: null },
  dueDate: { type: Date, default: null },
  publishedAt: { type: Date, default: null },
  acknowledgedAt: { type: Date, default: null },
  employeeResponse: { type: String, default: '' },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', default: null, index: true },
  version: { type: Number, default: 1 },
}, { timestamps: true });

appraisalRecordSchema.index({ cycleId: 1, employeeId: 1 }, { unique: true });
appraisalRecordSchema.index({ status: 1, currentStage: 1 });
appraisalRecordSchema.index({ companyId: 1, status: 1, currentStage: 1, dueDate: 1 });
appraisalRecordSchema.index({ companyId: 1, assignedTeamLeadId: 1, status: 1, updatedAt: -1 });
appraisalRecordSchema.index({ companyId: 1, employeeId: 1, updatedAt: -1 });

module.exports = mongoose.models.AppraisalRecord || mongoose.model('AppraisalRecord', appraisalRecordSchema);
