const express = require('express');
const router = express.Router();

const ktEmployeeController = require('../controllers/employeeController');
const finEmployeeController = require('../controllers/employee.controller');
const upload = require('../middleware/uploadMiddleware');
const authenticate = require('../middleware/authenticate');
const { authorizeRoles } = require('../middleware/roleMiddleware');
const access = require('../middleware/companyAccess');
const validate = require('../middleware/validateRequest');
const {
  createEmployeeSchema,
  updateEmployeeSchema,  
  employeeQuerySchema, 
  validateQuery
} = require('../validators/employee.validators');

const employeeDocuments = upload.fields([
  { name: "aadharCard", maxCount: 1 },
  { name: "panCard", maxCount: 1 },
  { name: "resume", maxCount: 1 },
  { name: "offerLetter", maxCount: 1 },
  { name: "joiningLetter", maxCount: 1 },
  { name: "certificates", maxCount: 10 },
]);

const { protect } = require('../middleware/authMiddleware');
const requireAdminOrHr = [
  protect,
  authorizeRoles('admin', 'hr', 'super admin')
];

// Keep named routes ahead of the generic /:id handler.
router.get('/resolve-for-deletion', protect, finEmployeeController.resolveForDeletion);
router.get('/documents', requireAdminOrHr, ktEmployeeController.getAllEmployeeDocuments);
router.get('/documents/:employeeId', protect, ktEmployeeController.getEmployeeDocuments);

// ================= KT HRMS EMPLOYEE ENDPOINTS =================
router.put('/assign-tl/:id', protect, authorizeRoles('admin', 'hr', 'super admin'), ktEmployeeController.assignTeamLead);
router.put('/remove-tl/:id', protect, authorizeRoles('admin', 'hr', 'super admin'), ktEmployeeController.removeTeamLead);
router.post('/add', protect, authorizeRoles('admin', 'hr', 'super admin'), employeeDocuments, ktEmployeeController.addEmployee);
router.get(
  '/list',
  authenticate,
  authorizeRoles('admin', 'hr', 'team lead'),
  ktEmployeeController.getEmployeeList
);
router.get(
  '/history',
  protect,
  authorizeRoles('admin', 'hr'),
  ktEmployeeController.getAllEmployeeHistory
);
router.get(
  '/profile/:id',
  protect,
  authorizeRoles('admin', 'hr'),
  ktEmployeeController.getEmployeeProfile
);
router.put('/lifecycle/:id', protect, authorizeRoles('admin', 'hr', 'super admin'), ktEmployeeController.updateEmployeeLifecycle);
router.put('/update/:id', protect, authorizeRoles('admin', 'hr', 'super admin'), ktEmployeeController.updateEmployee);
router.put('/edit/:id', protect, authorizeRoles('admin', 'hr', 'super admin'), employeeDocuments, ktEmployeeController.editEmployee);

// Legacy delete paths hide records; permanent deletion remains available only at /hard-delete.
router.get('/:employeeId/deletion-impact', protect, finEmployeeController.deletionImpact);
router.delete('/:employeeId', requireAdminOrHr, ktEmployeeController.softDeleteEmployeeRequest);

// ================= DEACTIVATION & REACTIVATION ENDPOINTS =================
router.post('/:id/deactivate', requireAdminOrHr, ktEmployeeController.deactivateEmployee);
router.put('/:id/deactivate', requireAdminOrHr, ktEmployeeController.deactivateEmployee);
router.patch('/:id/deactivate', requireAdminOrHr, ktEmployeeController.deactivateEmployee);
router.put('/deactivate/:id', requireAdminOrHr, ktEmployeeController.deactivateEmployee);

router.post('/:id/reactivate', requireAdminOrHr, ktEmployeeController.reactivateEmployee);
router.put('/:id/reactivate', requireAdminOrHr, ktEmployeeController.reactivateEmployee);
router.patch('/:id/reactivate', requireAdminOrHr, ktEmployeeController.reactivateEmployee);
router.put('/reactivate/:id', requireAdminOrHr, ktEmployeeController.reactivateEmployee);

// Soft-delete routes (backward compatible with legacy delete calls)
router.delete('/delete/:id', requireAdminOrHr, ktEmployeeController.softDeleteEmployeeRequest);
router.delete('/remove/:id', requireAdminOrHr, ktEmployeeController.softDeleteEmployeeRequest);
router.delete('/hard-delete/:id', protect, ktEmployeeController.hardDeleteEmployee);
router.delete('/:id', requireAdminOrHr, ktEmployeeController.softDeleteEmployeeRequest);


// ================= FINANCE EMPLOYEE ENDPOINTS =================
router.post('/', authenticate, validate(createEmployeeSchema), access, finEmployeeController.create);
router.get('/', authenticate, validateQuery(employeeQuerySchema), access, finEmployeeController.list);

// General ID fallback routes
router.get('/:id', authenticate, access, async (req, res, next) => {
  try {
    return await finEmployeeController.get(req, res, next);
  } catch (err) {
    return ktEmployeeController.getEmployeeProfile(req, res, next);
  }
});

router.put('/:id', authenticate, (req, res, next) => {
  if (req.header('x-company-id') || req.query?.companyId || req.body?.companyId) {
    return validate(updateEmployeeSchema)(req, res, () => {
      return access(req, res, () => {
        return finEmployeeController.update(req, res, next);
      });
    });
  }
  return ktEmployeeController.updateEmployee(req, res, next);
});

module.exports = router;
