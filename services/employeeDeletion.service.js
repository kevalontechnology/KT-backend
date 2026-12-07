const mongoose = require('mongoose');
const Employee = require('../models/Employee');
const User = require('../models/User');
const Company = require('../models/Company');
const Role = require('../models/Role');
const EmployeeDeletionAudit = require('../models/EmployeeDeletionAudit');

const CONFIRMATION_PHRASE = 'DELETE PERMANENTLY';

const safeRequire = (name, path) => {
  try {
    if (mongoose.models[name]) return mongoose.models[name];
    return require(path);
  } catch (_) {
    return null;
  }
};

const models = () => ({
  EmployeeDocument: safeRequire('EmployeeDocument', '../models/EmployeeDocument'),
  EmployeeHistory: safeRequire('EmployeeHistory', '../models/EmployeeHistory'),
  Notification: safeRequire('Notification', '../models/notification'),
  Session: safeRequire('Session', '../models/Session'),
  Screenshot: safeRequire('Screenshot', '../models/Screenshot'),
  InactivityEvent: safeRequire('InactivityEvent', '../models/InactivityEvent'),
  Attendance: safeRequire('Attendance', '../models/Attendance'),
  Leave: safeRequire('Leave', '../models/Leave'),
  LeaveBalance: safeRequire('LeaveBalance', '../models/LeaveBalance'),
  WFHRequest: safeRequire('WFHRequest', '../models/WFHRequest'),
  ShiftChangeRequest: safeRequire('ShiftChangeRequest', '../models/ShiftChangeRequest'),
  ShiftAssignment: safeRequire('ShiftAssignment', '../models/ShiftAssignment'),
  AdjustmentRequest: safeRequire('AdjustmentRequest', '../models/AdjustmentRequest'),
  ApprovalTask: safeRequire('ApprovalTask', '../models/ApprovalTask'),
  MonthlySalary: safeRequire('MonthlySalary', '../models/MonthlySalary'),
  Payroll: safeRequire('Payroll', '../models/Payroll'),
  Payslip: safeRequire('Payslip', '../models/Payslip'),
  Salary: safeRequire('Salary', '../models/Salary'),
  SalaryStructure: safeRequire('SalaryStructure', '../models/SalaryStructure'),
  EmployeeDeduction: safeRequire('EmployeeDeduction', '../models/EmployeeDeduction'),
  EmployeePerformance: safeRequire('EmployeePerformance', '../models/EmployeePerformance'),
  AppraisalRecord: safeRequire('AppraisalRecord', '../models/AppraisalRecord'),
  AppraisalSelfAssessment: safeRequire('AppraisalSelfAssessment', '../models/AppraisalSelfAssessment'),
  AppraisalSalaryRevision: safeRequire('AppraisalSalaryRevision', '../models/AppraisalSalaryRevision'),
  TeamMember: safeRequire('TeamMember', '../models/TeamMember'),
  TeamLeadActivity: safeRequire('TeamLeadActivity', '../models/TeamLeadActivity'),
  DailyReport: safeRequire('DailyReport', '../models/DailyReport'),
  DailyUpdate: safeRequire('dailyUpdate', '../models/dailyUpdateModel'),
  Expense: safeRequire('Expense', '../models/Expense'),
  FinanceUser: safeRequire('FinanceUser', '../models/FinanceUser')
});

const normalizeRole = (role) => String(role || '').trim().toLowerCase().replace(/[_\s-]+/g, '');

const getTargetIds = (employee, user) => {
  const ids = [employee._id];
  if (employee.userID) ids.push(employee.userID);
  if (employee.userId) ids.push(employee.userId);
  if (user?._id) ids.push(user._id);
  return [...new Set(ids.map((value) => String(value)))].map((value) =>
    mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value
  );
};

const orFilters = (fields, ids) => ({
  $or: fields.flatMap((field) => [
    { [field]: { $in: ids } },
  ])
});

const countModel = async (Model, filter = {}) => Model ? Model.countDocuments(filter) : 0;

async function canPermanentlyDelete(req) {
  if (!req.user) return { ok: false, status: 401, message: 'Unauthorized' };

  const role = normalizeRole(req.user.role);
  const isSuperAdmin = role === 'superadmin';
  if (isSuperAdmin) return { ok: true, role: 'super admin' };

  if (role === 'admin') return { ok: true, role: 'admin' };

  let companyId = req.user.companyId;
  if (!companyId && req.params?.companyId) companyId = req.params.companyId;
  if (!companyId && req.user.companyAccess?.length) {
    const active = req.user.companyAccess.find((entry) => entry.isActive !== false);
    companyId = active?.companyId;
  }

  if (companyId) {
    const company = await Company.findById(companyId).select('createdBy').lean();
    if (company && String(company.createdBy) === String(req.user._id)) {
      return { ok: true, role: 'admin' };
    }
  }

  if (normalizeRole(role) !== 'hr') {
    return { ok: false, status: 403, message: 'Team Lead and Employee accounts cannot permanently delete employees' };
  }

  if (
    req.user.permanentEmployeeDeletePermission === true ||
    req.user.employeePermanentDeletePermission === true
  ) {
    return { ok: true, role: 'hr' };
  }

  if (Array.isArray(req.user.companyAccess) && companyId) {
    for (const access of req.user.companyAccess) {
      if (
        normalizeRole(access.role) === 'hr' &&
        (
          access.permanentEmployeeDeletePermission === true ||
          access.permissions?.permanentEmployeeDelete === true ||
          access.permissions?.EmployeeDeletion?.level === 'full'
        )
      ) {
        return { ok: true, role: 'hr' };
      }
    }
  }

  if (companyId) {
    const roleDoc = await Role.findOne({
      companyId,
      name: /^(hr|human resources)$/i,
      isDeleted: { $ne: true }
    }).lean();
    const permission = roleDoc?.permissions?.find?.((item) =>
      ['EmployeeDeletion', 'PermanentEmployeeDelete', 'Employees'].includes(item.module)
    );
    if (permission && ['manage', 'full'].includes(String(permission.level).toLowerCase())) {
      return { ok: true, role: 'hr' };
    }
  }

  return { ok: false, status: 403, message: 'HR permanent-delete permission is not configured' };
}

const findEmployee = async (employeeId) => {
  if (!mongoose.isValidObjectId(employeeId)) {
    return { error: 'INVALID_EMPLOYEE_ID', status: 400, message: 'Invalid employee ID' };
  }
  const employee = await Employee.findById(employeeId);
  if (!employee) return { error: 'EMPLOYEE_NOT_FOUND', status: 404, message: 'Employee not found' };
  return { employee };
};

async function buildImpact(employee) {
  const dbModels = models();
  let user = null;
  if (employee.userID || employee.userId) user = await User.findById(employee.userID || employee.userId).lean();
  if (!user && employee.email) user = await User.findOne({ email: employee.email.toLowerCase() }).lean();

  const ids = getTargetIds(employee, user);
  const dependencies = {};
  const blockingReasons = [];

  const isActive = employee.isDeactivated !== true &&
    !['inactive', 'resigned', 'terminated'].includes(String(employee.employeeStatus || employee.status || '').toLowerCase());

  if (isActive) {
    blockingReasons.push({
      code: 'ACTIVE_EMPLOYMENT',
      collection: 'Employee',
      count: 1,
      message: 'Employee is still active. Deactivate or resolve employment status first.'
    });
  }

  const deletable = [
    ['EmployeeDocument', 'EmployeeDocument', ['employeeID', 'employeeId']],
    ['EmployeeHistory', 'EmployeeHistory', ['employeeID', 'employeeId']],
    ['notifications', 'Notification', ['userId']],
    ['sessions', 'Session', ['userId']],
    ['screenshots', 'Screenshot', ['userId']],
    ['inactivityEvents', 'InactivityEvent', ['userId']],
    ['leaveBalances', 'LeaveBalance', ['employeeId', 'userId']],
    ['employeePerformance', 'EmployeePerformance', ['employeeID', 'employeeId', 'userId']],
    ['appraisalRecords', 'AppraisalRecord', ['employeeId']],
    ['appraisalSelfAssessments', 'AppraisalSelfAssessment', ['employeeId']],
    ['appraisalSalaryRevisions', 'AppraisalSalaryRevision', ['employeeId']],
    ['teamMemberships', 'TeamMember', ['userId', 'employeeId']],
    ['teamLeadActivity', 'TeamLeadActivity', ['employeeId', 'teamLeadId']],
    ['dailyReports', 'DailyReport', ['employeeId', 'userId']],
    ['dailyUpdates', 'DailyUpdate', ['userId']],
    ['adjustmentRequests', 'AdjustmentRequest', ['userId', 'employeeId']],
    ['expenses', 'Expense', ['employeeId']]
  ];

  for (const [key, modelName, fields] of deletable) {
    const Model = dbModels[modelName];
    if (!Model) continue;
    const count = await countModel(Model, orFilters(fields, ids));
    dependencies[key] = {
      count,
      action: count ? 'eligible_for_deletion' : 'no_records',
      classification: 'A'
    };
  }

  const retained = [
    ['attendance', 'Attendance', ['userId', 'employeeId']],
    ['leave', 'Leave', ['employeeId', 'userId']],
    ['wfh', 'WFHRequest', ['employeeId', 'userId']],
    ['shiftChangeRequests', 'ShiftChangeRequest', ['employeeId', 'userId']],
    ['shiftAssignments', 'ShiftAssignment', ['employeeId', 'userId']],
    ['monthlySalary', 'MonthlySalary', ['employeeId', 'userId']],
    ['payroll', 'Payroll', ['employeeId', 'userId']],
    ['payslips', 'Payslip', ['employeeId', 'userId']],
    ['salary', 'Salary', ['employeeId', 'userId']],
    ['salaryStructures', 'SalaryStructure', ['employeeId', 'userId']],
    ['employeeDeductions', 'EmployeeDeduction', ['employeeId', 'userId']]
  ];

  for (const [key, modelName, fields] of retained) {
    const Model = dbModels[modelName];
    if (!Model) continue;
    const count = await countModel(Model, orFilters(fields, ids));
    dependencies[key] = {
      count,
      action: count ? 'retain_and_anonymize_reference' : 'no_records',
      classification: 'C'
    };
  }

  const pendingLeave = dbModels.Leave ? await countModel(dbModels.Leave, {
    ...orFilters(['employeeId', 'userId'], ids),
    status: { $in: ['pending', 'pending_hr', 'pending_admin'] }
  }) : 0;
  const pendingWfh = dbModels.WFHRequest ? await countModel(dbModels.WFHRequest, {
    ...orFilters(['employeeId', 'userId'], ids),
    status: { $in: ['pending', 'clarification_requested'] }
  }) : 0;
  const pendingShift = dbModels.ShiftChangeRequest ? await countModel(dbModels.ShiftChangeRequest, {
    ...orFilters(['employeeId', 'userId'], ids),
    status: 'pending'
  }) : 0;
  const pendingAdjustments = dbModels.AdjustmentRequest ? await countModel(dbModels.AdjustmentRequest, {
    ...orFilters(['userId', 'employeeId'], ids),
    approvalStatus: 'pending'
  }) : 0;
  const pendingApprovals = dbModels.AppApprovalTask ? 0 : (
    dbModels.ApprovalTask ? await countModel(dbModels.ApprovalTask, {
      assignedToUserId: { $in: ids },
      status: 'PENDING'
    }) : 0
  );
  const activeShift = dbModels.ShiftAssignment ? await countModel(dbModels.ShiftAssignment, {
    ...orFilters(['employeeId', 'userId'], ids),
    status: 'active'
  }) : 0;

  if (pendingLeave) blockingReasons.push({ code: 'PENDING_LEAVE', collection: 'Leave', count: pendingLeave });
  if (pendingWfh) blockingReasons.push({ code: 'PENDING_WFH', collection: 'WFHRequest', count: pendingWfh });
  if (pendingShift) blockingReasons.push({ code: 'PENDING_SHIFT_CHANGE', collection: 'ShiftChangeRequest', count: pendingShift });
  if (pendingAdjustments) blockingReasons.push({ code: 'PENDING_APPROVAL', collection: 'AdjustmentRequest', count: pendingAdjustments });
  if (pendingApprovals) blockingReasons.push({ code: 'PENDING_APPROVAL', collection: 'ApprovalTask', count: pendingApprovals });
  if (activeShift) blockingReasons.push({ code: 'ACTIVE_SHIFT_ASSIGNMENT', collection: 'ShiftAssignment', count: activeShift });

  const financialCount = ['monthlySalary', 'payroll', 'payslips', 'salary', 'salaryStructures', 'employeeDeductions']
    .reduce((sum, key) => sum + (dependencies[key]?.count || 0), 0);
  if (financialCount) {
    blockingReasons.push({
      code: 'FINANCIAL_RETENTION',
      collection: 'PayrollAndSalary',
      count: financialCount,
      message: 'Financial/statutory records require retention and block permanent profile deletion.'
    });
  }

  const retainedRecordCounts = {};
  for (const [key, modelName] of retained) {
    retainedRecordCounts[modelName] = dependencies[key]?.count || 0;
  }

  return {
    employee: {
      id: String(employee._id),
      name: employee.fullName || employee.name || [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim(),
      employeeCode: employee.employeeCode || employee.employeeID || null
    },
    dependencies,
    canDelete: blockingReasons.length === 0,
    blockingReasons,
    retainedRecordCounts
  };
}

async function markRetentionReferences(dbModels, ids, session) {
  const historyCollections = [
    ['Attendance', ['userId', 'employeeId']],
    ['Leave', ['employeeId', 'userId']],
    ['WFHRequest', ['employeeId', 'userId']],
    ['ShiftChangeRequest', ['employeeId', 'userId']],
    ['ShiftAssignment', ['employeeId', 'userId']]
  ];
  for (const [modelName, fields] of historyCollections) {
    const Model = dbModels[modelName];
    if (!Model) continue;
    await Model.updateMany(orFilters(fields, ids), {
      $unset: Object.fromEntries(fields.map((field) => [field, 1]))
    }, session ? { session } : {});
  }
}

async function executeDeletion(employee, user, req, operationId) {
  const dbModels = models();
  const ids = getTargetIds(employee, user);
  const impact = await buildImpact(employee);
  if (!impact.canDelete) {
    const error = Object.assign(new Error('Employee deletion blocked by dependencies'), {
      statusCode: 409,
      errorCode: 'DELETION_BLOCKED',
      errors: impact.blockingReasons
    });
    throw error;
  }

  const deletedRecordCounts = {};
  const affectedCollections = [];
  const retainedRecordCounts = impact.retainedRecordCounts;
  const auditData = {
    operationId,
    deletedEmployeeId: employee._id,
    employeeReference: {
      employeeCode: employee.employeeCode || employee.employeeID || null,
      companyId: employee.companyId || null
    },
    deletedBy: req.user._id,
    deletedByRole: String(req.user.role || 'unknown'),
    deletionReason: String(req.body.reason || 'Legacy super-admin hard-delete confirmation').trim(),
    deletionStatus: 'started',
    affectedCollections,
    deletedRecordCounts,
    retainedRecordCounts
  };

  const supportTransactions = mongoose.connection.readyState === 1 &&
    mongoose.connection.client?.topology?.description?.type !== 'Single';

  if (supportTransactions) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await EmployeeDeletionAudit.create([auditData], { session });
        await markRetentionReferences(dbModels, ids, session);

        const personalDeletes = [
          ['EmployeeDocument', ['employeeID', 'employeeId']],
          ['EmployeeHistory', ['employeeID', 'employeeId']],
          ['Notification', ['userId']],
          ['Session', ['userId']],
          ['Screenshot', ['userId']],
          ['InactivityEvent', ['userId']],
          ['LeaveBalance', ['employeeId', 'userId']],
          ['EmployeePerformance', ['employeeID', 'employeeId', 'userId']],
          ['AppraisalRecord', ['employeeId']],
          ['AppraisalSelfAssessment', ['employeeId']],
          ['AppraisalSalaryRevision', ['employeeId']],
          ['TeamMember', ['userId', 'employeeId']],
          ['TeamLeadActivity', ['employeeId', 'teamLeadId']],
          ['DailyReport', ['employeeId', 'userId']],
          ['DailyUpdate', ['userId']],
          ['AdjustmentRequest', ['userId', 'employeeId']],
          ['Expense', ['employeeId']]
        ];
        for (const [modelName, fields] of personalDeletes) {
          const Model = dbModels[modelName];
          if (!Model) continue;
          const result = await Model.deleteMany(orFilters(fields, ids), { session });
          const count = result.deletedCount || 0;
          if (count) deletedRecordCounts[modelName] = count;
          if (count) affectedCollections.push(modelName);
        }

        if (dbModels.FinanceUser && user) {
          const result = await dbModels.FinanceUser.deleteMany({ userId: user._id }, { session });
          if (result.deletedCount) {
            deletedRecordCounts.FinanceUser = result.deletedCount;
            affectedCollections.push('FinanceUser');
          }
        }

        await Employee.deleteOne({ _id: employee._id }, { session });
        if (user) await User.deleteOne({ _id: user._id }, { session });

        await EmployeeDeletionAudit.updateOne(
          { operationId },
          {
            $set: {
              deletionStatus: 'completed',
              deletedAt: new Date(),
              affectedCollections,
              deletedRecordCounts
            }
          },
          { session }
        );
      });
      session.endSession();
    } catch (error) {
      session.endSession();
      const failure = Object.assign(new Error('Employee deletion failed'), {
        statusCode: 500,
        errorCode: 'TRANSACTION_FAILED',
        cause: error
      });
      throw failure;
    }
  } else {
    // Standalone/single-node fallback: disable access, persist operation state, then use an idempotent saga.
    let operation = await EmployeeDeletionAudit.findOneAndUpdate(
      { operationId },
      { $set: { ...auditData, deletionStatus: 'started' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    try {
      if (user) await User.updateOne({ _id: user._id }, { $set: { isDeactivated: true, isActive: false, status: 'Inactive' } });
      await Employee.updateOne({ _id: employee._id }, { $set: { isDeactivated: true, status: 'INACTIVE', employeeStatus: 'Inactive' } });
      await markRetentionReferences(dbModels, ids, null);

      const personalDeletes = [
        ['EmployeeDocument', ['employeeID', 'employeeId']],
        ['EmployeeHistory', ['employeeID', 'employeeId']],
        ['Notification', ['userId']],
        ['Session', ['userId']],
        ['Screenshot', ['userId']],
        ['InactivityEvent', ['userId']],
        ['LeaveBalance', ['employeeId', 'userId']],
        ['EmployeePerformance', ['employeeID', 'employeeId', 'userId']],
        ['AppraisalRecord', ['employeeId']],
        ['AppraisalSelfAssessment', ['employeeId']],
        ['AppraisalSalaryRevision', ['employeeId']],
        ['TeamMember', ['userId', 'employeeId']],
        ['TeamLeadActivity', ['employeeId', 'teamLeadId']],
        ['DailyReport', ['employeeId', 'userId']],
        ['DailyUpdate', ['userId']],
        ['AdjustmentRequest', ['userId', 'employeeId']],
        ['Expense', ['employeeId']]
      ];
      for (const [modelName, fields] of personalDeletes) {
        const Model = dbModels[modelName];
        if (!Model) continue;
        const result = await Model.deleteMany(orFilters(fields, ids));
        if (result.deletedCount) {
          deletedRecordCounts[modelName] = result.deletedCount;
          affectedCollections.push(modelName);
        }
      }
      if (dbModels.FinanceUser && user) {
        const result = await dbModels.FinanceUser.deleteMany({ userId: user._id });
        if (result.deletedCount) {
          deletedRecordCounts.FinanceUser = result.deletedCount;
          affectedCollections.push('FinanceUser');
        }
      }
      await Employee.deleteOne({ _id: employee._id });
      if (user) await User.deleteOne({ _id: user._id });

      operation = await EmployeeDeletionAudit.findOneAndUpdate(
        { operationId },
        {
          $set: {
            deletionStatus: 'completed',
            deletedAt: new Date(),
            affectedCollections,
            deletedRecordCounts
          }
        },
        { new: true }
      );
    } catch (error) {
      await EmployeeDeletionAudit.updateOne(
        { operationId },
        { $set: { deletionStatus: 'failed', errorCode: 'PARTIAL_FAILURE', affectedCollections, deletedRecordCounts } }
      );
      throw Object.assign(new Error('Employee deletion failed'), {
        statusCode: 500,
        errorCode: 'PARTIAL_FAILURE',
        errors: [{ code: 'PARTIAL_FAILURE', message: 'Deletion could not complete; retry with the same operationId.' }]
      });
    }
  }

  return { operationId, employeeId: String(employee._id), deletedRecordCounts };
}

exports.getDeletionImpact = async (req) => {
  const permission = await canPermanentlyDelete(req);
  if (!permission.ok) {
    const error = Object.assign(new Error(permission.message), { statusCode: permission.status });
    throw error;
  }
  const result = await findEmployee(req.params.id);
  if (result.error) throw Object.assign(new Error(result.message), { statusCode: result.status, errorCode: result.error });
  return buildImpact(result.employee);
};

exports.deleteEmployeePermanently = async (req) => {
  const permission = await canPermanentlyDelete(req);
  if (!permission.ok) throw Object.assign(new Error(permission.message), { statusCode: permission.status });

  const legacyConfirmation =
    req.body?.confirmHardDelete === true ||
    req.headers['x-confirm-hard-delete'] === 'true';
  const legacySuperAdmin = legacyConfirmation &&
    ['superadmin', 'super admin'].includes(normalizeRole(req.user.role));

  if (legacyConfirmation && !legacySuperAdmin) {
    throw Object.assign(new Error('Forbidden: permanent employee deletion is not authorized'), {
      statusCode: 403,
      errorCode: 'PERMISSION_DENIED'
    });
  }

  const result = await findEmployee(req.params.id);
  if (result.error) throw Object.assign(new Error(result.message), { statusCode: result.status, errorCode: result.error });

  if (!legacySuperAdmin && req.body?.confirmationPhrase !== CONFIRMATION_PHRASE) {
    if (!req.body?.confirmationPhrase) {
      throw Object.assign(new Error('Hard deletion requires explicit confirmation'), {
        statusCode: 400,
        errorCode: 'INVALID_CONFIRMATION'
      });
    }
    throw Object.assign(new Error('Incorrect confirmation phrase'), { statusCode: 400, errorCode: 'INVALID_CONFIRMATION' });
  }
  if (!legacySuperAdmin && !req.body?.confirmedEmployeeId) {
    throw Object.assign(new Error('Confirmed employee ID is required'), { statusCode: 400, errorCode: 'CONFIRMATION_ID_REQUIRED' });
  }
  if (!legacySuperAdmin && String(req.body.confirmedEmployeeId) !== String(result.employee._id)) {
    throw Object.assign(new Error('Confirmed employee ID does not match requested employee'), { statusCode: 400, errorCode: 'CONFIRMATION_ID_MISMATCH' });
  }
  if (!legacySuperAdmin && !String(req.body?.reason || '').trim()) {
    throw Object.assign(new Error('Deletion reason is required'), { statusCode: 400, errorCode: 'DELETION_REASON_REQUIRED' });
  }

  const operationId =
    String(req.body.operationId || req.headers['x-operation-id'] || '').trim() ||
    new mongoose.Types.ObjectId().toString();

  const existingOperation = await EmployeeDeletionAudit.findOne({ operationId });
  if (
    existingOperation?.deletionStatus === 'completed' &&
    (
      legacySuperAdmin ||
      String(existingOperation.deletedEmployeeId) === String(req.body.confirmedEmployeeId)
    )
  ) {
    return { operationId, employeeId: String(existingOperation.deletedEmployeeId), deleted: true, duplicate: true };
  }

  const existing = await EmployeeDeletionAudit.findOne({
    operationId,
    deletedEmployeeId: result.employee._id
  });
  if (existing?.deletionStatus === 'completed') {
    return { operationId, employeeId: String(result.employee._id), deleted: true, duplicate: true };
  }

  let user = null;
  if (result.employee.userID || result.employee.userId) {
    user = await User.findById(result.employee.userID || result.employee.userId);
  }
  if (!user && result.employee.email) {
    user = await User.findOne({ email: result.employee.email.toLowerCase() });
  }

  return executeDeletion(result.employee, user, req, operationId);
};
