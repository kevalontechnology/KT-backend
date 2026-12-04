const mongoose = require('mongoose');

const appraisalApprovalSchema = new mongoose.Schema({
  appraisalRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalRecord', required: true, index: true },
  approverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  decision: { type: String, enum: ['Approved', 'Returned', 'Rejected'], required: true },
  reason: { type: String, default: '' },
  rejectionReason: { type: String, default: '' },
  proposedIncrement: { type: mongoose.Schema.Types.Mixed, default: null },
  promotion: { type: mongoose.Schema.Types.Mixed, default: null },
  effectiveDate: { type: Date, default: null },
  approvalStatus: { type: String, enum: ['Pending', 'Approved', 'Returned', 'Rejected'], default: 'Pending' },
  approvedAt: { type: Date, default: null },
  version: { type: Number, default: 1 },
}, { timestamps: true });

module.exports = mongoose.models.AppraisalApproval || mongoose.model('AppraisalApproval', appraisalApprovalSchema);
