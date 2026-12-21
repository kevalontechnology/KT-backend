const mongoose = require('mongoose');
const Employee = require('../models/Employee');
const User = require('../models/User');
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
  ShiftWfhException: safeRequire('ShiftWfhException', '../models/ShiftWfhException'),
  ShiftRotation: safeRequire('ShiftRotation', '../models/ShiftRotation'),
  AdjustmentRequest: safeRequire('AdjustmentRequest', '../models/AdjustmentRequest'),
  ApprovalTask: safeRequire('ApprovalTask', '../models/ApprovalTask'),
  MonthlySalary: safeRequire('MonthlySalary', '../models/MonthlySalary'),
  Payslip: safeRequire('Payslip', '../models/Payslip'),
  Salary: safeRequire('Salary', '../models/Salary'),
  SalaryStructure: safeRequire('SalaryStructure', '../models/SalaryStructure'),
  EmployeeDeduction: safeRequire('EmployeeDeduction', '../models/EmployeeDeduction'),
  EmployeePerformance: safeRequire('EmployeePerformance', '../models/EmployeePerformance'),
  AppraisalRecord: safeRequire('AppraisalRecord', '../models/AppraisalRecord'),
  AppraisalSelfAssessment: safeRequire('AppraisalSelfAssessment', '../models/AppraisalSelfAssessment'),
  AppraisalSalaryRevision: safeRequire('AppraisalSalaryRevision', '../models/AppraisalSalaryRevision'),
  TeamMember: safeRequire('TeamMember', '../models/TeamMember'),
  Team: safeRequire('Team', '../models/Team'),
  Project: safeRequire('Project', '../models/projectModel'),
  Task: safeRequire('Task', '../models/taskModel'),
  AppraisalCycle: safeRequire('AppraisalCycle', '../models/AppraisalCycle'),
  TeamLeadActivity: safeRequire('TeamLeadActivity', '../models/TeamLeadActivity'),
  DailyReport: safeRequire('DailyReport', '../models/DailyReport'),
  DailyUpdate: safeRequire('dailyUpdate', '../models/dailyUpdateModel'),
  Expense: safeRequire('Expense', '../models/Expense'),
  FinanceUser: safeRequire('FinanceUser', '../models/FinanceUser')
});

const normalizeRole = (role) => {
  const normalized = String(role || '').trim().toLowerCase().replace(/[_\s-]+/g, '');
  if (normalized === 'superadmin' || normalized === 'superadministrator') return 'superadmin';
  if (normalized === 'admin' || normalized === 'administrator' || normalized.includes('admin')) return 'admin';
  if (normalized === 'hr' || normalized.startsWith('hr') || normalized.includes('humanresource')) return 'hr';
  return normalized;
};

const getTargetIds = (employee, users) => {
  const ids = [employee._id];
  if (employee.userID) ids.push(employee.userID);
  if (employee.userId) ids.push(employee.userId);
  for (const user of Array.isArray(users) ? users : users ? [users] : []) {
    if (user?._id) ids.push(user._id);
  }
  return [...new Set(ids.map((value) => String(value)))].map((value) =>
    mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value
  );
};

const getEmployeeIdParam = (req) => req.params?.employeeId || req.params?.id;

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getExactNameMatchQuery = (name) => {
  const parts = name.trim().split(/\s+/);
  const partPattern = (part) => new RegExp(`^\\s*${escapeRegex(part)}\\s*$`, 'i');
  const emptyNamePart = { $in: [/^\s*$/, null] };
  const firstName = parts[0];
  const lastName = parts.length > 1 ? parts[parts.length - 1] : '';
  const middleName = parts.length > 2 ? parts.slice(1, -1).join(' ') : '';
  const exactNamePattern = new RegExp(
    `^\\s*${parts.map(escapeRegex).join('\\s+')}\\s*$`,
    'i'
  );

  return {
    $or: [
      { name: exactNamePattern },
      {
        firstName: partPattern(firstName),
        middleName: middleName ? partPattern(middleName) : emptyNamePart,
        lastName: lastName ? partPattern(lastName) : emptyNamePart
      }
    ]
  };
};

const findLinkedUsers = async (employee) => {
  const identities = [...new Set(
    [employee.userID, employee.userId].filter(Boolean).map(String)
  )];
  if (identities.length > 1) {
    throw Object.assign(new Error('Employee has conflicting user references; resolve them before deletion'), {
      statusCode: 409,
      errorCode: 'AMBIGUOUS_EMPLOYEE_USER_LINK'
    });
  }
  if (!identities.length) return [];

  const linkedUsers = await User.find({ _id: { $in: identities } });
  if (!linkedUsers.length) return [];

  const otherEmployeeCount = await Employee.countDocuments({
    _id: { $ne: employee._id },
    $or: [
      { userID: linkedUsers[0]._id },
      { userId: linkedUsers[0]._id }
    ]
  });
  if (otherEmployeeCount) {
    throw Object.assign(new Error('User is linked to multiple employee records; resolve the relationship before deletion'), {
      statusCode: 409,
      errorCode: 'AMBIGUOUS_EMPLOYEE_USER_LINK'
    });
  }
  return linkedUsers;
};

const orFilters = (fields, ids) => ({
  $or: fields.flatMap((field) => [
    { [field]: { $in: ids } },
  ])
});

const countModel = async (Model, filter = {}) => Model ? Model.countDocuments(filter) : 0;

const getTeamReferenceImpact = async (employee, users, session) => {
  const Team = models().Team;
  if (!Team) return { memberTeams: 0, leaderTeams: 0, ledEmployees: 0 };

  const options = session ? { session } : {};
  const userIds = [
    employee.userID,
    employee.userId,
    ...(Array.isArray(users) ? users.map((user) => user?._id) : [])
  ].filter(Boolean);
  const teamLeadIds = [
    employee.employeeID,
    employee.employeeCode,
    ...(Array.isArray(users) ? users.map((user) => user?.uniqueID) : [])
  ].filter(Boolean);
  const leaderReferences = [
    { teamLeadEmployee: employee._id },
    ...(userIds.length ? [{ teamLeadUser: { $in: userIds } }] : []),
    ...(teamLeadIds.length ? [{ teamLeadId: { $in: teamLeadIds } }] : [])
  ];

  const [memberTeams, leaderTeams, ledEmployees] = await Promise.all([
    Team.countDocuments({ employees: employee._id }, options),
    Team.countDocuments({ $or: leaderReferences }, options),
    Employee.countDocuments({
      _id: { $ne: employee._id },
      $or: [
        { teamLeadEmployee: employee._id },
        ...(userIds.length ? [{ teamLeadUser: { $in: userIds } }] : []),
        ...(teamLeadIds.length ? [{ teamLeadId: { $in: teamLeadIds } }] : [])
      ]
    }, options)
  ]);
  return { memberTeams, leaderTeams, ledEmployees };
};

async function canPermanentlyDelete(req) {
  if (!req.user) return { ok: false, status: 401, message: 'Unauthorized' };

  const accountRoles = [req.user.role, ...(Array.isArray(req.user.roles) ? req.user.roles : [])]
    .map(normalizeRole);
  if (accountRoles.includes('superadmin')) return { ok: true, role: 'super admin' };
  if (accountRoles.includes('admin')) return { ok: true, role: 'admin' };

  const employeeId = getEmployeeIdParam(req);
  const targetEmployee = mongoose.Types.ObjectId.isValid(employeeId)
    ? await Employee.findById(employeeId).select('companyId').lean()
    : null;
  const companyId = targetEmployee?.companyId;
  const companyAccess = Array.isArray(req.user.companyAccess) ? req.user.companyAccess : [];
  const matchingCompanyAccess = companyAccess.filter((access) =>
    access && access.isActive !== false && companyId &&
    String(access.companyId) === String(companyId)
  );
  const companyRoles = matchingCompanyAccess.map((access) => normalizeRole(access.role));
  if (companyRoles.includes('admin') || companyRoles.includes('superadmin')) {
    return { ok: true, role: 'admin' };
  }

  const isHr = accountRoles.includes('hr') || companyRoles.includes('hr');
  if (!isHr) {
    return { ok: false, status: 403, message: 'Team Lead and Employee accounts cannot permanently delete employees' };
  }

  if (
    req.user.permanentEmployeeDeletePermission === true ||
    req.user.employeePermanentDeletePermission === true
  ) {
    return { ok: true, role: 'hr' };
  }

  const hasTargetCompanyAccess = Boolean(companyId) && (
    String(req.user.companyId || '') === String(companyId) ||
    matchingCompanyAccess.length > 0
  );

  if (companyId) {
    for (const access of matchingCompanyAccess) {
      const deletionPermission = access.permissions?.EmployeeDeletion;
      const deletionLevel = deletionPermission?.level || deletionPermission;
      if (
        String(access.companyId) === String(companyId) &&
        access.isActive !== false &&
        normalizeRole(access.role) === 'hr' &&
        (
          access.permanentEmployeeDeletePermission === true ||
          access.permissions?.permanentEmployeeDelete === true ||
          ['full', 'manage'].includes(String(deletionLevel || '').toLowerCase())
        )
      ) {
        return { ok: true, role: 'hr' };
      }
    }
  }

  if (hasTargetCompanyAccess) {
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
  if (!mongoose.Types.ObjectId.isValid(employeeId) || !/^[0-9a-fA-F]{24}$/.test(String(employeeId))) {
    return { error: 'INVALID_EMPLOYEE_ID', status: 400, message: 'Invalid employee ID' };
  }
  const employee = await Employee.findById(employeeId);
  if (!employee) return { error: 'EMPLOYEE_NOT_FOUND', status: 404, message: 'Employee not found' };
  if (employee.user && !employee.userID && !employee.userId) {
    employee.userID = employee.user;
    employee.userId = employee.user;
  }
  return { employee };
};

async function buildImpact(employee, linkedUsers = null, session = null) {
  const dbModels = models();
  const users = linkedUsers || await findLinkedUsers(employee);

  const ids = getTargetIds(employee, users);
  const dependencies = {};
  const blockingReasons = [];
  const teamReferences = await getTeamReferenceImpact(employee, users, session);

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
    ['projectTeamMemberships', 'TeamMember', ['userId', 'employeeId']],
    ['teamLeadActivity', 'TeamLeadActivity', ['employeeId', 'teamLeadId']],
    ['dailyReports', 'DailyReport', ['employeeId', 'userId']],
    ['dailyUpdates', 'DailyUpdate', ['userId']],
    ['adjustmentRequests', 'AdjustmentRequest', ['userId', 'employeeId']]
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
    ['payslips', 'Payslip', ['employeeId', 'userId']],
    ['salary', 'Salary', ['employeeId', 'userId']],
    ['salaryStructures', 'SalaryStructure', ['employeeId', 'userId']],
    ['employeeDeductions', 'EmployeeDeduction', ['employeeId', 'userId']],
    ['expenses', 'Expense', ['employeeId']]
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
  const pendingApprovals = dbModels.ApprovalTask ? await countModel(dbModels.ApprovalTask, {
    assignedToUserId: { $in: ids },
    status: 'PENDING'
  }) : 0;
  const activeShift = dbModels.ShiftAssignment ? await countModel(dbModels.ShiftAssignment, {
    ...orFilters(['employeeId', 'userId'], ids),
    status: 'active'
  }) : 0;
  const openShiftExceptions = dbModels.ShiftWfhException ? await countModel(dbModels.ShiftWfhException, {
    employeeId: { $in: ids },
    status: 'open'
  }) : 0;
  const activeRotation = dbModels.ShiftRotation ? await countModel(dbModels.ShiftRotation, {
    employeeIds: { $in: ids },
    status: 'active'
  }) : 0;
  const activeTasks = dbModels.Task ? await countModel(dbModels.Task, {
    $and: [
      {
        $or: [
          { assignedEmployee: { $in: ids } },
          { assignedIntern: { $in: ids } },
          { assignedTeamLeadUser: { $in: ids } },
          { assignedTeamLeadEmployee: { $in: ids } }
        ]
      },
      { status: { $nin: ['completed', 'Completed', 'cancelled', 'Cancelled'] } }
    ]
  }) : 0;
  const activeProjects = dbModels.Project ? await countModel(dbModels.Project, {
    $and: [
      {
        $or: [
          { employees: { $in: ids } },
          { interns: { $in: ids } },
          { teamLeadEmployee: { $in: ids } },
          { teamLeadUser: { $in: ids } }
        ]
      },
      { status: { $nin: ['completed', 'Completed', 'cancelled', 'Cancelled'] } }
    ]
  }) : 0;
  dependencies.teamMemberships = {
    count: teamReferences.memberTeams,
    action: teamReferences.memberTeams ? 'remove_target_membership' : 'no_records',
    classification: 'A'
  };
  const activeAppraisals = dbModels.AppraisalCycle ? await countModel(dbModels.AppraisalCycle, {
    status: { $in: ['Active', 'Under Review'] },
    $or: [
      { eligibleEmployees: { $in: [employee._id] } },
      { excludedEmployees: { $in: [employee._id] } },
      { 'reviewerAssignments.employeeId': employee._id },
      { 'reviewerAssignments.teamLeadId': { $in: ids } },
      { 'reviewerAssignments.supportingReviewerIds': { $in: ids } }
    ]
  }) : 0;

  if (pendingLeave) blockingReasons.push({ code: 'PENDING_LEAVE', collection: 'Leave', count: pendingLeave });
  if (pendingWfh) blockingReasons.push({ code: 'PENDING_WFH', collection: 'WFHRequest', count: pendingWfh });
  if (pendingShift) blockingReasons.push({ code: 'PENDING_SHIFT_CHANGE', collection: 'ShiftChangeRequest', count: pendingShift });
  if (pendingAdjustments) blockingReasons.push({ code: 'PENDING_APPROVAL', collection: 'AdjustmentRequest', count: pendingAdjustments });
  if (pendingApprovals) blockingReasons.push({ code: 'PENDING_APPROVAL', collection: 'ApprovalTask', count: pendingApprovals });
  if (activeShift) blockingReasons.push({ code: 'ACTIVE_SHIFT_ASSIGNMENT', collection: 'ShiftAssignment', count: activeShift });
  if (openShiftExceptions) blockingReasons.push({
    code: 'OPEN_SHIFT_WFH_EXCEPTION',
    collection: 'ShiftWfhException',
    count: openShiftExceptions,
    message: 'Resolve open shift/WFH exceptions before deleting this employee.'
  });
  if (activeRotation) blockingReasons.push({
    code: 'ACTIVE_SHIFT_ROTATION',
    collection: 'ShiftRotation',
    count: activeRotation,
    message: 'Remove the employee from active shift rotations before deleting.'
  });
  if (activeTasks) blockingReasons.push({
    code: 'ACTIVE_TASK_ASSIGNMENT',
    collection: 'Task',
    count: activeTasks,
    message: "Reassign or complete the employee's active tasks before deleting."
  });
  if (activeProjects) blockingReasons.push({
    code: 'ACTIVE_PROJECT_ASSIGNMENT',
    collection: 'Project',
    count: activeProjects,
    message: "Reassign the employee's active project/team responsibilities before deleting."
  });
  if (teamReferences.leaderTeams) blockingReasons.push({
    code: 'TEAM_LEADER_REASSIGNMENT_REQUIRED',
    collection: 'Team',
    count: teamReferences.leaderTeams,
    message: 'Reassign this employee as team lead on each affected team before deletion.'
  });
  if (teamReferences.ledEmployees) blockingReasons.push({
    code: 'DIRECT_REPORT_LEADER_REASSIGNMENT_REQUIRED',
    collection: 'Employee',
    count: teamReferences.ledEmployees,
    message: 'Assign another team lead to each direct report before deleting this employee.'
  });
  if (activeAppraisals) blockingReasons.push({
    code: 'ACTIVE_APPRAISAL',
    collection: 'AppraisalCycle',
    count: activeAppraisals,
    message: "Resolve the employee's active appraisal-cycle assignment before deleting."
  });

  const financialCount = ['monthlySalary', 'payslips', 'salary', 'salaryStructures', 'employeeDeductions', 'expenses']
    .reduce((sum, key) => sum + (dependencies[key]?.count || 0), 0);
  if (financialCount) {
    blockingReasons.push({
      code: 'FINANCIAL_RETENTION',
      collection: 'FinancialRecords',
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
    cleanupActions: [
      ...(teamReferences.memberTeams ? [{
        code: 'REMOVE_EMPLOYEE_FROM_TEAMS',
        collection: 'Team',
        count: teamReferences.memberTeams,
        message: 'Only this employee will be removed from team membership lists; other members remain unchanged.'
      }] : []),
      ...(dependencies.projectTeamMemberships?.count ? [{
        code: 'REMOVE_EMPLOYEE_PROJECT_TEAM_MEMBERSHIPS',
        collection: 'TeamMember',
        count: dependencies.projectTeamMemberships.count,
        message: "Only this employee's linked-user memberships will be removed from projects."
      }] : [])
    ],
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
    ['ShiftAssignment', ['employeeId', 'userId']],
    ['ShiftWfhException', ['employeeId']]
  ];
  for (const [modelName, fields] of historyCollections) {
    const Model = dbModels[modelName];
    if (!Model) continue;
    await Model.updateMany(orFilters(fields, ids), {
      $unset: Object.fromEntries(fields.map((field) => [field, 1]))
    }, session ? { session } : {});
  }

}

async function removeOperationalReferences(dbModels, employee, users, ids, session) {
  const options = session ? { session } : {};
  const employeeIds = [employee._id];
  const userIds = [
    ...(Array.isArray(users) ? users.map((user) => user._id) : users?._id ? [users._id] : []),
    employee.userID,
    employee.userId
  ].filter(Boolean);
  if (dbModels.Team) {
    await dbModels.Team.updateMany(
      { employees: employee._id },
      { $pull: { employees: employee._id } },
      options
    );
  }

  if (dbModels.Project) {
    await dbModels.Project.updateMany(
      { employees: { $in: employeeIds } },
      { $pull: { employees: { $in: employeeIds } } },
      options
    );
    if (userIds.length) {
      await dbModels.Project.updateMany(
        { interns: { $in: userIds } },
        { $pull: { interns: { $in: userIds } } },
        options
      );
      await dbModels.Project.updateMany(
        { teamLeadUser: { $in: userIds } },
        { $set: { teamLeadUser: null } },
        options
      );
    }
    await dbModels.Project.updateMany(
      { teamLeadEmployee: { $in: employeeIds } },
      { $set: { teamLeadEmployee: null } },
      options
    );
  }

  if (dbModels.Task) {
    for (const field of [
      'assignedEmployee',
      'assignedIntern',
      'assignedTeamLeadUser',
      'assignedTeamLeadEmployee',
      'assignedBy'
    ]) {
      await dbModels.Task.updateMany(
        { [field]: { $in: ids } },
        { $set: { [field]: null } },
        options
      );
    }
    await dbModels.Task.updateMany(
      { 'taskHistory.updatedBy': { $in: userIds } },
      { $set: { 'taskHistory.$[history].updatedBy': null } },
      { ...options, arrayFilters: [{ 'history.updatedBy': { $in: userIds } }] }
    );
    await dbModels.Task.updateMany(
      {
        $or: [
          { 'comments.userId': { $in: userIds } },
          { 'comments.commentedBy': { $in: userIds } }
        ]
      },
      {
        $set: {
          'comments.$[comment].userId': null,
          'comments.$[comment].commentedBy': null
        }
      },
      {
        ...options,
        arrayFilters: [{
          $or: [
            { 'comment.userId': { $in: userIds } },
            { 'comment.commentedBy': { $in: userIds } }
          ]
        }]
      }
    );
  }

  if (dbModels.ShiftRotation) {
    await dbModels.ShiftRotation.updateMany(
      { employeeIds: { $in: userIds } },
      { $pull: { employeeIds: { $in: userIds } } },
      options
    );
  }

  if (dbModels.AppraisalCycle) {
    await dbModels.AppraisalCycle.updateMany(
      {
        $or: [
          { eligibleEmployees: { $in: employeeIds } },
          { excludedEmployees: { $in: employeeIds } },
          { 'reviewerAssignments.employeeId': { $in: employeeIds } },
          { 'reviewerAssignments.teamLeadId': { $in: userIds } },
          { 'reviewerAssignments.supportingReviewerIds': { $in: userIds } }
        ]
      },
      {
        $pull: {
          eligibleEmployees: { $in: employeeIds },
          excludedEmployees: { $in: employeeIds },
          reviewerAssignments: { employeeId: { $in: employeeIds } }
        }
      },
      options
    );
    if (userIds.length) {
      await dbModels.AppraisalCycle.updateMany(
        { 'reviewerAssignments.teamLeadId': { $in: userIds } },
        { $set: { 'reviewerAssignments.$[assignment].teamLeadId': null } },
        { ...options, arrayFilters: [{ 'assignment.teamLeadId': { $in: userIds } }] }
      );
      await dbModels.AppraisalCycle.updateMany(
        { 'reviewerAssignments.supportingReviewerIds': { $in: userIds } },
        { $pull: { 'reviewerAssignments.$[assignment].supportingReviewerIds': { $in: userIds } } },
        {
          ...options,
          arrayFilters: [{ 'assignment.supportingReviewerIds': { $in: userIds } }]
        }
      );
    }
  }
}

async function executeDeletion(employee, users, req, operationId) {
  const dbModels = models();
  const ids = getTargetIds(employee, users);
  const impact = await buildImpact(employee);
  if (!impact.canDelete) {
    const error = Object.assign(new Error('Employee deletion blocked by dependencies'), {
      statusCode: 409,
      errorCode: 'DELETION_BLOCKED',
      blockingReasons: impact.blockingReasons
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
    deletionReason: req.body.reason.trim(),
    deletionStatus: 'started',
    affectedCollections,
    deletedRecordCounts,
    retainedRecordCounts
  };

  const topologyType = mongoose.connection.client?.topology?.description?.type;
  if (mongoose.connection.readyState !== 1 || topologyType === 'Single') {
    throw Object.assign(new Error('Permanent deletion requires MongoDB transaction support'), {
      statusCode: 503,
      errorCode: 'TRANSACTIONS_REQUIRED'
    });
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const currentTeamImpact = await getTeamReferenceImpact(employee, users, session);
      if (currentTeamImpact.leaderTeams || currentTeamImpact.ledEmployees) {
        const blockingReasons = [];
        if (currentTeamImpact.leaderTeams) {
          blockingReasons.push({
            code: 'TEAM_LEADER_REASSIGNMENT_REQUIRED',
            collection: 'Team',
            count: currentTeamImpact.leaderTeams,
            message: 'Reassign this employee as team lead on each affected team before deletion.'
          });
        }
        if (currentTeamImpact.ledEmployees) {
          blockingReasons.push({
            code: 'DIRECT_REPORT_LEADER_REASSIGNMENT_REQUIRED',
            collection: 'Employee',
            count: currentTeamImpact.ledEmployees,
            message: 'Assign another team lead to each direct report before deleting this employee.'
          });
        }
        throw Object.assign(new Error('Reassign this employee as team lead before deletion'), {
          statusCode: 409,
          errorCode: 'TEAM_LEADER_REASSIGNMENT_REQUIRED',
          blockingReasons
        });
      }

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
        ['AdjustmentRequest', ['userId', 'employeeId']]
      ];
      for (const [modelName, fields] of personalDeletes) {
        const Model = dbModels[modelName];
        if (!Model) continue;
        const result = await Model.deleteMany(orFilters(fields, ids), { session });
        const count = result.deletedCount || 0;
        if (count) deletedRecordCounts[modelName] = count;
        if (count) affectedCollections.push(modelName);
      }

      if (dbModels.FinanceUser && users.length) {
        const result = await dbModels.FinanceUser.deleteMany(
          { userId: { $in: users.map((user) => user._id) } },
          { session }
        );
        if (result.deletedCount) {
          deletedRecordCounts.FinanceUser = result.deletedCount;
          affectedCollections.push('FinanceUser');
        }
      }

      await removeOperationalReferences(dbModels, employee, users, ids, session);
      const employeeDeletion = await Employee.deleteOne({ _id: employee._id }, { session });
      if (employeeDeletion.deletedCount !== 1) {
        throw new Error('Employee record changed during deletion');
      }
      for (const user of users) {
        await User.deleteOne({ _id: user._id }, { session, skipCascade: true });
      }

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
  } catch (error) {
    if (error.code === 11000) {
      throw Object.assign(new Error('operationId has already been used'), {
        statusCode: 409,
        errorCode: 'DUPLICATE_OPERATION_ID'
      });
    }
    if (error.statusCode) throw error;
    throw Object.assign(new Error('Employee deletion failed; all changes were rolled back'), {
      statusCode: 500,
      errorCode: 'TRANSACTION_FAILED',
      cause: error
    });
  } finally {
    await session.endSession();
  }

  for (const user of users) {
    require('../middleware/authenticate').invalidateUserCache(user._id);
  }
  return { operationId, employeeId: String(employee._id), deletedRecordCounts };
}

exports.getDeletionImpact = async (req) => {
  const permission = await canPermanentlyDelete(req);
  if (!permission.ok) {
    const error = Object.assign(new Error(permission.message), { statusCode: permission.status });
    throw error;
  }
  const result = await findEmployee(getEmployeeIdParam(req));
  if (result.error) throw Object.assign(new Error(result.message), { statusCode: result.status, errorCode: result.error });
  const impact = await buildImpact(result.employee);
  return {
    success: true,
    data: {
      employeeId: String(result.employee._id),
      canDelete: impact.canDelete,
      blockingReasons: impact.blockingReasons,
      ...(impact.cleanupActions.length ? { cleanupActions: impact.cleanupActions } : {})
    }
  };
};

exports.resolveEmployeeForDeletion = async (req) => {
  if (!req.user) {
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
  }

  const rawName = req.query?.name;
  if (typeof rawName !== 'string' || !rawName.trim() || rawName.trim().length > 200) {
    throw Object.assign(new Error('A valid employee name is required'), {
      statusCode: 400,
      errorCode: 'INVALID_EMPLOYEE_NAME'
    });
  }

  const possibleRoles = [
    req.user.role,
    ...(Array.isArray(req.user.roles) ? req.user.roles : []),
    ...(Array.isArray(req.user.companyAccess) ? req.user.companyAccess.map((item) => item?.role) : [])
  ].map(normalizeRole);
  if (!possibleRoles.some((role) => ['admin', 'superadmin', 'hr'].includes(role))) {
    throw Object.assign(new Error('You are not authorized to resolve employees for permanent deletion'), {
      statusCode: 403
    });
  }

  const matches = await Employee.find(getExactNameMatchQuery(rawName.trim()))
    .select('_id name firstName middleName lastName companyId employeeID employeeCode')
    .limit(2)
    .lean();

  if (!matches.length) {
    throw Object.assign(new Error('No employee record found with that exact name'), {
      statusCode: 404,
      errorCode: 'EMPLOYEE_NOT_FOUND'
    });
  }
  if (matches.length > 1) {
    throw Object.assign(new Error('Multiple employee records have this name. Use an employee ID to identify the correct record.'), {
      statusCode: 409,
      errorCode: 'AMBIGUOUS_EMPLOYEE_NAME'
    });
  }

  const employee = matches[0];
  const permission = await canPermanentlyDelete({
    ...req,
    params: { ...req.params, employeeId: String(employee._id) }
  });
  if (!permission.ok) {
    throw Object.assign(new Error(permission.message), { statusCode: permission.status });
  }

  return {
    success: true,
    data: {
      employeeId: String(employee._id),
      employeeName: employee.name ||
        [employee.firstName, employee.middleName, employee.lastName].filter(Boolean).join(' ').trim(),
      employeeCode: employee.employeeCode || employee.employeeID || null
    }
  };
};

exports.deleteEmployeePermanently = async (req) => {
  if (!req.user) {
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
  }

  const employeeId = getEmployeeIdParam(req);
  if (!mongoose.Types.ObjectId.isValid(employeeId) || !/^[0-9a-fA-F]{24}$/.test(String(employeeId))) {
    throw Object.assign(new Error('Invalid employee ID'), {
      statusCode: 400,
      errorCode: 'INVALID_EMPLOYEE_ID'
    });
  }
  if (req.body?.confirmationPhrase !== CONFIRMATION_PHRASE) {
    throw Object.assign(new Error('Incorrect confirmation phrase'), { statusCode: 400, errorCode: 'INVALID_CONFIRMATION' });
  }
  if (!mongoose.Types.ObjectId.isValid(req.body?.confirmedEmployeeId) ||
      !/^[0-9a-fA-F]{24}$/.test(String(req.body?.confirmedEmployeeId))) {
    throw Object.assign(new Error('Confirmed employee ID is required'), { statusCode: 400, errorCode: 'CONFIRMATION_ID_REQUIRED' });
  }
  if (String(req.body.confirmedEmployeeId).toLowerCase() !== String(employeeId).toLowerCase()) {
    throw Object.assign(new Error('Confirmed employee ID does not match requested employee'), { statusCode: 400, errorCode: 'CONFIRMATION_ID_MISMATCH' });
  }
  if (typeof req.body?.reason !== 'string' || !req.body.reason.trim()) {
    throw Object.assign(new Error('Deletion reason is required'), { statusCode: 400, errorCode: 'DELETION_REASON_REQUIRED' });
  }
  if (typeof req.body?.operationId !== 'string' || !req.body.operationId.trim()) {
    throw Object.assign(new Error('A unique operationId is required'), { statusCode: 400, errorCode: 'OPERATION_ID_REQUIRED' });
  }
  const operationId = req.body.operationId.trim();
  const reason = req.body.reason.trim();
  const existingOperation = await EmployeeDeletionAudit.findOne({ operationId }).lean();
  if (existingOperation) {
    if (existingOperation.deletionStatus === 'completed') {
      const sameDeletion =
        String(existingOperation.deletedEmployeeId) === String(employeeId) &&
        String(existingOperation.deletedBy) === String(req.user._id);

      const employeeStillExists =
        sameDeletion && Boolean(await Employee.exists({ _id: employeeId }));

      if (sameDeletion && !employeeStillExists) {
        return {
          operationId,
          employeeId: String(existingOperation.deletedEmployeeId),
          deletedRecordCounts: existingOperation.deletedRecordCounts || {},
          replayed: true
        };
      }

      throw Object.assign(
        new Error('operationId has already been used for a different deletion request'),
        { statusCode: 409, errorCode: 'DUPLICATE_OPERATION_ID' }
      );
    }

    const sameRequest =
      String(existingOperation.deletedEmployeeId) === String(employeeId) &&
      String(existingOperation.deletedBy) === String(req.user._id) &&
      existingOperation.deletionReason === reason;

    if (!sameRequest) {
      throw Object.assign(
        new Error('operationId has already been used for a different deletion request'),
        { statusCode: 409, errorCode: 'DUPLICATE_OPERATION_ID' }
      );
    }

    throw Object.assign(
      new Error('A deletion using this operationId has already been recorded'),
      {
        statusCode: 409,
        errorCode: existingOperation.deletionStatus === 'started'
          ? 'DELETION_IN_PROGRESS'
          : 'DUPLICATE_OPERATION_ID'
      }
    );
  }

  const permission = await canPermanentlyDelete(req);
  if (!permission.ok) {
    throw Object.assign(new Error(permission.message), { statusCode: permission.status });
  }

  const result = await findEmployee(employeeId);
  if (result.error) throw Object.assign(new Error(result.message), { statusCode: result.status, errorCode: result.error });
  const users = await findLinkedUsers(result.employee);

  try {
    return await executeDeletion(result.employee, users, req, operationId);
  } catch (error) {
    if (error.errorCode !== 'DUPLICATE_OPERATION_ID') throw error;

    const committedOperation = await EmployeeDeletionAudit.findOne({ operationId }).lean();
    if (!committedOperation) throw error;

    const sameRequest =
      String(committedOperation.deletedEmployeeId) === String(employeeId) &&
      String(committedOperation.deletedBy) === String(req.user._id) &&
      committedOperation.deletionReason === reason;
    if (!sameRequest || committedOperation.deletionStatus !== 'completed') {
      throw error;
    }

    return {
      operationId,
      employeeId: String(committedOperation.deletedEmployeeId),
      deletedRecordCounts: committedOperation.deletedRecordCounts || {},
      replayed: true
    };
  }
};
