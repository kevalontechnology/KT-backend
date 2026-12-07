const mongoose = require('mongoose');

const employeeDeletionAuditSchema = new mongoose.Schema(
  {
    operationId: { type: String, required: true, unique: true, index: true },
    deletedEmployeeId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    employeeReference: {
      employeeCode: { type: String, default: null },
      companyId: { type: mongoose.Schema.Types.ObjectId, default: null }
    },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    deletedByRole: { type: String, required: true },
    deletionReason: { type: String, required: true, trim: true },
    deletedAt: { type: Date, default: null },
    deletionStatus: {
      type: String,
      enum: ['started', 'completed', 'failed'],
      default: 'started',
      index: true
    },
    affectedCollections: [{ type: String }],
    deletedRecordCounts: { type: mongoose.Schema.Types.Mixed, default: {} },
    retainedRecordCounts: { type: mongoose.Schema.Types.Mixed, default: {} },
    errorCode: { type: String, default: null }
  },
  { timestamps: true }
);

const EmployeeDeletionAudit =
  mongoose.models.EmployeeDeletionAudit ||
  mongoose.model('EmployeeDeletionAudit', employeeDeletionAuditSchema);

module.exports = EmployeeDeletionAudit;
