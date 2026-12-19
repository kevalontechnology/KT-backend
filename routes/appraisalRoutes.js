const express = require('express');
const router = express.Router();
const controller = require('../controllers/appraisalController');
const { protect } = require('../middleware/authMiddleware');
const { authorizeRoles } = require('../middleware/roleMiddleware');
const validateRequest = require('../middleware/validateRequest');
const {
  createCycleSchema,
  updateCycleSchema,
  selfAssessmentSchema,
  reviewSchema,
  adminDecisionSchema,
  acknowledgeSchema,
  reassignmentSchema,
  deadlineExtensionSchema,
  goalSchema,
  recordVersionSchema,
} = require('../validators/appraisal.validators');

router.use(protect);

router.get('/dashboard', controller.dashboard);

router.get('/cycles', authorizeRoles('admin', 'hr'), controller.listCycles);
router.post('/cycles', authorizeRoles('admin', 'hr'), validateRequest(createCycleSchema), controller.createCycle);
router.get('/cycles/:id', authorizeRoles('admin', 'hr'), controller.getCycle);
router.patch('/cycles/:id', authorizeRoles('admin', 'hr'), validateRequest(updateCycleSchema), controller.updateCycle);
router.get('/cycles/:cycleId/activation-readiness', authorizeRoles('admin', 'hr'), controller.activationReadiness);
router.post('/cycles/:cycleId/activate', authorizeRoles('admin', 'hr'), controller.activateCycle);
router.post('/cycles/:id/deadline-extension', authorizeRoles('admin', 'hr'), validateRequest(deadlineExtensionSchema), controller.extendDeadline);

router.get('/records', controller.listRecords);
router.get('/records/:id', controller.getRecord);
router.post('/records/:id/self-assessment', authorizeRoles('employee'), validateRequest(selfAssessmentSchema), controller.saveSelfAssessment);
router.post('/records/:id/team-lead-review', authorizeRoles('team lead'), validateRequest(reviewSchema), controller.teamLeadReview);
router.post('/records/:id/hr-review', authorizeRoles('admin', 'hr'), validateRequest(reviewSchema), controller.hrReview);
router.post('/records/:id/admin-decision', authorizeRoles('admin'), validateRequest(adminDecisionSchema), controller.adminDecision);
router.post('/records/:id/publish', authorizeRoles('admin', 'hr'), validateRequest(recordVersionSchema), controller.publish);
router.post('/records/:id/acknowledge', authorizeRoles('employee'), validateRequest(acknowledgeSchema), controller.acknowledge);
router.post('/records/:id/reassign-reviewer', authorizeRoles('admin', 'hr'), validateRequest(reassignmentSchema), controller.reassignReviewer);
router.get('/records/:id/goals', controller.listGoals);
router.post('/records/:id/goals', validateRequest(goalSchema), controller.createGoal);

router.get('/history/:employeeId', controller.history);
router.get('/reports', authorizeRoles('admin', 'hr'), controller.reports);
router.get('/audit', authorizeRoles('admin', 'hr'), controller.auditHistory);
router.get('/increments', authorizeRoles('admin', 'hr'), controller.increments);

module.exports = router;
