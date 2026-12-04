const mongoose = require('mongoose');

const appraisalSelfAssessmentSchema = new mongoose.Schema({
  appraisalRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalRecord', required: true, index: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  achievements: { type: String, default: '' },
  completedProjects: { type: String, default: '' },
  majorContributions: { type: String, default: '' },
  goalsAchieved: { type: String, default: '' },
  skillsLearned: { type: String, default: '' },
  trainingCompleted: { type: String, default: '' },
  strengths: { type: String, default: '' },
  improvementAreas: { type: String, default: '' },
  challenges: { type: String, default: '' },
  futureGoals: { type: String, default: '' },
  employeeComments: { type: String, default: '' },
  evidenceReferences: [{ type: String, trim: true }],
  criteriaRatings: [{ key: String, rating: { type: Number, min: 1, max: 5 } }],
  weightedScore: { type: Number, default: null, min: 0, max: 100 },
  status: { type: String, enum: ['Draft', 'Submitted'], default: 'Draft' },
  submittedAt: { type: Date, default: null },
  version: { type: Number, default: 1 },
}, { timestamps: true });

appraisalSelfAssessmentSchema.index({ appraisalRecordId: 1, status: 1, version: -1 });
module.exports = mongoose.models.AppraisalSelfAssessment || mongoose.model('AppraisalSelfAssessment', appraisalSelfAssessmentSchema);
