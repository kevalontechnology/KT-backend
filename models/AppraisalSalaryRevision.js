const mongoose = require('mongoose');

const appraisalSalaryRevisionSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
  appraisalRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalRecord', required: true, index: true },
  previousSalarySnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
  proposedSalary: { type: Number, default: null },
  revisedSalary: { type: Number, default: null },
  incrementAmount: { type: Number, default: null },
  incrementPercentage: { type: Number, default: null },
  promotionTitle: { type: String, default: '' },
  effectiveDate: { type: Date, default: null },
  recommendationStatus: { type: String, enum: ['Draft', 'Recommended', 'Withdrawn'], default: 'Draft' },
  approvalStatus: { type: String, enum: ['Pending', 'Approved', 'Returned', 'Rejected'], default: 'Pending' },
  reason: { type: String, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  decisionBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  decisionAt: { type: Date, default: null },
  decisionReason: { type: String, default: '' },
}, { timestamps: true });

appraisalSalaryRevisionSchema.index({ employeeId: 1, appraisalRecordId: 1 });
appraisalSalaryRevisionSchema.index({ appraisalRecordId: 1, approvalStatus: 1, updatedAt: -1 });
module.exports = mongoose.models.AppraisalSalaryRevision || mongoose.model('AppraisalSalaryRevision', appraisalSalaryRevisionSchema);
