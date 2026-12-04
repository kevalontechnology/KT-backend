const mongoose = require('mongoose');

const appraisalPerformanceReviewSchema = new mongoose.Schema({
  appraisalRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'AppraisalRecord', required: true, index: true },
  reviewerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  reviewerRole: { type: String, enum: ['Team Lead', 'HR'], required: true },
  reviewType: { type: String, enum: ['Team Lead', 'HR'], required: true },
  criteriaRatings: [{ key: String, rating: { type: Number, min: 1, max: 5 } }],
  weightedScore: { type: Number, required: true, min: 0, max: 100 },
  evidence: { type: String, default: '' },
  examples: { type: String, default: '' },
  strengths: { type: String, default: '' },
  improvementAreas: { type: String, default: '' },
  comments: { type: String, default: '' },
  recommendations: { type: String, default: '' },
  status: { type: String, enum: ['Draft', 'Submitted'], default: 'Submitted' },
  submittedAt: { type: Date, default: () => new Date() },
  version: { type: Number, default: 1 },
}, { timestamps: true });

appraisalPerformanceReviewSchema.index({ appraisalRecordId: 1, reviewType: 1, version: -1 });
module.exports = mongoose.models.AppraisalPerformanceReview || mongoose.model('AppraisalPerformanceReview', appraisalPerformanceReviewSchema);
