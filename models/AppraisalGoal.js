const mongoose = require('mongoose');

const appraisalGoalSchema = new mongoose.Schema({
  appraisalRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalRecord', required: true, index: true },
  title: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  metric: { type: String, default: '' },
  targetDate: { type: Date, default: null },
  progress: { type: Number, default: 0, min: 0, max: 100 },
  status: { type: String, enum: ['Not Started', 'In Progress', 'Completed', 'Cancelled'], default: 'Not Started' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

appraisalGoalSchema.index({ appraisalRecordId: 1, status: 1 });
module.exports = mongoose.models.AppraisalGoal || mongoose.model('AppraisalGoal', appraisalGoalSchema);
