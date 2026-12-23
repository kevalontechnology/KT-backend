const { z } = require('zod');
const mongoose = require('mongoose');

const objectId = z.string().refine((value) => mongoose.isValidObjectId(value), 'Invalid ObjectId');
const dateString = z.string().datetime({ offset: true });

const criterionSchema = z.object({
  key: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  weight: z.number().finite().min(0).max(100),
});

const createCycleSchema = z.object({
  name: z.string().trim().min(2).max(160),
  description: z.string().trim().max(3000).optional(),
  frequency: z.enum(['Quarterly', 'Half-Yearly', 'Yearly', 'Custom']).default('Half-Yearly'),
  startDate: dateString,
  endDate: dateString,
  selfAssessmentDeadline: dateString,
  teamLeadReviewDeadline: dateString,
  hrReviewDeadline: dateString,
  adminApprovalDeadline: dateString,
  publicationDeadline: dateString,
  eligibleEmployees: z.array(objectId).optional(),
  eligibleDepartments: z.array(objectId).optional(),
  eligibleTeams: z.array(objectId).optional(),
  eligibleEmploymentTypes: z.array(z.string().trim().min(1)).optional(),
  excludedEmployees: z.array(objectId).optional(),
  reviewerAssignments: z.array(z.object({
    employeeId: objectId,
    teamLeadId: objectId,
    supportingReviewerIds: z.array(objectId).optional(),
  })).optional(),
  evaluationTemplate: z.object({
    name: z.string().trim().min(1).max(160).optional(),
    ratingScale: z.literal(5).optional(),
    criteria: z.array(criterionSchema).optional(),
  }).optional(),
  goalsSettings: z.object({ enabled: z.boolean() }).optional(),
  pipSettings: z.object({ enabled: z.boolean() }).optional(),
});

const updateCycleSchema = createCycleSchema.partial();

const reviewerOverridesSchema = z.object({
  reviewerAssignments: z.array(z.object({
    employeeId: objectId,
    teamLeadId: objectId,
    supportingReviewerIds: z.array(objectId).optional(),
  })),
  reason: z.string().trim().min(3).max(1000),
}).strict();

const reviewerAssignmentSchema = z.object({
  teamLeadId: objectId,
  supportingReviewerIds: z.array(objectId).optional(),
  reason: z.string().trim().min(3).max(1000),
}).strict();

const cycleReasonSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
}).strict();

const ratingSchema = z.array(z.object({
  key: z.string().trim().min(1),
  rating: z.number().int().min(1).max(5),
})).min(1);

const selfAssessmentSchema = z.object({
  draft: z.boolean().optional(),
  version: z.number().int().min(1),
  achievements: z.string().max(5000).optional(),
  completedTasks: z.string().max(5000).optional(),
  contributions: z.string().max(5000).optional(),
  completedProjects: z.string().max(5000).optional(),
  majorContributions: z.string().max(5000).optional(),
  goalsAchieved: z.string().max(5000).optional(),
  skillsLearned: z.string().max(5000).optional(),
  trainingCompleted: z.string().max(5000).optional(),
  strengths: z.string().max(5000).optional(),
  improvements: z.string().max(5000).optional(),
  improvementAreas: z.string().max(5000).optional(),
  challenges: z.string().max(5000).optional(),
  futureGoals: z.string().max(5000).optional(),
  comments: z.string().max(5000).optional(),
  employeeComments: z.string().max(5000).optional(),
  evidenceReferences: z.array(z.string().trim().max(1000)).max(50).optional(),
  criteriaRatings: z.array(z.object({
    key: z.string().trim().min(1),
    rating: z.number().int().min(1).max(5),
  })).optional(),
}).strict();

const reviewSchema = z.object({
  criteriaRatings: ratingSchema,
  evidence: z.string().max(5000).optional(),
  examples: z.string().max(5000).optional(),
  strengths: z.string().max(5000).optional(),
  improvementAreas: z.string().max(5000).optional(),
  comments: z.string().max(5000).optional(),
  recommendations: z.string().max(5000).optional(),
  version: z.number().int().min(1),
}).strict();

const adminDecisionSchema = z.object({
  decision: z.enum(['Approved', 'Returned', 'Rejected']),
  reason: z.string().trim().min(3).max(3000),
  version: z.number().int().min(1),
}).strict();

const acknowledgeSchema = z.object({
  acknowledged: z.literal(true),
  response: z.string().max(3000).optional(),
  version: z.number().int().min(1),
}).strict();

const recordVersionSchema = z.object({
  version: z.number().int().min(1),
}).strict();

const reassignmentSchema = z.object({
  replacementTeamLeadId: objectId,
  reason: z.string().trim().min(3).max(1000),
}).strict();

const deadlineExtensionSchema = z.object({
  deadlineField: z.enum([
    'selfAssessmentDeadline',
    'teamLeadReviewDeadline',
    'hrReviewDeadline',
    'adminApprovalDeadline',
    'publicationDeadline',
  ]),
  newDeadline: dateString,
  reason: z.string().trim().min(3).max(1000),
}).strict();

const returnForCorrectionSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
  version: z.number().int().min(1),
}).strict();

const incrementRecommendationSchema = z.object({
  reason: z.string().trim().min(3).max(3000),
  effectiveDate: dateString,
  proposedIncrement: z.object({
    proposedSalary: z.number().finite().positive().optional(),
    incrementAmount: z.number().finite().min(0).optional(),
    incrementPercentage: z.number().finite().min(0).optional(),
  }).partial().optional(),
  promotion: z.object({
    title: z.string().trim().min(1).max(160).optional(),
  }).optional(),
}).strict().refine(
  (value) => Boolean(
    (value.proposedIncrement && Object.values(value.proposedIncrement).some((item) => item !== undefined))
    || value.promotion?.title,
  ),
  'Provide an increment or promotion recommendation',
);

const incrementDecisionSchema = z.object({
  decision: z.enum(['Approved', 'Rejected']),
  reason: z.string().trim().min(3).max(1000),
}).strict();

const goalSchema = z.object({
  title: z.string().trim().min(2).max(160),
  description: z.string().max(3000).optional(),
  metric: z.string().max(300).optional(),
  targetDate: z.string().datetime({ offset: true }).optional(),
  progress: z.number().min(0).max(100).optional(),
  status: z.enum(['Not Started', 'In Progress', 'Completed', 'Cancelled']).optional(),
}).strict();

module.exports = {
  createCycleSchema,
  updateCycleSchema,
  reviewerOverridesSchema,
  reviewerAssignmentSchema,
  cycleReasonSchema,
  selfAssessmentSchema,
  reviewSchema,
  adminDecisionSchema,
  returnForCorrectionSchema,
  incrementRecommendationSchema,
  incrementDecisionSchema,
  acknowledgeSchema,
  reassignmentSchema,
  deadlineExtensionSchema,
  goalSchema,
  recordVersionSchema,
};
