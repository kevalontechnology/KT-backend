const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const controller = require('../controllers/appraisalController');
const { protect } = require('../middleware/authMiddleware');
const { authorizeRoles } = require('../middleware/roleMiddleware');
const validateRequest = require('../middleware/validateRequest');
const Employee = require('../models/Employee');
const Team = require('../models/Team');
const {
  createCycleSchema,
  updateCycleSchema,
  reviewerOverridesSchema,
  reviewerAssignmentSchema,
  cycleReasonSchema,
  selfAssessmentSchema,
  reviewSchema,
  adminDecisionSchema,
  returnForCorrectionSchema,
  acknowledgeSchema,
  reassignmentSchema,
  deadlineExtensionSchema,
  incrementRecommendationSchema,
  incrementDecisionSchema,
  goalSchema,
  recordVersionSchema,
} = require('../validators/appraisal.validators');

router.use(protect);

router.use(async (req, res, next) => {
  try {
    const role = String(req.user.role || '').trim().toLowerCase().replace(/[_\s-]+/g, '');
    if (role !== 'employee') return next();
    const userId = req.user._id || req.user.id || req.user.userId;
    if (!userId && !req.user.email) return next();
    const employee = await Employee.findOne({
      $or: [
        ...(mongoose.isValidObjectId(userId) ? [
          { userID: userId },
          { userId },
          { user: userId },
        ] : []),
        ...(req.user.email ? [{ email: req.user.email.toLowerCase() }] : []),
      ],
    }).select('_id role designation isTeamLead').lean();
    if (employee && (
      employee.isTeamLead === true
      || String(employee.role || '').trim().toLowerCase().replace(/[_\s-]+/g, '') === 'teamlead'
      || String(employee.designation || '').trim().toLowerCase().replace(/[_\s-]+/g, '') === 'teamlead'
    )) {
      req.user.isTeamLead = true;
      req.user.role = 'team lead';
      return next();
    }
    if (userId) {
      const objectId = mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : null;
      const leadMatch = [userId, objectId, employee?._id].filter(Boolean);
      const [hasTeam, hasSubordinate] = await Promise.all([
        Team.exists({
          $or: [
            { teamLeadUser: { $in: leadMatch } },
            { teamLeadEmployee: { $in: leadMatch } },
            { teamLead: { $in: leadMatch } },
            { teamLeadId: String(userId) },
          ],
        }),
        Employee.exists({
          $or: [
            { teamLeadUser: { $in: leadMatch } },
            { teamLeadEmployee: { $in: leadMatch } },
            { teamLeadId: String(userId) },
          ],
        }),
      ]);
      if (hasTeam || hasSubordinate) {
        req.user.isTeamLead = true;
        req.user.role = 'team lead';
      }
    }
    next();
  } catch (err) {
    next(err);
  }
});

router.get('/dashboard', controller.dashboard);

router.get('/cycles', authorizeRoles('admin', 'hr'), controller.listCycles);
router.post('/cycles', authorizeRoles('admin', 'hr'), validateRequest(createCycleSchema), controller.createCycle);
router.get('/cycles/:id', authorizeRoles('admin', 'hr'), controller.getCycle);
router.patch('/cycles/:id', authorizeRoles('admin', 'hr'), validateRequest(updateCycleSchema), controller.updateCycle);
router.delete('/cycles/:id', authorizeRoles('admin', 'hr'), validateRequest(cycleReasonSchema), controller.deleteCycle);
router.post('/cycles/:id/close', authorizeRoles('admin', 'hr'), validateRequest(cycleReasonSchema), controller.closeCycle);
router.post('/cycles/:id/archive', authorizeRoles('admin', 'hr'), validateRequest(cycleReasonSchema), controller.archiveCycle);
router.get('/cycles/:id/eligible-employees', authorizeRoles('admin', 'hr'), controller.eligibleEmployees);
router.get('/cycles/:id/reviewers', authorizeRoles('admin', 'hr'), controller.availableReviewers);
router.get('/cycles/:id/reviewer-assignments', authorizeRoles('admin', 'hr'), controller.getReviewerAssignments);
router.put('/cycles/:id/reviewer-overrides', authorizeRoles('admin', 'hr'), validateRequest(reviewerOverridesSchema), controller.saveReviewerOverrides);
router.put('/cycles/:id/reviewer-assignments', authorizeRoles('admin', 'hr'), validateRequest(reviewerOverridesSchema), controller.saveReviewerOverrides);
router.put('/cycles/:id/reviewer-assignments/:employeeId', authorizeRoles('admin', 'hr'), validateRequest(reviewerAssignmentSchema), controller.saveReviewerAssignment);
router.get('/cycles/:cycleId/activation-readiness', authorizeRoles('admin', 'hr'), controller.activationReadiness);
router.post('/cycles/:cycleId/activate', authorizeRoles('admin', 'hr'), controller.activateCycle);
router.post('/cycles/:id/deadline-extension', authorizeRoles('admin', 'hr'), validateRequest(deadlineExtensionSchema), controller.extendDeadline);

router.get('/records', controller.listRecords);
router.get('/records/:id', controller.getRecord);
router.post('/records/:id/self-assessment', authorizeRoles('employee', 'team lead'), validateRequest(selfAssessmentSchema), controller.saveSelfAssessment);
router.post('/records/:id/team-lead-review', authorizeRoles('team lead'), validateRequest(reviewSchema), controller.teamLeadReview);
router.post('/records/:id/return-for-correction', authorizeRoles('team lead', 'hr', 'admin'), validateRequest(returnForCorrectionSchema), controller.returnForCorrection);
router.post('/records/:id/hr-review', authorizeRoles('hr'), validateRequest(reviewSchema), controller.hrReview);
router.post('/records/:id/admin-decision', authorizeRoles('admin'), validateRequest(adminDecisionSchema), controller.adminDecision);
router.post('/records/:id/publish', authorizeRoles('admin', 'hr'), validateRequest(recordVersionSchema), controller.publish);
router.post('/records/:id/acknowledge', authorizeRoles('employee', 'team lead'), validateRequest(acknowledgeSchema), controller.acknowledge);
router.post('/records/:id/reassign-reviewer', authorizeRoles('admin', 'hr'), validateRequest(reassignmentSchema), controller.reassignReviewer);
router.get('/records/:id/goals', controller.listGoals);
router.post('/records/:id/goals', validateRequest(goalSchema), controller.createGoal);

router.get('/history/:employeeId', controller.history);
router.get('/reports/export', authorizeRoles('admin', 'hr'), controller.exportReports);
router.get('/reports', authorizeRoles('admin', 'hr'), controller.reports);
router.get('/audit', authorizeRoles('admin', 'hr'), controller.auditHistory);
router.get('/increments', authorizeRoles('admin', 'hr'), controller.increments);
router.post('/records/:id/increment-recommendation', authorizeRoles('hr'), validateRequest(incrementRecommendationSchema), controller.recommendIncrement);
router.post('/increments/:id/decision', authorizeRoles('admin'), validateRequest(incrementDecisionSchema), controller.decideIncrement);

module.exports = router;
