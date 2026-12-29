const mongoose = require('mongoose');
const AppraisalCycle = require('../models/AppraisalCycle');
const AppraisalRecord = require('../models/AppraisalRecord');
const AppraisalSelfAssessment = require('../models/AppraisalSelfAssessment');
const AppraisalPerformanceReview = require('../models/AppraisalPerformanceReview');
const AppraisalApproval = require('../models/AppraisalApproval');
const AppraisalSalaryRevision = require('../models/AppraisalSalaryRevision');
const AppraisalGoal = require('../models/AppraisalGoal');
const AuditLog = require('../models/AuditLog');
const Employee = require('../models/Employee');
const Team = require('../models/Team');
const User = require('../models/User');
const { excludeArchivedEmployeeUsers } = require('../services/employeeArchive.service');
const {
  getTeamLeadForEmployee,
  getTeamLeadFromTeamForEmployee,
} = require('../utils/teamLeadLookup');
const { emitNotificationOnce, emitScopedEventOnce } = require('../utils/notificationSocket');
const {
  DEFAULT_CRITERIA,
  error,
  normalizeRole,
  getRequestRole,
  getActorId,
  resolveEmployeeForUser,
  audit,
  calculateWeightedScore,
  validateCycle,
  canManageCycles,
  getCompanyScope,
  getRecordAccess,
  notify,
  paginate,
  publicRecordView,
} = require('../services/appraisal.service');

const reviewerAssignmentError = (employee, message, code, statusCode = 422) => {
  const validationError = error(message, statusCode, code);
  validationError.details = {
    employeeId: String(employee._id),
    employeeCode: employee.employeeID || employee.employeeCode || null,
  };
  return validationError;
};

const addUniqueReviewerEmployee = (map, ambiguousKeys, key, employee) => {
  if (!key) return;
  const normalizedKey = String(key).toLowerCase();
  if (ambiguousKeys.has(normalizedKey)) return;
  const existing = map.get(normalizedKey);
  if (existing && String(existing._id) !== String(employee._id)) {
    map.delete(normalizedKey);
    ambiguousKeys.add(normalizedKey);
    return;
  }
  map.set(normalizedKey, employee);
};

const indexReviewerEmployees = (employees) => {
  const byUserId = new Map();
  const byEmail = new Map();
  const ambiguousUserIds = new Set();
  const ambiguousEmails = new Set();
  for (const employee of employees) {
    for (const userId of [employee.userID, employee.userId, employee.user]) {
      addUniqueReviewerEmployee(byUserId, ambiguousUserIds, userId, employee);
    }
    if (employee.email) {
      addUniqueReviewerEmployee(byEmail, ambiguousEmails, employee.email, employee);
    }
  }
  return { byUserId, byEmail };
};

const handleAppraisalValidationError = (err, res, next) => {
  if (err.details?.employeeId || err.details?.fieldErrors) {
    return res.status(err.statusCode || 422).json({
      success: false,
      message: err.message,
      errorCode: err.errorCode,
      details: err.details,
    });
  }
  return next(err);
};

const editableAssessmentFields = (assessment) => {
  const fields = assessment?.toObject ? assessment.toObject() : { ...(assessment || {}) };
  for (const field of [
    '_id',
    '__v',
    'createdAt',
    'updatedAt',
    'appraisalRecordId',
    'employeeId',
    'status',
    'submittedAt',
    'weightedScore',
    'version',
  ]) delete fields[field];
  return fields;
};

const recordResponse = async (req, record, preloadedCycle, preloadedAssessment) => {
  const recordObject = record.toObject ? record.toObject() : { ...record };
  const role = getRequestRole(req);
  const employee = ['employee', 'teamlead'].includes(role) ? await resolveEmployeeForUser(req) : null;
  const isEmployeeOwner = Boolean(employee && String(recordObject.employeeId) === String(employee._id));
  const isAssignedTeamLead = role === 'teamlead'
    && String(recordObject.assignedTeamLeadId) === String(getActorId(req));
  let cycle = preloadedCycle;
  let selfAssessment = preloadedAssessment;
  if (cycle === undefined || selfAssessment === undefined) {
    [cycle, selfAssessment] = await Promise.all([
      AppraisalCycle.findById(record.cycleId).lean(),
      AppraisalSelfAssessment.findOne({ appraisalRecordId: record._id }).sort({ version: -1 }).lean(),
    ]);
  }
  const cycleView = cycle ? { ...cycle } : null;
  if (cycleView && !['admin', 'hr'].includes(role)) {
    delete cycleView.eligibleEmployees;
    delete cycleView.excludedEmployees;
    delete cycleView.reviewerAssignments;
    delete cycleView.createdBy;
    delete cycleView.activatedBy;
  }
  const result = publicRecordView(recordObject, req, cycleView);
  result.id = String(recordObject._id);
  if (isEmployeeOwner) {
    delete result.nextResponsibleOwner;
    delete result.returnedBy;
  }
  if (isEmployeeOwner && !['Published', 'Acknowledged'].includes(record.status)) {
    delete result.finalScore;
  }
  if (role === 'teamlead' && !isEmployeeOwner) {
    delete result.finalScore;
    delete result.approvalId;
    delete result.decision;
  }
  const nextResponsibleRole = {
    'Self Assessment': 'Employee',
    'Team Lead Review': 'Team Lead',
    'HR Review': 'HR',
    'Admin Decision': 'Admin',
    Publication: 'Admin/HR',
    Acknowledgement: 'Employee',
  }[recordObject.currentStage] || null;
  const ownsRecord = isEmployeeOwner || isAssignedTeamLead;
  const allowedActions = [];
  if (isEmployeeOwner && recordObject.currentStage === 'Self Assessment'
      && ['Draft', 'Returned'].includes(recordObject.status)) {
    allowedActions.push('saveSelfAssessment', 'submitSelfAssessment');
  }
  if (role === 'teamlead' && isAssignedTeamLead && recordObject.currentStage === 'Team Lead Review') {
    allowedActions.push('submitTeamLeadReview');
  }
  if (role === 'hr' && recordObject.currentStage === 'HR Review') allowedActions.push('submitHrReview');
  if (role === 'admin' && recordObject.currentStage === 'Admin Decision') allowedActions.push('adminDecision');
  if (['admin', 'hr'].includes(role) && recordObject.status === 'Approved'
      && recordObject.currentStage === 'Publication') allowedActions.push('publish');
  if (isEmployeeOwner && recordObject.status === 'Published') {
    allowedActions.push('acknowledge');
  }
  const assessmentView = selfAssessment ? {
    ...selfAssessment,
    completedTasks: selfAssessment.completedProjects || '',
    contributions: selfAssessment.majorContributions || '',
    improvements: selfAssessment.improvementAreas || '',
    comments: selfAssessment.employeeComments || '',
  } : null;
  if (isEmployeeOwner && assessmentView) delete assessmentView.weightedScore;
  const selfAssessmentFields = {
    achievements: assessmentView?.achievements || '',
    completedTasks: assessmentView?.completedTasks || '',
    contributions: assessmentView?.contributions || '',
    goalsAchieved: assessmentView?.goalsAchieved || '',
    skillsLearned: assessmentView?.skillsLearned || '',
    trainingCompleted: assessmentView?.trainingCompleted || '',
    strengths: assessmentView?.strengths || '',
    improvements: assessmentView?.improvements || '',
    challenges: assessmentView?.challenges || '',
    futureGoals: assessmentView?.futureGoals || '',
    comments: assessmentView?.comments || '',
  };

  return {
    ...result,
    currentStage: recordObject.currentStage,
    status: recordObject.status,
    nextResponsibleRole,
    assignedReviewer: recordObject.assignedTeamLeadId || null,
    deadline: recordObject.dueDate || null,
    allowedActions,
    recordVersion: recordObject.version,
    ...selfAssessmentFields,
    selfAssessment: assessmentView,
    criteriaRatings: assessmentView?.criteriaRatings || [],
  };
};

const resolveCycleCompanyId = (req) => {
  const selectedCompanyId = req.company?._id
    || req.headers?.['x-company-id']
    || req.query?.companyId;
  if (selectedCompanyId) return getCompanyScope(req).companyId;
  if (req.user.companyId) return req.user.companyId;
  const companyIds = [...new Set(
    (req.user.companyAccess || [])
      .filter((access) => access && access.isActive !== false && access.companyId)
      .map((access) => String(access.companyId)),
  )];
  if (companyIds.length === 1) return companyIds[0];
  if (companyIds.length > 1 || normalizeRole(req.user.role) === 'hr') {
    throw error('Select an authorized company context before creating a cycle', 400, 'APPRAISAL_COMPANY_CONTEXT_REQUIRED');
  }
  return null;
};

const validateCycleReferences = async (companyId, cycleData) => {
  const employeeIds = [...new Set([
    ...(cycleData.eligibleEmployees || []),
    ...(cycleData.reviewerAssignments || []).map((assignment) => assignment.employeeId),
  ].map(String))];
  if (!employeeIds.length) return;

  const employeeQuery = Employee.find({ _id: { $in: employeeIds } })
    .select('_id companyId userID userId user email');
  const employees = await employeeQuery.lean();
  const employeesById = new Map(employees.map((employee) => [String(employee._id), employee]));
  if (employeesById.size !== employeeIds.length) {
    throw error('One or more selected employees are unavailable', 422, 'APPRAISAL_EMPLOYEE_SCOPE_INVALID');
  }
  if (companyId && employees.some((employee) => String(employee.companyId || '') !== String(companyId))) {
    throw error('Selected employees must belong to the cycle company', 403, 'APPRAISAL_FORBIDDEN');
  }

  const reviewerIds = [...new Set((cycleData.reviewerAssignments || []).flatMap((assignment) => [
    assignment.teamLeadId,
    ...(assignment.supportingReviewerIds || []),
  ]).map(String))];
  if (!reviewerIds.length) return;
  const users = await User.find(await excludeArchivedEmployeeUsers({ _id: { $in: reviewerIds } }))
    .select('_id companyId email role uniqueID isActive isDeactivated isDeleted status')
    .lean();
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const reviewerEmployees = await Employee.find({
    isHiddenFromOperations: { $ne: true },
    $or: [
      { userID: { $in: reviewerIds } },
      { userId: { $in: reviewerIds } },
      { user: { $in: reviewerIds } },
      { email: { $in: users.map((user) => user.email).filter(Boolean) } },
    ],
  }).setOptions({ includeDeleted: true })
    .select('userID userId user email employeeID employeeCode companyId employeeStatus status isDeactivated isDeleted isTeamLead role designation')
    .lean();
  const teamLeadUserIds = await getTeamLeadUserIds(users, reviewerEmployees);
  const {
    byUserId: reviewerEmployeeByUserId,
    byEmail: reviewerEmployeeByEmail,
  } = indexReviewerEmployees(reviewerEmployees);

  const assignedEmployeeIds = new Set();
  for (const assignment of cycleData.reviewerAssignments || []) {
    const employee = employeesById.get(String(assignment.employeeId));
    if (assignedEmployeeIds.has(String(assignment.employeeId))) {
      throw reviewerAssignmentError(
        employee,
        'Only one reviewer override is allowed per employee.',
        'DUPLICATE_REVIEWER_ASSIGNMENT',
      );
    }
    assignedEmployeeIds.add(String(assignment.employeeId));
    const assignmentReviewerIds = [
      assignment.teamLeadId,
      ...(assignment.supportingReviewerIds || []),
    ];
    for (const reviewerId of assignmentReviewerIds) {
      const reviewer = usersById.get(String(reviewerId));
      if (!reviewer) {
        throw reviewerAssignmentError(
          employee,
          'Reviewer override must reference an existing User.',
          'APPRAISAL_REVIEWER_INVALID',
        );
      }
      const reviewerEmployee = reviewerEmployeeByUserId.get(String(reviewer._id))
        || (reviewer.email
          ? reviewerEmployeeByEmail.get(String(reviewer.email).toLowerCase())
          : null);
      const reviewerRole = normalizeRole(reviewer.role);
      if (String(reviewerId) === String(assignment.teamLeadId)
          ? !isTeamLeadReviewer(reviewer, reviewerEmployee, teamLeadUserIds)
          : !['admin', 'hr'].includes(reviewerRole)
            && !isTeamLeadReviewer(reviewer, reviewerEmployee, teamLeadUserIds)) {
        throw reviewerAssignmentError(
          employee,
          'Primary reviewers must be Team Leads; supporting reviewers must be Admin, HR, or Team Leads.',
          'APPRAISAL_REVIEWER_ROLE_INVALID',
        );
      }
      if (reviewer.isDeleted === true
          || reviewer.isActive !== true
          || reviewer.isDeactivated === true
          || ['inactive', 'deactivated'].includes(String(reviewer.status || '').toLowerCase())
          || !isReviewerEmployeeActive(reviewerEmployee)) {
        throw reviewerAssignmentError(
          employee,
          'Reviewer override must reference an active User and Employee account.',
          'APPRAISAL_REVIEWER_INACTIVE',
        );
      }
      const employeeUserIds = [employee.userID, employee.userId, employee.user].filter(Boolean).map(String);
      if (employeeUserIds.includes(String(reviewerId))
          || (employee.email && reviewer.email
            && String(employee.email).toLowerCase() === String(reviewer.email).toLowerCase())) {
        throw reviewerAssignmentError(
          employee,
          'An employee cannot review their own appraisal.',
          'APPRAISAL_REVIEWER_SELF_ASSIGNMENT',
        );
      }
      if (!reviewerBelongsToCompany(reviewer, reviewerEmployee, employee.companyId)) {
        throw reviewerAssignmentError(
          employee,
          'Reviewer override must belong to the employee organization.',
          'APPRAISAL_REVIEWER_OUTSIDE_ORGANIZATION',
          403,
        );
      }
    }
  }
};

const recordPageResponse = async (req, records) => {
  if (!records.length) return [];
  const recordIds = records.map((record) => record._id);
  const cycleIds = [...new Set(records.map((record) => String(record.cycleId)))];
  const [cycles, assessments] = await Promise.all([
    AppraisalCycle.find({ _id: { $in: cycleIds } }).lean(),
    AppraisalSelfAssessment.aggregate([
      { $match: { appraisalRecordId: { $in: recordIds } } },
      { $sort: { version: -1 } },
      { $group: { _id: '$appraisalRecordId', assessment: { $first: '$$ROOT' } } },
    ]),
  ]);
  const cyclesById = new Map(cycles.map((cycle) => [String(cycle._id), cycle]));
  const assessmentsByRecordId = new Map(
    assessments.map(({ _id, assessment }) => [String(_id), assessment]),
  );
  return Promise.all(records.map((record) => recordResponse(
    req,
    record,
    cyclesById.get(String(record.cycleId)) || null,
    assessmentsByRecordId.get(String(record._id)) || null,
  )));
};

const emitAppraisalEvent = (eventName, record, userIds) => {
  const payload = {
    appraisalRecordId: String(record._id),
    cycleId: String(record.cycleId),
    status: record.status,
    currentStage: record.currentStage,
    version: record.version,
  };
  const eventId = `${String(record._id)}:${record.version}`;
  for (const userId of new Set((userIds || []).filter(Boolean).map(String))) {
    emitScopedEventOnce(userId, eventName, eventId, payload);
  }
};

const assertDeadlineOpen = (cycle, field) => {
  const deadline = cycle?.[field] ? new Date(cycle[field]) : null;
  if (!deadline || Number.isNaN(deadline.getTime())) {
    throw error(`Cycle deadline ${field} is not configured`, 409, 'APPRAISAL_DEADLINE_INVALID');
  }
  if (Date.now() > deadline.getTime()) {
    throw error(`The ${field} deadline has passed; an authorized extension is required`, 409, 'APPRAISAL_DEADLINE_PASSED');
  }
};

const attachSession = (query, session) => (session ? query.session(session) : query);

const getTeamLeadUserIds = async (users, employees, session = null) => {
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const employeesById = new Map(employees.map((employee) => [String(employee._id), employee]));
  const legacyIdToUserId = new Map();
  const ambiguousLegacyIds = new Set();
  const legacyReferences = new Set();
  const addLegacyId = (value, userId) => {
    if (value !== undefined && value !== null && String(value).trim()) {
      const reference = String(value).trim();
      const normalizedReference = reference.toLowerCase();
      const existingUserId = legacyIdToUserId.get(normalizedReference);
      if (existingUserId && existingUserId !== String(userId)) {
        legacyIdToUserId.delete(normalizedReference);
        ambiguousLegacyIds.add(normalizedReference);
      } else if (!ambiguousLegacyIds.has(normalizedReference)) {
        legacyIdToUserId.set(normalizedReference, String(userId));
      }
      legacyReferences.add(reference);
      legacyReferences.add(normalizedReference);
    }
  };
  for (const user of users) {
    addLegacyId(user._id, user._id);
    addLegacyId(user.email, user._id);
    addLegacyId(user.uniqueID, user._id);
  }
  for (const employee of employees) {
    const linkedUserId = [employee.userID, employee.userId, employee.user]
      .filter(Boolean)
      .map(String)
      .find((userId) => usersById.has(userId))
      || (employee.email
        ? legacyIdToUserId.get(String(employee.email).toLowerCase())
        : null);
    if (!linkedUserId) continue;
    addLegacyId(employee._id, linkedUserId);
    addLegacyId(employee.email, linkedUserId);
    addLegacyId(employee.employeeID, linkedUserId);
    addLegacyId(employee.employeeCode, linkedUserId);
  }

  const employeeCodes = [...new Set(employees.flatMap((employee) => [
    employee.employeeID,
    employee.employeeCode,
  ]).filter(Boolean).map((code) => String(code).trim()))];
  if (employeeCodes.length) {
    const possibleDuplicates = await Employee.find({
      $or: [
        { employeeID: { $in: employeeCodes } },
        { employeeCode: { $in: employeeCodes } },
      ],
    })
      .setOptions({ includeDeleted: true })
      .select('_id employeeID employeeCode')
      .lean();
    const employeeIdsByCode = new Map();
    for (const employee of possibleDuplicates) {
      for (const code of [employee.employeeID, employee.employeeCode].filter(Boolean)) {
        const key = String(code).trim().toLowerCase();
        if (!employeeIdsByCode.has(key)) employeeIdsByCode.set(key, new Set());
        employeeIdsByCode.get(key).add(String(employee._id));
      }
    }
    for (const [code, employeeIds] of employeeIdsByCode) {
      if (employeeIds.size > 1) {
        legacyIdToUserId.delete(code);
        ambiguousLegacyIds.add(code);
        legacyReferences.add(code);
      }
    }
  }

  const userIds = [...usersById.keys()];
  const employeeIds = [...employeesById.keys()];
  const legacyIds = [...legacyReferences];
  const clauses = [];
  if (userIds.length) {
    clauses.push({ teamLeadUser: { $in: userIds } }, { teamLead: { $in: userIds } });
  }
  if (employeeIds.length) clauses.push({ teamLeadEmployee: { $in: employeeIds } });
  if (legacyIds.length) clauses.push({ teamLeadId: { $in: legacyIds } });
  if (!clauses.length) return new Set();
  const teamsQuery = Team.find({ $or: clauses }).select('teamLead teamLeadUser teamLeadEmployee teamLeadId');
  const teams = await attachSession(teamsQuery, session).lean();
  const assignedUserIds = new Set();
  for (const team of teams) {
    for (const userId of [team.teamLeadUser, team.teamLead]) {
      if (userId && usersById.has(String(userId))) assignedUserIds.add(String(userId));
    }
    if (team.teamLeadEmployee) {
      const employee = employeesById.get(String(team.teamLeadEmployee));
      if (employee) {
        const linkedUserId = [employee.userID, employee.userId, employee.user]
          .filter(Boolean)
          .map(String)
          .find((userId) => usersById.has(userId))
          || (employee.email
            ? legacyIdToUserId.get(String(employee.email).toLowerCase())
            : null);
        if (linkedUserId) assignedUserIds.add(linkedUserId);
      }
    }
    if (team.teamLeadId !== undefined && team.teamLeadId !== null) {
      const linkedUserId = legacyIdToUserId.get(String(team.teamLeadId).trim().toLowerCase());
      if (linkedUserId) assignedUserIds.add(linkedUserId);
    }
  }
  return assignedUserIds;
};

const reviewerBelongsToCompany = (reviewer, reviewerEmployee, companyId) => {
  const expectedCompanyId = String(companyId || '');
  const userCompanyId = String(reviewer?.companyId || '');
  const employeeCompanyId = String(reviewerEmployee?.companyId || '');
  if ((userCompanyId && userCompanyId !== expectedCompanyId)
      || (employeeCompanyId && employeeCompanyId !== expectedCompanyId)) return false;
  return expectedCompanyId
    ? userCompanyId === expectedCompanyId || employeeCompanyId === expectedCompanyId
    : !userCompanyId && !employeeCompanyId;
};

const isTeamLeadReviewer = (reviewer, reviewerEmployee, teamLeadUserIds = new Set()) => (
  teamLeadUserIds.has(String(reviewer?._id))
  || normalizeRole(reviewer?.role) === 'teamlead'
  || reviewerEmployee?.isTeamLead === true
  || normalizeRole(reviewerEmployee?.role) === 'teamlead'
  || normalizeRole(reviewerEmployee?.designation) === 'teamlead'
);

const isReviewerEmployeeActive = (employee) => !employee
  || (employee.isDeleted !== true
    && employee.isHiddenFromOperations !== true
    && employee.isDeactivated !== true
    && ![employee.employeeStatus, employee.status]
      .filter(Boolean)
      .some((status) => ['inactive', 'resigned', 'terminated', 'deactivated'].includes(String(status).toLowerCase())));

const getEligibleCycleEmployees = async (cycle, session) => {
  const employeeQuery = {
    isDeleted: { $ne: true },
    isDeactivated: { $ne: true },
    employeeStatus: { $nin: [
      'Inactive', 'INACTIVE', 'inactive',
      'Resigned', 'RESIGNED', 'resigned',
      'Terminated', 'TERMINATED', 'terminated',
      'Deactivated', 'DEACTIVATED', 'deactivated',
    ] },
    status: { $nin: [
      'INACTIVE', 'Inactive', 'inactive',
      'RESIGNED', 'Resigned', 'resigned',
      'TERMINATED', 'Terminated', 'terminated',
      'DEACTIVATED', 'Deactivated', 'deactivated',
    ] },
  };
  if (cycle.companyId) employeeQuery.companyId = cycle.companyId;
  if (cycle.eligibleEmployees?.length) employeeQuery._id = { $in: cycle.eligibleEmployees };
  if (cycle.excludedEmployees?.length) {
    employeeQuery._id = {
      ...(employeeQuery._id?.$in ? { $in: employeeQuery._id.$in } : {}),
      $nin: cycle.excludedEmployees,
    };
  }
  if (cycle.eligibleDepartments?.length) {
    employeeQuery.$or = [
      { departmentId: { $in: cycle.eligibleDepartments } },
      { department: { $in: cycle.eligibleDepartments } },
    ];
  }

  const eligibilityErrors = [];
  if (cycle.eligibleTeams?.length) {
    const invalidTeamIds = cycle.eligibleTeams.filter((teamId) => !mongoose.isValidObjectId(teamId));
    if (invalidTeamIds.length) {
      eligibilityErrors.push({
        code: 'INVALID_ELIGIBLE_TEAM',
        message: 'Replace invalid team selections with valid teams.',
      });
    }
    const validTeamIds = cycle.eligibleTeams.filter((teamId) => mongoose.isValidObjectId(teamId));
    const teamsQuery = Team.find({ _id: { $in: validTeamIds } }).select('employees');
    const teams = await attachSession(teamsQuery, session).lean();
    const teamEmployeeIds = new Set(teams.flatMap((team) => (team.employees || []).map(String)));
    const currentFilter = employeeQuery._id || {};
    const eligibleIds = currentFilter.$in
      ? currentFilter.$in.filter((employeeId) => teamEmployeeIds.has(String(employeeId)))
      : [...teamEmployeeIds];
    employeeQuery._id = {
      $in: eligibleIds,
      ...(currentFilter.$nin ? { $nin: currentFilter.$nin } : {}),
    };
  }

  const employeesQuery = Employee.find(employeeQuery)
    .select('_id employeeID employeeCode name firstName middleName lastName department departmentId designation role employmentType userID userId user teamLeadUser teamLeadEmployee teamLeadId companyId email');
  const employees = await attachSession(employeesQuery, session).lean();
  const eligibleEmployees = cycle.eligibleEmploymentTypes?.length
    ? employees.filter((employee) => {
        const employmentType = String(employee.employmentType || employee.role || '').toLowerCase();
        return cycle.eligibleEmploymentTypes.some((type) => employmentType === String(type).toLowerCase());
      })
    : employees;

  return { eligibleEmployees, eligibilityErrors };
};

const getCycleActivationReadiness = async (cycle, session = null) => {
  const { eligibleEmployees, eligibilityErrors } = await getEligibleCycleEmployees(cycle, session);
  const existingRecordsQuery = AppraisalRecord.find({ cycleId: cycle._id })
    .select('employeeId assignedTeamLeadId supportingReviewerIds status currentStage');
  const existingRecords = await attachSession(existingRecordsQuery, session).lean();
  const existingByEmployee = new Map(existingRecords.map((record) => [String(record.employeeId), record]));
  const assignmentsByEmployee = new Map();
  const duplicateAssignments = new Set();
  for (const assignment of cycle.reviewerAssignments || []) {
    const employeeKey = String(assignment.employeeId);
    if (assignmentsByEmployee.has(employeeKey)) duplicateAssignments.add(employeeKey);
    assignmentsByEmployee.set(employeeKey, assignment);
  }

  const employeeUserIds = eligibleEmployees.flatMap((employee) => [
    employee.userID,
    employee.userId,
    employee.user,
  ]).filter(Boolean);
  const employeeEmails = eligibleEmployees.map((employee) => employee.email).filter(Boolean);
  const linkedUsersQuery = User.find(await excludeArchivedEmployeeUsers({
    isDeleted: { $ne: true },
    $or: [
      { _id: { $in: employeeUserIds } },
      { email: { $in: employeeEmails } },
    ],
  })).select('_id email');
  const linkedUsers = await attachSession(linkedUsersQuery, session).lean();
  const linkedUsersById = new Map(linkedUsers.map((user) => [String(user._id), user]));
  const linkedUsersByEmail = new Map(linkedUsers.map((user) => [String(user.email || '').toLowerCase(), user]));

  const candidates = await Promise.all(eligibleEmployees.map(async (employee) => {
    const employeeKey = String(employee._id);
    const existingRecord = existingByEmployee.get(employeeKey);
    const assignment = assignmentsByEmployee.get(employeeKey);
    let reviewerId = assignment?.teamLeadId
      || (cycle.status === 'Active' ? existingRecord?.assignedTeamLeadId : null)
      || null;
    let relationshipConfigured = Boolean(
      employee.teamLeadUser || employee.teamLeadEmployee || employee.teamLeadId,
    );
    const linkedUserByReference = [employee.userID, employee.userId, employee.user]
      .filter(Boolean)
      .map((id) => linkedUsersById.get(String(id)))
      .find(Boolean)
      || null;
    const linkedUser = linkedUsersByEmail.get(String(employee.email || '').toLowerCase())
      || linkedUserByReference;
    const employeeUserId = linkedUser?._id || null;

    if (!reviewerId && !duplicateAssignments.has(employeeKey)) {
      if (!employee.teamLeadUser && !employee.teamLeadEmployee && !employee.teamLeadId) {
        const memberReferences = [employee._id, employeeUserId].filter(Boolean);
        const memberIds = [...new Set([
          ...memberReferences,
          ...memberReferences.map(String),
        ])];
        const teamsQuery = Team.find({
          $or: [
            { employees: { $in: memberIds } },
            { interns: { $in: memberIds } },
            { developers: { $in: memberIds } },
            { designers: { $in: memberIds } },
            { testers: { $in: memberIds } },
            { teamMembers: { $in: memberIds } },
          ],
        }).select('_id').limit(2);
        const matchingTeams = await attachSession(teamsQuery, session).lean();
        if (matchingTeams.length > 1) {
          return {
            employee,
            employeeUserId,
            assignment,
            existingRecord,
            reviewerId: null,
            supportingReviewerIds: [],
            relationshipAmbiguous: true,
            relationshipConfigured: true,
          };
        }
        relationshipConfigured = matchingTeams.length === 1;
      }

      const reviewer = await getTeamLeadForEmployee(employee._id, { session });
      reviewerId = reviewer?.userId || null;
    }
    const fallbackReviewer = !assignment
      && !(cycle.status === 'Active' && existingRecord)
      && (employee.teamLeadUser || employee.teamLeadEmployee || employee.teamLeadId)
      ? await getTeamLeadFromTeamForEmployee(employee._id, { session })
      : null;

    return {
      employee,
      employeeUserId: linkedUser?._id || null,
      assignment,
      existingRecord,
      reviewerId,
      fallbackReviewerId: fallbackReviewer?.userId
        && String(fallbackReviewer.userId) !== String(reviewerId)
        ? fallbackReviewer.userId
        : null,
      recordReviewerId: cycle.status === 'Active' ? null : existingRecord?.assignedTeamLeadId || null,
      supportingReviewerIds: assignment?.supportingReviewerIds
        || existingRecord?.supportingReviewerIds
        || [],
      duplicateAssignment: duplicateAssignments.has(employeeKey),
      relationshipConfigured,
    };
  }));

  const reviewerIds = candidates.flatMap((candidate) => [
    candidate.reviewerId,
    candidate.fallbackReviewerId,
    candidate.recordReviewerId,
    ...(candidate.supportingReviewerIds || []),
  ]).filter((id) => id && mongoose.isValidObjectId(id));
  const reviewersQuery = User.find(await excludeArchivedEmployeeUsers({ _id: { $in: reviewerIds } }))
    .select('_id companyId isActive isDeactivated isDeleted status email role uniqueID');
  const reviewers = await attachSession(reviewersQuery, session).lean();
  const reviewersById = new Map(reviewers.map((reviewer) => [String(reviewer._id), reviewer]));
  const reviewerEmails = reviewers.map((reviewer) => reviewer.email).filter(Boolean);
  const reviewerEmployeesQuery = Employee.find({
    isHiddenFromOperations: { $ne: true },
    $or: [
      { userID: { $in: reviewerIds } },
      { userId: { $in: reviewerIds } },
      { user: { $in: reviewerIds } },
      { email: { $in: reviewerEmails } },
    ],
  }).setOptions({ includeDeleted: true })
    .select('_id userID userId user email employeeID employeeCode companyId employeeStatus status isDeactivated isDeleted isTeamLead role designation');
  const reviewerEmployees = await attachSession(reviewerEmployeesQuery, session).lean();
  const teamLeadUserIds = await getTeamLeadUserIds(reviewers, reviewerEmployees, session);
  const {
    byUserId: reviewerEmployeeByUserId,
    byEmail: reviewerEmployeeByEmail,
  } = indexReviewerEmployees(reviewerEmployees);

  const issues = [...eligibilityErrors.map((issue) => ({ ...issue, status: 'invalid' }))];
  for (const candidate of candidates) {
    const { employee, supportingReviewerIds = [] } = candidate;
    let { reviewerId } = candidate;
    const employeeKey = String(employee._id);
    const linkedUserByReference = [employee.userID, employee.userId, employee.user]
      .filter(Boolean)
      .map((id) => linkedUsersById.get(String(id)))
      .find(Boolean)
      || null;
    const linkedUser = linkedUsersByEmail.get(String(employee.email || '').toLowerCase())
      || linkedUserByReference;
    const employeeUserIdsForSelfCheck = [
      employee.userID,
      employee.userId,
      employee.user,
      linkedUser?._id,
    ].filter(Boolean).map(String);

    const isValidPrimaryCandidate = (candidateId) => {
      if (!candidateId || !mongoose.isValidObjectId(candidateId)) return false;
      const reviewer = reviewersById.get(String(candidateId));
      const reviewerEmployee = reviewerEmployeeByUserId.get(String(candidateId))
        || (reviewer?.email
          ? reviewerEmployeeByEmail.get(String(reviewer.email).toLowerCase())
          : null);
      return Boolean(
        reviewer
        && !employeeUserIdsForSelfCheck.includes(String(candidateId))
        && isTeamLeadReviewer(reviewer, reviewerEmployee, teamLeadUserIds)
        && reviewer.isActive === true
        && reviewer.isDeleted !== true
        && reviewer.isDeactivated !== true
        && !['inactive', 'deactivated'].includes(String(reviewer.status || '').toLowerCase())
        && isReviewerEmployeeActive(reviewerEmployee)
        && reviewerBelongsToCompany(reviewer, reviewerEmployee, cycle.companyId || employee.companyId || null),
      );
    };
    if (!candidate.assignment
        && !(cycle.status === 'Active' && candidate.existingRecord)
        && !isValidPrimaryCandidate(reviewerId)) {
      const fallbackReviewerId = isValidPrimaryCandidate(candidate.fallbackReviewerId)
        ? candidate.fallbackReviewerId
        : candidate.recordReviewerId;
      if (isValidPrimaryCandidate(fallbackReviewerId)) {
        reviewerId = fallbackReviewerId;
        candidate.reviewerId = reviewerId;
      }
    }

    let issueCode = null;
    let issueStatus = 'invalid';
    let issueMessage = 'Select an active reviewer who belongs to the same organization.';
    if (candidate.duplicateAssignment) {
      issueCode = 'DUPLICATE_REVIEWER_ASSIGNMENT';
      issueMessage = 'Keep only one reviewer override for this employee.';
    } else if (candidate.relationshipAmbiguous) {
      issueCode = 'AMBIGUOUS_TEAM_MEMBERSHIP';
      issueMessage = 'Resolve the employee team membership or assign a cycle reviewer override.';
    } else if (!reviewerId) {
      if (candidate.relationshipConfigured) {
        issueCode = 'MANAGER_REFERENCE_INVALID';
        issueMessage = 'Repair the employee manager reference or assign a verified cycle-specific reviewer.';
      } else {
        issueCode = 'REVIEWER_ASSIGNMENT_MISSING';
        issueStatus = 'missing';
        issueMessage = 'Assign an authorized reviewer.';
      }
    } else if (!mongoose.isValidObjectId(reviewerId)) {
      issueCode = 'REVIEWER_ID_INVALID';
    } else {
      const primaryReviewer = reviewersById.get(String(reviewerId));
      const expectedCompanyId = cycle.companyId || employee.companyId || null;
      const linkedReviewerEmployee = reviewerEmployeeByUserId.get(String(reviewerId))
        || (primaryReviewer?.email
          ? reviewerEmployeeByEmail.get(String(primaryReviewer.email).toLowerCase())
          : null);
      if (!primaryReviewer) {
        issueCode = 'REVIEWER_NOT_FOUND';
      } else if (employeeUserIdsForSelfCheck.includes(String(reviewerId))) {
        issueCode = 'REVIEWER_SELF_ASSIGNMENT';
      } else if (!isTeamLeadReviewer(primaryReviewer, linkedReviewerEmployee, teamLeadUserIds)) {
        issueCode = 'REVIEWER_ROLE_INVALID';
        issueMessage = 'Assign an active user with the Team Lead role as the primary reviewer.';
      } else if (primaryReviewer.isActive !== true
          || primaryReviewer.isDeleted === true
          || primaryReviewer.isDeactivated === true
          || ['inactive', 'deactivated'].includes(String(primaryReviewer.status || '').toLowerCase())
          || !isReviewerEmployeeActive(linkedReviewerEmployee)) {
        issueCode = 'REVIEWER_INACTIVE';
      } else if (!reviewerBelongsToCompany(primaryReviewer, linkedReviewerEmployee, expectedCompanyId)) {
        issueCode = 'REVIEWER_OUTSIDE_ORGANIZATION';
      } else {
        const supportingIssue = supportingReviewerIds.map((supportingId) => {
          if (!mongoose.isValidObjectId(supportingId)) {
            return ['SUPPORTING_REVIEWER_ID_INVALID', 'Use a valid User ID for every supporting reviewer.'];
          }
          const supportingReviewer = reviewersById.get(String(supportingId));
          if (!supportingReviewer) {
            return ['SUPPORTING_REVIEWER_NOT_FOUND', 'Select an existing supporting reviewer.'];
          }
          const supportingEmployee = supportingReviewer
            ? reviewerEmployeeByUserId.get(String(supportingId))
              || (supportingReviewer.email
                ? reviewerEmployeeByEmail.get(String(supportingReviewer.email).toLowerCase())
                : null)
            : null;
          if (!['admin', 'hr'].includes(normalizeRole(supportingReviewer.role))
              && !isTeamLeadReviewer(supportingReviewer, supportingEmployee, teamLeadUserIds)) {
            return ['SUPPORTING_REVIEWER_ROLE_INVALID', 'Supporting reviewers must be active Admin, HR, or Team Lead users.'];
          }
          if (supportingReviewer.isActive !== true
              || supportingReviewer.isDeleted === true
              || supportingReviewer.isDeactivated === true
              || ['inactive', 'deactivated'].includes(String(supportingReviewer.status || '').toLowerCase())
              || !isReviewerEmployeeActive(supportingEmployee)) {
            return ['SUPPORTING_REVIEWER_INACTIVE', 'Select a supporting reviewer with an active User and Employee account.'];
          }
          if (employeeUserIdsForSelfCheck.includes(String(supportingId))) {
            return ['SUPPORTING_REVIEWER_SELF_ASSIGNMENT', 'An employee cannot be a supporting reviewer for their own appraisal.'];
          }
          if (!reviewerBelongsToCompany(supportingReviewer, supportingEmployee, expectedCompanyId)) {
            return ['SUPPORTING_REVIEWER_OUTSIDE_ORGANIZATION', 'Select a supporting reviewer from the employee organization.'];
          }
          return null;
        }).find(Boolean);
        if (supportingIssue) {
          [issueCode, issueMessage] = supportingIssue;
        }
      }
    }

    if (issueCode) {
      issues.push({
        employeeId: employeeKey,
        employeeCode: employee.employeeID || employee.employeeCode || null,
        employeeName: employee.name
          || [employee.firstName, employee.middleName, employee.lastName].filter(Boolean).join(' ')
          || null,
        reviewerId: reviewerId ? String(reviewerId) : null,
        status: issueStatus,
        code: issueCode,
        message: issueMessage,
      });
    }
  }

  const missingReviewerAssignments = issues.filter((issue) => issue.status === 'missing').length;
  const invalidReviewerAssignments = issues.filter((issue) => issue.status === 'invalid'
    && issue.employeeId).length;
  const validReviewerAssignments = Math.max(0, eligibleEmployees.length
    - missingReviewerAssignments - invalidReviewerAssignments);
  const errors = [...eligibilityErrors];
  if (!eligibleEmployees.length) {
    errors.push({
      code: 'NO_ELIGIBLE_EMPLOYEES',
      message: 'Adjust eligibility filters to include at least one active employee.',
    });
  }

  return {
    eligibleEmployees,
    candidates,
    readiness: {
      eligibleEmployees: eligibleEmployees.length,
      validReviewerAssignments,
      missingReviewerAssignments,
      invalidReviewerAssignments,
      ready: eligibleEmployees.length > 0 && issues.length === 0,
      issues,
      errors,
    },
  };
};

const getCycleReadiness = async (cycle, session = null) => {
  const result = await getCycleActivationReadiness(cycle, session);
  const activatableStatus = ['Draft', 'Scheduled', 'Active'].includes(cycle.status);
  const errors = [...result.readiness.errors];
  try {
    validateCycle(cycle.toObject ? cycle.toObject() : cycle);
  } catch (validationError) {
    const fieldErrors = validationError.details?.fieldErrors || [];
    if (fieldErrors.length) {
      errors.push(...fieldErrors.map((fieldError) => ({
        ...fieldError,
        code: validationError.errorCode || 'APPRAISAL_CYCLE_CONFIGURATION_INVALID',
      })));
    } else {
      errors.push({
        code: validationError.errorCode || 'APPRAISAL_CYCLE_CONFIGURATION_INVALID',
        message: validationError.message,
      });
    }
  }
  if (['Draft', 'Scheduled'].includes(cycle.status)) {
    for (const deadlineField of [
      'selfAssessmentDeadline',
      'teamLeadReviewDeadline',
      'hrReviewDeadline',
      'adminApprovalDeadline',
      'publicationDeadline',
    ]) {
      if (new Date(cycle[deadlineField]).getTime() <= Date.now()) {
        errors.push({
          code: 'APPRAISAL_DEADLINE_PASSED',
          message: `The ${deadlineField} deadline has passed; update the cycle deadline before activation.`,
        });
      }
    }
  }
  if (!activatableStatus) {
    errors.push({
      code: 'APPRAISAL_INVALID_TRANSITION',
      message: 'Only Draft, Scheduled, or Active cycles can be activated.',
    });
  }
  result.readiness.errors = errors;
  result.readiness.ready = result.readiness.ready && activatableStatus && errors.length === 0;
  return result;
};

const findUsersInCompanyByRole = async (roleName, companyId) => {
  const rolePattern = new RegExp(`^${roleName}`, 'i');
  const query = {
    isDeleted: { $ne: true },
    isActive: { $ne: false },
    isDeactivated: { $ne: true },
  };
  if (companyId) {
    query.$or = [
      { role: rolePattern, companyId },
      { roles: rolePattern, companyId },
      {
        companyAccess: {
          $elemMatch: {
            companyId,
            role: rolePattern,
            isActive: { $ne: false },
          },
        },
      },
    ];
  } else {
    query.$or = [
      { role: rolePattern, companyId: null },
      { roles: rolePattern, companyId: null },
    ];
  }
  return User.find(await excludeArchivedEmployeeUsers(query)).select('_id').lean();
};

exports.dashboard = async (req, res, next) => {
  try {
    const role = getRequestRole(req);
    const scope = getCompanyScope(req);
    let recordQuery = scope;
    if (role === 'teamlead') {
      const employee = await resolveEmployeeForUser(req);
      recordQuery = {
        ...scope,
        $or: [
          { assignedTeamLeadId: getActorId(req) },
          ...(employee ? [{ employeeId: employee._id }] : []),
        ],
      };
    }
    if (role === 'employee') {
      const employee = await resolveEmployeeForUser(req);
      recordQuery = employee ? { ...scope, employeeId: employee._id } : { _id: null };
    }
    const cycleIds = ['teamlead', 'employee'].includes(role)
      ? await AppraisalRecord.find(recordQuery).distinct('cycleId')
      : null;
    const cycleQuery = cycleIds ? { ...scope, _id: { $in: cycleIds } } : scope;
    const [totalCycles, activeCycles, eligibleEmployees, pendingSelfAssessments,
      pendingTeamLeadReviews, pendingHrReviews, pendingAdminApprovals,
      completedPublished, overdueReviews, recentActivity] = await Promise.all([
      AppraisalCycle.countDocuments(cycleQuery),
      AppraisalCycle.countDocuments({ ...cycleQuery, status: { $in: ['Active', 'Under Review'] } }),
      AppraisalRecord.countDocuments(recordQuery),
      AppraisalRecord.countDocuments({ ...recordQuery, currentStage: 'Self Assessment', status: { $in: ['Draft', 'Returned'] } }),
      AppraisalRecord.countDocuments({ ...recordQuery, currentStage: 'Team Lead Review', status: 'Submitted' }),
      AppraisalRecord.countDocuments({ ...recordQuery, currentStage: 'HR Review', status: 'Pending review' }),
      AppraisalRecord.countDocuments({ ...recordQuery, currentStage: 'Admin Decision', status: 'Review completed' }),
      AppraisalRecord.countDocuments({ ...recordQuery, status: { $in: ['Published', 'Acknowledged'] } }),
      AppraisalRecord.countDocuments({
        ...recordQuery,
        dueDate: { $lt: new Date() },
        status: { $nin: ['Published', 'Acknowledged', 'Approved', 'Rejected'] },
      }),
      AppraisalRecord.find(recordQuery)
        .select('_id cycleId employeeId status currentStage updatedAt')
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean(),
    ]);
    res.json({
      success: true,
      data: {
        totalCycles,
        activeCycles,
        eligibleEmployees,
        pendingSelfAssessments,
        pendingTeamLeadReviews,
        pendingHrReviews,
        pendingAdminApprovals,
        completedPublished,
        overdueReviews,
        recentActivity,
        total: eligibleEmployees,
        pending: pendingSelfAssessments + pendingTeamLeadReviews + pendingHrReviews + pendingAdminApprovals,
        completed: completedPublished,
        overdue: overdueReviews,
      },
    });
  } catch (err) { next(err); }
};

exports.listCycles = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const { page, limit, skip } = paginate(req);
    const query = getCompanyScope(req);
    if (req.query.status) query.status = req.query.status;
    const [total, items] = await Promise.all([
      AppraisalCycle.countDocuments(query),
      AppraisalCycle.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    res.json({ success: true, data: { items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } });
  } catch (err) { next(err); }
};

exports.createCycle = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const criteria = validateCycle(req.body);
    const companyId = resolveCycleCompanyId(req);
    await validateCycleReferences(companyId, req.body);
    const overlap = await AppraisalCycle.findOne({
      ...getCompanyScope(req),
      status: { $nin: ['Cancelled', 'Archived'] },
      startDate: { $lte: new Date(req.body.endDate) },
      endDate: { $gte: new Date(req.body.startDate) },
    }).lean();
    if (overlap) throw error('An overlapping appraisal cycle already exists', 409, 'APPRAISAL_DUPLICATE_CYCLE');

    const cycle = await AppraisalCycle.create({
      ...req.body,
      evaluationTemplate: {
        name: req.body.evaluationTemplate?.name || 'Default Appraisal Template',
        ratingScale: 5,
        criteria,
      },
      companyId,
      createdBy: getActorId(req),
    });
    await audit(req, cycle, 'CREATE', null, cycle.toObject(), { reason: 'Appraisal cycle created' });
    res.status(201).json({ success: true, data: cycle });
  } catch (err) { handleAppraisalValidationError(err, res, next); }
};

exports.getCycle = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const { readiness } = await getCycleReadiness(cycle);
    res.json({ success: true, data: { ...cycle.toObject(), readiness } });
  } catch (err) { next(err); }
};

exports.updateCycle = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    if (!['Draft', 'Scheduled'].includes(cycle.status)) {
      throw error('Cycle and template changes are locked after submissions begin', 409, 'APPRAISAL_CYCLE_LOCKED');
    }
    const merged = { ...cycle.toObject(), ...req.body };
    validateCycle(merged);
    await validateCycleReferences(cycle.companyId, merged);
    const overlap = await AppraisalCycle.findOne({
      _id: { $ne: cycle._id },
      ...getCompanyScope(req),
      status: { $nin: ['Cancelled', 'Archived'] },
      startDate: { $lte: new Date(merged.endDate) },
      endDate: { $gte: new Date(merged.startDate) },
    }).lean();
    if (overlap) throw error('An overlapping appraisal cycle already exists', 409, 'APPRAISAL_DUPLICATE_CYCLE');
    if (req.body.evaluationTemplate?.criteria) {
      calculateWeightedScore(req.body.evaluationTemplate.criteria, req.body.evaluationTemplate.criteria.map((item) => ({ key: item.key, rating: 3 })));
    }
    const oldValue = cycle.toObject();
    Object.assign(cycle, req.body, { version: cycle.version + 1 });
    await cycle.save();
    await audit(req, cycle, 'UPDATE', oldValue, cycle.toObject(), { reason: req.body.reason || 'Cycle updated' });
    res.json({ success: true, data: cycle });
  } catch (err) { handleAppraisalValidationError(err, res, next); }
};

exports.deleteCycle = async (req, res, next) => {
  try {
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    if (cycle.status !== 'Draft') {
      throw error('Only unused Draft cycles can be deleted', 409, 'APPRAISAL_CYCLE_LOCKED');
    }
    if (await AppraisalRecord.exists({ cycleId: cycle._id })) {
      throw error('A cycle with appraisal records cannot be deleted', 409, 'APPRAISAL_CYCLE_IN_USE');
    }
    const oldValue = cycle.toObject();
    cycle.status = 'Cancelled';
    cycle.version += 1;
    await cycle.save();
    await audit(req, cycle, 'DELETE', oldValue, cycle.toObject(), { reason: req.body.reason });
    res.json({ success: true, data: { cycleId: String(cycle._id), status: cycle.status } });
  } catch (err) { next(err); }
};

exports.closeCycle = async (req, res, next) => {
  try {
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    if (!['Active', 'Under Review'].includes(cycle.status)) {
      throw error('Only Active or Under Review cycles can be closed', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const unfinishedRecords = await AppraisalRecord.countDocuments({
      cycleId: cycle._id,
      status: { $nin: ['Acknowledged', 'Rejected'] },
    });
    if (unfinishedRecords) {
      throw error(
        'Complete or reject every appraisal before closing this cycle',
        409,
        'APPRAISAL_CYCLE_HAS_OPEN_RECORDS',
      );
    }
    const oldValue = cycle.toObject();
    cycle.status = 'Completed';
    cycle.version += 1;
    await cycle.save();
    await audit(req, cycle, 'CLOSE', oldValue, cycle.toObject(), { reason: req.body.reason });
    res.json({ success: true, data: cycle });
  } catch (err) { next(err); }
};

exports.archiveCycle = async (req, res, next) => {
  try {
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    if (cycle.status !== 'Completed') {
      throw error('Only completed cycles can be archived', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const oldValue = cycle.toObject();
    cycle.status = 'Archived';
    cycle.version += 1;
    await cycle.save();
    await audit(req, cycle, 'ARCHIVE', oldValue, cycle.toObject(), { reason: req.body.reason });
    res.json({ success: true, data: cycle });
  } catch (err) { next(err); }
};

exports.eligibleEmployees = async (req, res, next) => {
  try {
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) }).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const { eligibleEmployees, readiness } = await getCycleReadiness(cycle);
    res.json({
      success: true,
      data: {
        cycleId: String(cycle._id),
        status: cycle.status,
        eligibleEmployees: eligibleEmployees.length,
        readiness,
        items: eligibleEmployees.map((employee) => ({
          employeeId: String(employee._id),
          employeeCode: employee.employeeID || employee.employeeCode || null,
          name: employee.name || [employee.firstName, employee.middleName, employee.lastName].filter(Boolean).join(' '),
          department: employee.department || '',
          designation: employee.designation || '',
        })),
      },
    });
  } catch (err) { next(err); }
};

const saveReviewerAssignments = async (
  req,
  res,
  assignments,
  assignmentsToValidate = assignments,
) => {
  const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
  if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
  if (!['Draft', 'Scheduled'].includes(cycle.status)) {
    throw error('Reviewer overrides are locked after cycle activation', 409, 'APPRAISAL_CYCLE_LOCKED');
  }
  const { eligibleEmployees } = await getEligibleCycleEmployees(cycle);
  const eligibleById = new Map(eligibleEmployees.map((employee) => [String(employee._id), employee]));
  for (const assignment of assignmentsToValidate) {
    if (!eligibleById.has(String(assignment.employeeId))) {
      throw reviewerAssignmentError(
        { _id: assignment.employeeId },
        'Reviewer assignments can only be saved for employees eligible for this cycle.',
        'APPRAISAL_EMPLOYEE_NOT_ELIGIBLE',
      );
    }
  }
  await validateCycleReferences(cycle.companyId, {
    eligibleEmployees: cycle.eligibleEmployees || [],
    reviewerAssignments: assignmentsToValidate,
  });
  const oldAssignments = cycle.reviewerAssignments.toObject
    ? cycle.reviewerAssignments.toObject()
    : cycle.reviewerAssignments;
  cycle.reviewerAssignments = assignments;
  cycle.version += 1;
  await cycle.save();
  await audit(
    req,
    cycle,
    'REVIEWER_OVERRIDES_UPDATE',
    { reviewerAssignments: oldAssignments },
    { reviewerAssignments: cycle.reviewerAssignments },
    { reason: req.body.reason },
  );
  const { readiness } = await getCycleReadiness(cycle);
  res.json({
    success: true,
    data: {
      cycleId: String(cycle._id),
      reviewerAssignments: cycle.reviewerAssignments,
      readiness,
    },
  });
};

exports.saveReviewerOverrides = async (req, res, next) => {
  try {
    await saveReviewerAssignments(req, res, req.body.reviewerAssignments);
  } catch (err) { handleAppraisalValidationError(err, res, next); }
};

exports.saveReviewerAssignment = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.employeeId)) {
      throw error('Employee not found', 404, 'APPRAISAL_EMPLOYEE_NOT_FOUND');
    }
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const retainedAssignments = (cycle.reviewerAssignments || [])
      .filter((assignment) => String(assignment.employeeId) !== String(req.params.employeeId))
      .map((assignment) => assignment.toObject ? assignment.toObject() : assignment);
    const assignment = {
      employeeId: req.params.employeeId,
      teamLeadId: req.body.teamLeadId,
      supportingReviewerIds: req.body.supportingReviewerIds || [],
    };
    await saveReviewerAssignments(req, res, [
      ...retainedAssignments,
      assignment,
    ], [assignment]);
  } catch (err) { handleAppraisalValidationError(err, res, next); }
};

exports.getReviewerAssignments = async (req, res, next) => {
  try {
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) }).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const { candidates, readiness } = await getCycleReadiness(cycle);
    const issuesByEmployee = new Map(readiness.issues
      .filter((issue) => issue.employeeId)
      .map((issue) => [String(issue.employeeId), issue]));
    const reviewerIds = [...new Set(candidates.flatMap((candidate) => [
      candidate.reviewerId,
      ...(candidate.supportingReviewerIds || []),
    ]).filter((id) => id && mongoose.isValidObjectId(id)).map(String))];
    const reviewerUsers = await User.find(await excludeArchivedEmployeeUsers({ _id: { $in: reviewerIds } }))
      .select('_id name email role uniqueID isActive isDeactivated isDeleted')
      .lean();
    const reviewerUsersById = new Map(
      reviewerUsers.map((reviewer) => [String(reviewer._id), reviewer]),
    );
    res.json({
      success: true,
      data: {
        cycleId: String(cycle._id),
        reviewerAssignments: cycle.reviewerAssignments || [],
        assignments: candidates.map(({ employee, reviewerId, supportingReviewerIds = [] }) => {
          const primaryReviewer = reviewerUsersById.get(String(reviewerId || ''));
          return {
            employeeId: String(employee._id),
            employeeCode: employee.employeeID || employee.employeeCode || null,
            employeeName: employee.name
              || [employee.firstName, employee.middleName, employee.lastName].filter(Boolean).join(' ')
              || null,
            reviewerId: reviewerId ? String(reviewerId) : null,
            reviewerName: primaryReviewer?.name || null,
            reviewerRole: primaryReviewer?.role || null,
            supportingReviewers: supportingReviewerIds.map((id) => {
              const reviewer = reviewerUsersById.get(String(id));
              return {
                reviewerId: String(id),
                name: reviewer?.name || null,
                role: reviewer?.role || null,
              };
            }),
            status: issuesByEmployee.get(String(employee._id))?.status || 'valid',
            issue: issuesByEmployee.get(String(employee._id)) || null,
          };
        }),
        readiness,
      },
    });
  } catch (err) { next(err); }
};

exports.availableReviewers = async (req, res, next) => {
  try {
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) }).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const { readiness } = await getCycleReadiness(cycle);
    const companyFilter = cycle.companyId
      ? { $or: [{ companyId: cycle.companyId }, { companyId: null }] }
      : {};
    const users = await User.find(await excludeArchivedEmployeeUsers({
      ...companyFilter,
      isDeleted: { $ne: true },
      isActive: true,
      isDeactivated: { $ne: true },
      $nor: [{ status: /^inactive$/i }, { status: /^deactivated$/i }],
    })).select('_id name email role companyId isActive isDeactivated status').lean();
    const userIds = users.map((user) => user._id);
    const emails = users.map((user) => user.email).filter(Boolean);
    const linkedEmployees = await Employee.find({
      isHiddenFromOperations: { $ne: true },
      $or: [
        { userID: { $in: userIds } },
        { userId: { $in: userIds } },
        { user: { $in: userIds } },
        { email: { $in: emails } },
      ],
    }).select('userID userId user email employeeID employeeCode companyId employeeStatus status isDeactivated isDeleted isTeamLead role designation').lean();
    const teamLeadUserIds = await getTeamLeadUserIds(users, linkedEmployees);
    const { byUserId, byEmail } = indexReviewerEmployees(linkedEmployees);
    const reviewers = users.map((user) => {
      const linkedEmployee = byUserId.get(String(user._id))
        || byEmail.get(String(user.email || '').toLowerCase())
        || null;
      const primary = isTeamLeadReviewer(user, linkedEmployee, teamLeadUserIds);
      const supporting = ['admin', 'hr'].includes(normalizeRole(user.role)) || primary;
      if ((!primary && !supporting)
          || !isReviewerEmployeeActive(linkedEmployee)
          || (cycle.companyId && !reviewerBelongsToCompany(user, linkedEmployee, cycle.companyId))) return null;
      return {
        reviewerId: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role,
        companyId: user.companyId || linkedEmployee?.companyId || null,
        canBePrimaryReviewer: primary,
        canBeSupportingReviewer: supporting,
        status: 'valid',
      };
    }).filter(Boolean);
    res.json({ success: true, data: { cycleId: String(cycle._id), items: reviewers, readiness } });
  } catch (err) { next(err); }
};

exports.activationReadiness = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycleId = req.params.cycleId || req.params.id;
    if (!mongoose.isValidObjectId(cycleId)) {
      throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    }
    const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...getCompanyScope(req) }).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const { readiness } = await getCycleReadiness(cycle);
    res.json({
      success: true,
      data: {
        cycleId: String(cycle._id),
        status: cycle.status,
        readiness,
        ...readiness,
      },
    });
  } catch (err) { next(err); }
};

exports.activateCycle = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycleId = req.params.cycleId || req.params.id;
    if (!mongoose.isValidObjectId(cycleId)) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const session = await mongoose.startSession();
    let result;
    let activationChanged = false;
    let activationNotifications = [];
    try {
      await session.withTransaction(async () => {
        result = null;
        activationNotifications = [];
        const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...getCompanyScope(req) }).session(session);
        if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
        const { eligibleEmployees, candidates, readiness } = await getCycleReadiness(cycle, session);
        if (readiness.errors.length) {
          const firstError = readiness.errors[0];
          const readinessError = error(
            firstError.message,
            firstError.code === 'APPRAISAL_INVALID_TRANSITION' ? 409 : 422,
            firstError.code,
          );
          readinessError.details = { readiness };
          throw readinessError;
        }
        if (!readiness.ready) {
          const readinessError = error(
            'Reviewer assignments are missing or invalid. Review activation readiness and correct the reported issues.',
            422,
            'APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED',
          );
          readinessError.details = { readiness };
          throw readinessError;
        }

        let created = 0;
        for (const {
          employee,
          employeeUserId,
          existingRecord,
          reviewerId,
          supportingReviewerIds,
        } of candidates) {
          let recordId = existingRecord?._id;
          if (!existingRecord) {
            const recordResult = await AppraisalRecord.updateOne(
              { cycleId: cycle._id, employeeId: employee._id },
              {
                $setOnInsert: {
                  cycleId: cycle._id,
                  employeeId: employee._id,
                  employeeSnapshot: {
                    department: employee.department || '',
                    departmentId: employee.departmentId || null,
                    designation: employee.designation || '',
                    employmentType: employee.employmentType || '',
                  },
                  currentStage: 'Self Assessment',
                  status: 'Draft',
                  assignedTeamLeadId: reviewerId,
                  supportingReviewerIds,
                  nextResponsibleOwner: employeeUserId,
                  dueDate: cycle.selfAssessmentDeadline,
                  companyId: cycle.companyId || employee.companyId || null,
                  version: 1,
                },
              },
              { upsert: true, session },
            );
            if (recordResult.upsertedCount) {
              created += 1;
              recordId = recordResult.upsertedId;
            } else {
              const existing = await AppraisalRecord.findOne({
                cycleId: cycle._id,
                employeeId: employee._id,
              }).select('_id').session(session).lean();
              recordId = existing?._id;
            }
          } else if (cycle.status !== 'Active') {
            await AppraisalRecord.updateOne(
              { _id: existingRecord._id, cycleId: cycle._id },
              { $set: { assignedTeamLeadId: reviewerId, supportingReviewerIds } },
              { session },
            );
          }
          if (recordId) {
            const notificationRecord = {
              _id: recordId,
              cycleId: cycle._id,
              companyId: cycle.companyId || employee.companyId || null,
            };
            const employeeNotification = await notify(
              req,
              employeeUserId,
              'APPRAISAL_ASSIGNED',
              'Appraisal assigned',
              'A new appraisal is ready for your self-assessment.',
              notificationRecord,
              session,
            );
            const reviewerNotification = await notify(
              req,
              reviewerId,
              'APPRAISAL_TEAM_LEAD_ASSIGNMENT',
              'Appraisal review assignment',
              'You have been assigned as the Team Lead reviewer for an appraisal.',
              notificationRecord,
              session,
            );
            if (employeeNotification) activationNotifications.push(employeeNotification);
            if (reviewerNotification) activationNotifications.push(reviewerNotification);
          }
        }

        const oldValue = cycle.toObject();
        if (cycle.status !== 'Active') {
          cycle.status = 'Active';
          cycle.activatedBy = getActorId(req);
          cycle.activatedAt = new Date();
          cycle.version += 1;
          await cycle.save({ session });
        }
        const totalRecords = await AppraisalRecord.countDocuments({ cycleId: cycle._id }).session(session);
        const newValue = cycle.toObject();
        activationChanged = oldValue.status !== 'Active' || created > 0;
        if (cycle.status === 'Active' && (oldValue.status !== 'Active' || created > 0)) {
          await audit(req, cycle, 'ACTIVATE', oldValue, newValue, {
            eligibleEmployees: eligibleEmployees.length,
            createdRecords: created,
            skippedRecords: eligibleEmployees.length - created,
            validReviewerAssignments: readiness.validReviewerAssignments,
            failedRecords: 0,
          }, session);
        }
        result = {
          cycle,
          eligibleEmployees: eligibleEmployees.length,
          createdRecords: created,
          skippedRecords: eligibleEmployees.length - created,
          failedRecords: 0,
          validReviewerAssignments: readiness.validReviewerAssignments,
          readiness,
          totalRecords,
        };
      });
    } finally {
      await session.endSession();
    }
    for (const notification of activationNotifications) emitNotificationOnce(notification);
    if (activationChanged) {
      const activeRecords = await AppraisalRecord.find({ cycleId })
        .select('_id cycleId employeeId assignedTeamLeadId status currentStage version')
        .lean();
      const employeeIds = activeRecords.map((record) => record.employeeId);
      const employees = await Employee.find({ _id: { $in: employeeIds } })
        .select('_id userID userId user email')
        .lean();
      const linkedUserIds = employees.flatMap((employee) => [
        employee.userID,
        employee.userId,
        employee.user,
      ]).filter(Boolean);
      const employeeEmails = employees.map((employee) => employee.email).filter(Boolean);
      const linkedUsers = await User.find(await excludeArchivedEmployeeUsers({
        $or: [
          { _id: { $in: linkedUserIds } },
          { email: { $in: employeeEmails } },
        ],
      })).select('_id email').lean();
      const linkedUsersById = new Map(linkedUsers.map((user) => [String(user._id), user]));
      const linkedUsersByEmail = new Map(
        linkedUsers.map((user) => [String(user.email || '').toLowerCase(), user]),
      );
      const employeeUsers = new Map(employees.map((employee) => [
        String(employee._id),
        linkedUsersByEmail.get(String(employee.email || '').toLowerCase())?._id
          || [employee.userID, employee.userId, employee.user]
            .filter(Boolean)
            .map((userId) => linkedUsersById.get(String(userId))?._id)
            .find(Boolean)
          || null,
      ]));
      for (const record of activeRecords) {
        emitAppraisalEvent('appraisal.cycle.activated', record, [
          employeeUsers.get(String(record.employeeId)),
          record.assignedTeamLeadId,
        ]);
      }
    }
    res.json({ success: true, data: result });
  } catch (err) {
    if (err.details?.readiness) {
      return res.status(err.statusCode || 422).json({
        success: false,
        message: err.message,
        errorCode: err.errorCode,
        details: err.details,
      });
    }
    next(err);
  }
};

exports.listRecords = async (req, res, next) => {
  try {
    const { page, limit, skip } = paginate(req);
    const role = getRequestRole(req);
    const scope = getCompanyScope(req);
    if (req.query.status) scope.status = req.query.status;
    if (req.query.cycleId) scope.cycleId = req.query.cycleId;
    if (role === 'teamlead') {
      const employee = await resolveEmployeeForUser(req);
      scope.$or = [
        { assignedTeamLeadId: getActorId(req) },
        ...(employee ? [{ employeeId: employee._id }] : []),
      ];
    }
    if (role === 'employee') {
      const employee = await resolveEmployeeForUser(req);
      if (!employee) return res.json({ success: true, data: { items: [], pagination: { page, limit, total: 0, pages: 0 } } });
      scope.employeeId = employee._id;
    }
    const [total, items] = await Promise.all([
      AppraisalRecord.countDocuments(scope),
      AppraisalRecord.find(scope).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    const publicItems = await recordPageResponse(req, items);
    res.json({ success: true, data: { items: publicItems, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } });
  } catch (err) { next(err); }
};

exports.getRecord = async (req, res, next) => {
  try {
    const record = await getRecordAccess(req, req.params.id);
    const data = await recordResponse(req, record);
    const role = getRequestRole(req);
    const employee = role === 'teamlead' ? await resolveEmployeeForUser(req) : null;
    const isTeamLeadOwner = Boolean(employee && String(record.employeeId) === String(employee._id));
    if (['hr', 'admin'].includes(role) || (role === 'teamlead' && !isTeamLeadOwner)) {
      const reviews = await AppraisalPerformanceReview.find({ appraisalRecordId: record._id })
        .sort({ createdAt: 1 })
        .lean();
      data.reviews = role === 'teamlead'
        ? reviews.filter((review) => review.reviewType === 'Team Lead')
        : reviews;
    }
    if (role === 'admin') {
      data.approvalHistory = await AppraisalApproval.find({ appraisalRecordId: record._id })
        .sort({ createdAt: 1 })
        .lean();
    }
    res.json({ success: true, data });
  } catch (err) { next(err); }
};

exports.saveSelfAssessment = async (req, res, next) => {
  try {
    if (!['employee', 'teamlead'].includes(getRequestRole(req))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    if (!['Draft', 'Returned'].includes(record.status) || record.currentStage !== 'Self Assessment') {
      throw error('Self-assessment is not editable in the current stage', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    assertDeadlineOpen(cycle, 'selfAssessmentDeadline');

    const latestAssessment = await AppraisalSelfAssessment.findOne({ appraisalRecordId: record._id }).sort({ version: -1 });
    let assessment = latestAssessment?.status === 'Submitted' ? null : latestAssessment;
    const draft = req.body.draft !== false;
    const payload = {
      achievements: req.body.achievements,
      completedProjects: req.body.completedTasks ?? req.body.completedProjects,
      majorContributions: req.body.contributions ?? req.body.majorContributions,
      goalsAchieved: req.body.goalsAchieved,
      skillsLearned: req.body.skillsLearned,
      trainingCompleted: req.body.trainingCompleted,
      strengths: req.body.strengths,
      improvementAreas: req.body.improvements ?? req.body.improvementAreas,
      challenges: req.body.challenges,
      futureGoals: req.body.futureGoals,
      employeeComments: req.body.comments ?? req.body.employeeComments,
      evidenceReferences: req.body.evidenceReferences,
      criteriaRatings: req.body.criteriaRatings,
    };
    const assessmentFields = Object.fromEntries(
      Object.entries(payload).filter(([, value]) => value !== undefined),
    );
    if (draft) {
      if (!assessment) {
        assessment = await AppraisalSelfAssessment.create({
          appraisalRecordId: record._id,
          employeeId: record.employeeId,
          version: (latestAssessment?.version || 0) + 1,
          ...editableAssessmentFields(latestAssessment),
          ...assessmentFields,
          status: 'Draft',
        });
      } else {
        assessment.version += 1;
        Object.assign(assessment, assessmentFields, { status: 'Draft' });
        await assessment.save();
      }
      record.status = 'Draft';
      record.dueDate = cycle.selfAssessmentDeadline;
      record.version += 1;
      await record.save();
      await audit(req, record, 'SELF_ASSESSMENT_DRAFT', null, { assessmentId: assessment._id });
      return res.json({ success: true, data: await recordResponse(req, record) });
    }

    const criteria = cycle.evaluationTemplate?.criteria?.length ? cycle.evaluationTemplate.criteria : DEFAULT_CRITERIA;
    const submittedRatings = req.body.criteriaRatings ?? latestAssessment?.criteriaRatings;
    const score = calculateWeightedScore(criteria, submittedRatings);
    const previous = latestAssessment?.toObject ? latestAssessment.toObject() : null;
    const submitted = await AppraisalSelfAssessment.create({
      appraisalRecordId: record._id,
      employeeId: record.employeeId,
      ...editableAssessmentFields(latestAssessment),
      ...assessmentFields,
      weightedScore: score,
      status: 'Submitted',
      submittedAt: new Date(),
      version: (latestAssessment?.version || 0) + 1,
    });
    const oldRecord = record.toObject();
    record.selfAssessmentId = submitted._id;
    record.currentStage = 'Team Lead Review';
    record.status = 'Submitted';
    record.nextResponsibleOwner = record.assignedTeamLeadId;
    record.dueDate = cycle.teamLeadReviewDeadline;
    record.returnedStage = null;
    record.returnReason = null;
    record.version += 1;
    await record.save();
    await audit(req, record, 'SELF_ASSESSMENT_SUBMIT', oldRecord, record.toObject(), { previousAssessment: previous?._id });
    await notify(req, record.assignedTeamLeadId, 'APPRAISAL_TEAM_LEAD_REVIEW_PENDING', 'Appraisal review pending', 'A submitted appraisal is ready for your review.', record);
    emitAppraisalEvent('appraisal.self.submitted', record, [record.assignedTeamLeadId]);
    res.status(201).json({
      success: true,
      data: await recordResponse(req, record),
    });
  } catch (err) { next(err); }
};

exports.teamLeadReview = async (req, res, next) => {
  try {
    if (getRequestRole(req) !== 'teamlead') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'Team Lead Review' || record.status !== 'Submitted') {
      throw error('Appraisal is not waiting for Team Lead review', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    assertDeadlineOpen(cycle, 'teamLeadReviewDeadline');
    const criteria = cycle?.evaluationTemplate?.criteria?.length ? cycle.evaluationTemplate.criteria : DEFAULT_CRITERIA;
    const score = calculateWeightedScore(criteria, req.body.criteriaRatings);
    const review = await AppraisalPerformanceReview.create({
      appraisalRecordId: record._id,
      reviewerId: getActorId(req),
      reviewerRole: 'Team Lead',
      reviewType: 'Team Lead',
      ...req.body,
      draft: undefined,
      weightedScore: score,
      status: 'Submitted',
      submittedAt: new Date(),
    });
    const oldRecord = record.toObject();
    record.teamLeadReviewId = review._id;
    record.currentStage = 'HR Review';
    record.status = 'Pending review';
    record.nextResponsibleOwner = null;
    record.dueDate = cycle.hrReviewDeadline;
    record.version += 1;
    await record.save();
    await audit(req, record, 'TEAM_LEAD_REVIEW', oldRecord, record.toObject());
    const hrUsers = await findUsersInCompanyByRole('hr', record.companyId);
    for (const hrUser of hrUsers) {
      await notify(req, hrUser._id, 'APPRAISAL_HR_REVIEW_PENDING', 'Appraisal HR review pending', 'A Team Lead review is ready for HR review.', record);
    }
    emitAppraisalEvent('appraisal.tl.reviewed', record, hrUsers.map((user) => user._id));
    res.status(201).json({ success: true, data: { record, review } });
  } catch (err) { next(err); }
};

exports.returnForCorrection = async (req, res, next) => {
  try {
    const role = getRequestRole(req);
    if (!['teamlead', 'hr', 'admin'].includes(role)) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const record = await getRecordAccess(req, req.params.id);
    if (req.body.version !== record.version) {
      throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    }
    const allowedStage = role === 'teamlead'
      ? record.currentStage === 'Team Lead Review' && record.status === 'Submitted'
      : role === 'hr'
        ? record.currentStage === 'HR Review' && record.status === 'Pending review'
        : record.currentStage === 'Admin Decision' && record.status === 'Review completed';
    if (!allowedStage) {
      throw error('Appraisal cannot be returned by this role at its current stage', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    const deadlineField = role === 'teamlead'
      ? 'teamLeadReviewDeadline'
      : role === 'hr' ? 'hrReviewDeadline' : 'adminApprovalDeadline';
    assertDeadlineOpen(cycle, deadlineField);
    assertDeadlineOpen(cycle, 'selfAssessmentDeadline');
    const employee = await Employee.findById(record.employeeId).select('userID userId user').lean();
    const employeeUserId = employee?.userID || employee?.userId || employee?.user;
    const oldRecord = record.toObject();
    record.status = 'Returned';
    record.currentStage = 'Self Assessment';
    record.returnedStage = oldRecord.currentStage;
    record.returnReason = req.body.reason;
    record.returnedBy = getActorId(req);
    record.returnedAt = new Date();
    record.nextResponsibleOwner = employeeUserId || null;
    record.dueDate = cycle?.selfAssessmentDeadline || null;
    record.version += 1;
    await record.save();
    await audit(req, record, 'RETURN_FOR_CORRECTION', oldRecord, record.toObject(), { reason: req.body.reason });
    await notify(req, employeeUserId, 'APPRAISAL_RETURNED', 'Appraisal returned for revision', 'Your appraisal was returned for revision.', record);
    emitAppraisalEvent('appraisal.returned', record, [employeeUserId]);
    res.json({ success: true, data: record });
  } catch (err) { next(err); }
};

exports.hrReview = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'hr') {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'HR Review' || record.status !== 'Pending review') {
      throw error('Appraisal is not waiting for HR review', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    assertDeadlineOpen(cycle, 'hrReviewDeadline');
    const criteria = cycle?.evaluationTemplate?.criteria?.length ? cycle.evaluationTemplate.criteria : DEFAULT_CRITERIA;
    const score = calculateWeightedScore(criteria, req.body.criteriaRatings);
    const review = await AppraisalPerformanceReview.create({
      appraisalRecordId: record._id,
      reviewerId: getActorId(req),
      reviewerRole: 'HR',
      reviewType: 'HR',
      ...req.body,
      weightedScore: score,
      status: 'Submitted',
      submittedAt: new Date(),
    });
    const oldRecord = record.toObject();
    record.hrReviewId = review._id;
    record.currentStage = 'Admin Decision';
    record.status = 'Review completed';
    record.finalScore = score;
    record.nextResponsibleOwner = null;
    record.dueDate = cycle.adminApprovalDeadline;
    record.version += 1;
    await record.save();
    await audit(req, record, 'HR_REVIEW', oldRecord, record.toObject());
    const admins = await findUsersInCompanyByRole('admin', record.companyId);
    for (const admin of admins) await notify(req, admin._id, 'APPRAISAL_ADMIN_APPROVAL_PENDING', 'Appraisal approval pending', 'An HR-reviewed appraisal is ready for final decision.', record);
    emitAppraisalEvent('appraisal.hr.reviewed', record, admins.map((user) => user._id));
    res.status(201).json({ success: true, data: { record, review } });
  } catch (err) { next(err); }
};

exports.adminDecision = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'admin') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'Admin Decision' || record.status !== 'Review completed') {
      throw error('Appraisal is not waiting for Admin decision', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    assertDeadlineOpen(cycle, 'adminApprovalDeadline');
    if (req.body.decision === 'Returned') assertDeadlineOpen(cycle, 'selfAssessmentDeadline');
    const employee = await Employee.findById(record.employeeId).select('userID userId user').lean();
    const employeeUserId = employee?.userID || employee?.userId || employee?.user || null;

    const approval = await AppraisalApproval.create({
      appraisalRecordId: record._id,
      approverId: getActorId(req),
      decision: req.body.decision,
      reason: req.body.reason,
      rejectionReason: req.body.decision === 'Rejected' ? req.body.reason : '',
      approvalStatus: req.body.decision,
      approvedAt: new Date(),
    });

    const oldRecord = record.toObject();
    record.approvalId = approval._id;
    record.decision = req.body.decision;
    if (req.body.decision === 'Approved') {
      record.status = 'Approved';
      record.currentStage = 'Publication';
      record.nextResponsibleOwner = null;
    } else if (req.body.decision === 'Returned') {
      record.status = 'Returned';
      record.currentStage = 'Self Assessment';
      record.returnedStage = oldRecord.currentStage;
      record.returnReason = req.body.reason;
      record.returnedBy = getActorId(req);
      record.returnedAt = new Date();
      record.nextResponsibleOwner = employeeUserId;
      record.dueDate = cycle.selfAssessmentDeadline;
    } else {
      record.status = 'Rejected';
      record.returnReason = req.body.reason;
    }
    record.version += 1;
    await record.save();

    await audit(req, record, `ADMIN_${req.body.decision.toUpperCase()}`, oldRecord, record.toObject(), { reason: req.body.reason });
    if (req.body.decision === 'Returned') {
      await notify(req, employeeUserId, 'APPRAISAL_RETURNED', 'Appraisal returned for revision', 'Your appraisal was returned for revision.', record);
      emitAppraisalEvent('appraisal.returned', record, [employeeUserId]);
    } else if (req.body.decision === 'Approved') {
      const hrUsers = await findUsersInCompanyByRole('hr', record.companyId);
      await notify(req, employeeUserId, 'APPRAISAL_FINAL_APPROVED', 'Appraisal approved', 'Your appraisal has received final approval and will be published by HR or Admin.', record);
      emitAppraisalEvent('appraisal.approved', record, hrUsers.map((user) => user._id));
    }
    res.status(201).json({ success: true, data: { record, approval } });
  } catch (err) { next(err); }
};

exports.publish = async (req, res, next) => {
  try {
    const role = normalizeRole(req.user.role);
    if (!['admin', 'hr'].includes(role)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.status !== 'Approved' || record.currentStage !== 'Publication') {
      throw error('Only approved appraisals can be published', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    assertDeadlineOpen(cycle, 'publicationDeadline');
    const oldRecord = record.toObject();
    record.status = 'Published';
    record.currentStage = 'Acknowledgement';
    record.publishedAt = new Date();
    record.dueDate = cycle.publicationDeadline;
    record.version += 1;
    await record.save();
    await audit(req, record, 'PUBLISH', oldRecord, record.toObject());
    const employee = await Employee.findById(record.employeeId).lean();
    await notify(req, employee?.userID || employee?.userId || employee?.user, 'APPRAISAL_PUBLISHED', 'Appraisal result published', 'Your appraisal result is available for acknowledgement.', record);
    emitAppraisalEvent('appraisal.published', record, [employee?.userID || employee?.userId || employee?.user]);
    res.json({ success: true, data: record });
  } catch (err) { next(err); }
};

exports.acknowledge = async (req, res, next) => {
  try {
    if (!['employee', 'teamlead'].includes(getRequestRole(req))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.status !== 'Published' || record.currentStage !== 'Acknowledgement') {
      throw error('This appraisal is not available for acknowledgement', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const oldRecord = record.toObject();
    record.status = 'Acknowledged';
    record.acknowledgedAt = new Date();
    record.employeeResponse = req.body.response || '';
    record.version += 1;
    await record.save();
    await audit(req, record, 'ACKNOWLEDGE', oldRecord, record.toObject());
    const hrUsers = await findUsersInCompanyByRole('hr', record.companyId);
    const admins = await findUsersInCompanyByRole('admin', record.companyId);
    for (const user of [...hrUsers, ...admins]) {
      await notify(req, user._id, 'APPRAISAL_ACKNOWLEDGED', 'Appraisal acknowledged', 'An employee has acknowledged their published appraisal.', record);
    }
    emitAppraisalEvent('appraisal.acknowledged', record, [
      record.assignedTeamLeadId,
      ...hrUsers.map((user) => user._id),
      ...admins.map((user) => user._id),
    ]);
    res.json({ success: true, data: record });
  } catch (err) { next(err); }
};

exports.history = async (req, res, next) => {
  try {
    const role = getRequestRole(req);
    if (!mongoose.isValidObjectId(req.params.employeeId)) throw error('Employee not found', 404, 'EMPLOYEE_NOT_FOUND');
    if (role === 'employee') {
      const employee = await resolveEmployeeForUser(req);
      if (!employee || String(employee._id) !== String(req.params.employeeId)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    } else if (!['admin', 'hr', 'teamlead'].includes(role)) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const { page, limit, skip } = paginate(req);
    const query = { employeeId: req.params.employeeId, ...getCompanyScope(req) };
    if (role === 'teamlead') {
      const employee = await resolveEmployeeForUser(req);
      if (employee && String(employee._id) === String(req.params.employeeId)) {
        query.employeeId = employee._id;
      } else {
        query.assignedTeamLeadId = getActorId(req);
        if (!await AppraisalRecord.exists(query)) {
          throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
        }
      }
    }
    const [total, items] = await Promise.all([
      AppraisalRecord.countDocuments(query),
      AppraisalRecord.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    const publicItems = await recordPageResponse(req, items);
    res.json({ success: true, data: { items: publicItems, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } });
  } catch (err) { next(err); }
};

exports.reports = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const { page, limit, skip } = paginate(req);
    const match = getCompanyScope(req);
    if (req.query.cycleId) {
      if (!mongoose.isValidObjectId(req.query.cycleId)) throw error('Invalid cycle ID');
      match.cycleId = new mongoose.Types.ObjectId(req.query.cycleId);
    }
    if (req.query.status) match.status = req.query.status;
    if (req.query.employeeId) {
      if (!mongoose.isValidObjectId(req.query.employeeId)) throw error('Invalid employee ID');
      match.employeeId = new mongoose.Types.ObjectId(req.query.employeeId);
    }
    const [total, items] = await Promise.all([
      AppraisalRecord.countDocuments(match),
      AppraisalRecord.aggregate([
        { $match: match },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: {
            from: 'employees',
            let: { employeeId: '$employeeId' },
            pipeline: [
              { $match: { $expr: { $eq: ['$_id', '$$employeeId'] } } },
              { $match: { isDeleted: { $ne: true } } },
            ],
            as: 'employee',
          },
        },
        { $project: {
          cycleId: 1, employeeId: 1, status: 1, currentStage: 1, finalScore: 1,
          dueDate: 1, publishedAt: 1, acknowledgedAt: 1,
          department: { $arrayElemAt: ['$employee.department', 0] },
          designation: { $arrayElemAt: ['$employee.designation', 0] },
        } },
      ]),
    ]);
    const [summary = {}] = await AppraisalRecord.aggregate([
      { $match: match },
      {
        $facet: {
          departmentBreakdown: [
            { $group: { _id: { $ifNull: ['$employeeSnapshot.department', 'Unassigned'] }, count: { $sum: 1 } } },
            { $sort: { count: -1, _id: 1 } },
          ],
          ratingDistribution: [
            { $match: { finalScore: { $ne: null } } },
            {
              $bucket: {
                groupBy: '$finalScore',
                boundaries: [0, 20, 40, 60, 80, 100.01],
                default: 'unrated',
                output: { count: { $sum: 1 } },
              },
            },
          ],
          cycleProgress: [
            {
              $group: {
                _id: '$cycleId',
                total: { $sum: 1 },
                completed: {
                  $sum: { $cond: [{ $in: ['$status', ['Approved', 'Published', 'Acknowledged']] }, 1, 0] },
                },
              },
            },
            { $sort: { _id: 1 } },
          ],
          recommendationSummary: [
            {
              $lookup: {
                from: AppraisalSalaryRevision.collection.name,
                localField: '_id',
                foreignField: 'appraisalRecordId',
                as: 'recommendations',
              },
            },
            { $unwind: '$recommendations' },
            {
              $group: {
                _id: {
                  recommendationStatus: '$recommendations.recommendationStatus',
                  approvalStatus: '$recommendations.approvalStatus',
                },
                count: { $sum: 1 },
              },
            },
            { $sort: { '_id.recommendationStatus': 1, '_id.approvalStatus': 1 } },
          ],
        },
      },
    ]);
    res.json({
      success: true,
      data: {
        items,
        summary: {
          departmentBreakdown: summary.departmentBreakdown || [],
          ratingDistribution: summary.ratingDistribution || [],
          cycleProgress: summary.cycleProgress || [],
          recommendationSummary: summary.recommendationSummary || [],
        },
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      },
    });
  } catch (err) { next(err); }
};

const csvCell = (value) => {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[\t\r ]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
};

exports.exportReports = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const match = getCompanyScope(req);
    if (req.query.cycleId) {
      if (!mongoose.isValidObjectId(req.query.cycleId)) throw error('Invalid cycle ID');
      match.cycleId = new mongoose.Types.ObjectId(req.query.cycleId);
    }
    if (req.query.status) match.status = req.query.status;
    if (req.query.employeeId) {
      if (!mongoose.isValidObjectId(req.query.employeeId)) throw error('Invalid employee ID');
      match.employeeId = new mongoose.Types.ObjectId(req.query.employeeId);
    }
    const cursor = AppraisalRecord.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      {
        $lookup: {
          from: 'employees',
          localField: 'employeeId',
          foreignField: '_id',
          as: 'employee',
        },
      },
      {
        $project: {
          appraisalRecordId: { $toString: '$_id' },
          cycleId: { $toString: '$cycleId' },
          employeeId: { $toString: '$employeeId' },
          employeeCode: { $ifNull: [{ $arrayElemAt: ['$employee.employeeID', 0] }, ''] },
          employeeName: {
            $ifNull: [
              { $arrayElemAt: ['$employee.name', 0] },
              {
                $concat: [
                  { $ifNull: [{ $arrayElemAt: ['$employee.firstName', 0] }, ''] },
                  ' ',
                  { $ifNull: [{ $arrayElemAt: ['$employee.lastName', 0] }, ''] },
                ],
              },
            ],
          },
          department: { $ifNull: ['$employeeSnapshot.department', ''] },
          designation: { $ifNull: ['$employeeSnapshot.designation', ''] },
          status: 1,
          currentStage: 1,
          finalScore: 1,
          dueDate: 1,
          publishedAt: 1,
          acknowledgedAt: 1,
        },
      },
    ]).cursor({ batchSize: 500 });
    const columns = [
      'appraisalRecordId', 'cycleId', 'employeeId', 'employeeCode', 'employeeName',
      'department', 'designation', 'status', 'currentStage', 'finalScore',
      'dueDate', 'publishedAt', 'acknowledgedAt',
    ];
    res.type('text/csv');
    res.attachment('appraisal-report.csv');
    res.write(`${columns.map(csvCell).join(',')}\r\n`);
    let row = await cursor.next();
    while (row) {
      const line = `${columns.map((column) => csvCell(row[column])).join(',')}\r\n`;
      if (!res.write(line)) await new Promise((resolve) => res.once('drain', resolve));
      row = await cursor.next();
    }
    res.end();
  } catch (err) { next(err); }
};

exports.auditHistory = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const { page, limit, skip } = paginate(req);
    const query = { module: 'APPRAISAL', ...getCompanyScope(req) };
    if (req.query.entityId) query.entityId = String(req.query.entityId);
    if (req.query.action) query.action = String(req.query.action).toUpperCase();
    if (req.query.from || req.query.to) {
      query.timestamp = {};
      if (req.query.from) {
        query.timestamp.$gte = new Date(req.query.from);
        if (Number.isNaN(query.timestamp.$gte.getTime())) throw error('Invalid from date');
      }
      if (req.query.to) {
        query.timestamp.$lte = new Date(req.query.to);
        if (Number.isNaN(query.timestamp.$lte.getTime())) throw error('Invalid to date');
      }
      if (query.timestamp.$gte && query.timestamp.$lte
          && query.timestamp.$gte > query.timestamp.$lte) throw error('From date must precede to date');
    }
    if (req.query.actorId) {
      if (!mongoose.isValidObjectId(req.query.actorId)) throw error('Invalid actor ID');
      query.actorId = req.query.actorId;
    }
    const [total, items] = await Promise.all([
      AuditLog.countDocuments(query),
      AuditLog.find(query)
        .select('actorId actorName actorRole timestamp action actionType entityId entityType description oldValues newValues metadata')
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);
    res.json({
      success: true,
      data: {
        items,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      },
    });
  } catch (err) { next(err); }
};

exports.recommendIncrement = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'hr') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'Admin Decision' || record.status !== 'Review completed') {
      throw error('Increment recommendations are available after HR review and before Admin decision', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);
    assertDeadlineOpen(cycle, 'adminApprovalDeadline');
    const effectiveDate = new Date(req.body.effectiveDate);
    if (effectiveDate.getTime() < Date.now()) {
      throw error('Effective date must be in the future', 422, 'APPRAISAL_INVALID_EFFECTIVE_DATE');
    }
    const recommendation = await AppraisalSalaryRevision.create({
      employeeId: record.employeeId,
      appraisalRecordId: record._id,
      proposedSalary: req.body.proposedIncrement?.proposedSalary ?? null,
      incrementAmount: req.body.proposedIncrement?.incrementAmount ?? null,
      incrementPercentage: req.body.proposedIncrement?.incrementPercentage ?? null,
      promotionTitle: req.body.promotion?.title || '',
      effectiveDate,
      recommendationStatus: 'Recommended',
      approvalStatus: 'Pending',
      reason: req.body.reason,
      createdBy: getActorId(req),
    });
    await audit(
      req,
      record,
      'INCREMENT_RECOMMENDATION',
      null,
      { recommendationId: recommendation._id, approvalStatus: recommendation.approvalStatus },
      { reason: req.body.reason },
    );
    res.status(201).json({
      success: true,
      data: {
        recommendationId: String(recommendation._id),
        appraisalRecordId: String(record._id),
        recommendationStatus: recommendation.recommendationStatus,
        approvalStatus: recommendation.approvalStatus,
        effectiveDate: recommendation.effectiveDate,
      },
    });
  } catch (err) { next(err); }
};

exports.decideIncrement = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'admin') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw error('Increment recommendation not found', 404, 'APPRAISAL_RECOMMENDATION_NOT_FOUND');
    }
    const recommendation = await AppraisalSalaryRevision.findById(req.params.id);
    if (!recommendation) {
      throw error('Increment recommendation not found', 404, 'APPRAISAL_RECOMMENDATION_NOT_FOUND');
    }
    const record = await getRecordAccess(req, recommendation.appraisalRecordId);
    if (recommendation.approvalStatus !== 'Pending'
        || recommendation.recommendationStatus !== 'Recommended') {
      throw error('This recommendation has already been decided', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    recommendation.approvalStatus = req.body.decision;
    recommendation.decisionBy = getActorId(req);
    recommendation.decisionAt = new Date();
    recommendation.decisionReason = req.body.reason;
    if (req.body.decision === 'Approved') recommendation.approvedBy = getActorId(req);
    await recommendation.save();
    await audit(
      req,
      record,
      `INCREMENT_${req.body.decision.toUpperCase()}`,
      { recommendationId: recommendation._id, approvalStatus: 'Pending' },
      { recommendationId: recommendation._id, approvalStatus: recommendation.approvalStatus },
      { reason: req.body.reason },
    );
    res.json({ success: true, data: recommendation });
  } catch (err) { next(err); }
};

exports.increments = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const { page, limit, skip } = paginate(req);
    const recordFilter = { ...getCompanyScope(req) };
    if (req.query.cycleId) {
      if (!mongoose.isValidObjectId(req.query.cycleId)) throw error('Invalid cycle ID');
      recordFilter.cycleId = req.query.cycleId;
    }
    const recordIds = await AppraisalRecord.find(recordFilter).distinct('_id');
    const query = { appraisalRecordId: { $in: recordIds } };
    if (req.query.status) query.approvalStatus = req.query.status;
    const [total, items] = await Promise.all([
      AppraisalSalaryRevision.countDocuments(query),
      AppraisalSalaryRevision.find(query)
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);
    const isAdmin = normalizeRole(req.user.role) === 'admin';
    const safeItems = items.map((item) => {
      if (isAdmin) return item;
      const { previousSalarySnapshot, proposedSalary, revisedSalary, incrementAmount, incrementPercentage, ...summary } = item;
      return summary;
    });
    res.json({
      success: true,
      data: {
        items: safeItems,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      },
    });
  } catch (err) { next(err); }
};

exports.reassignReviewer = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (!['Self Assessment', 'Team Lead Review'].includes(record.currentStage)
        || !['Draft', 'Submitted'].includes(record.status)) {
      throw error('Reviewer reassignment is locked after Team Lead review starts', 409, 'APPRAISAL_CYCLE_LOCKED');
    }
    if (req.body.replacementTeamLeadId === String(record.assignedTeamLeadId)) throw error('Replacement reviewer must differ from original reviewer');
    await validateCycleReferences(record.companyId, {
      eligibleEmployees: [record.employeeId],
      reviewerAssignments: [{
        employeeId: record.employeeId,
        teamLeadId: req.body.replacementTeamLeadId,
      }],
    });
    const oldValue = { assignedTeamLeadId: record.assignedTeamLeadId };
    record.assignedTeamLeadId = req.body.replacementTeamLeadId;
    if (record.currentStage === 'Team Lead Review') {
      record.nextResponsibleOwner = req.body.replacementTeamLeadId;
    }
    record.version += 1;
    await record.save();
    await audit(req, record, 'REASSIGN_REVIEWER', oldValue, { assignedTeamLeadId: record.assignedTeamLeadId }, { reason: req.body.reason });
    await notify(req, record.assignedTeamLeadId, 'APPRAISAL_REASSIGNED', 'Appraisal reassigned', 'An appraisal review has been reassigned to you.', record);
    emitAppraisalEvent('appraisal.reassigned', record, [record.assignedTeamLeadId]);
    res.json({ success: true, data: record });
  } catch (err) { handleAppraisalValidationError(err, res, next); }
};

exports.listGoals = async (req, res, next) => {
  try {
    await getRecordAccess(req, req.params.id);
    const goals = await AppraisalGoal.find({ appraisalRecordId: req.params.id }).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: goals });
  } catch (err) { next(err); }
};

exports.createGoal = async (req, res, next) => {
  try {
    const record = await getRecordAccess(req, req.params.id);
    const role = getRequestRole(req);
    if (!['admin', 'hr', 'teamlead', 'employee'].includes(role)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const isOwner = role === 'employee'
      || (role === 'teamlead' && String(record.employeeId) === String((await resolveEmployeeForUser(req))?._id));
    const canEditAtStage = isOwner
      ? record.currentStage === 'Self Assessment' && ['Draft', 'Returned'].includes(record.status)
      : role === 'teamlead'
        ? record.currentStage === 'Team Lead Review' && record.status === 'Submitted'
        : role === 'hr'
          ? record.currentStage === 'HR Review' && record.status === 'Pending review'
          : role === 'admin' && !['Published', 'Acknowledged', 'Rejected'].includes(record.status);
    if (!canEditAtStage) {
      throw error('Goals cannot be changed in the current workflow stage', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const goal = await AppraisalGoal.create({
      appraisalRecordId: record._id,
      title: req.body.title,
      description: req.body.description || '',
      metric: req.body.metric || '',
      targetDate: req.body.targetDate ? new Date(req.body.targetDate) : null,
      progress: req.body.progress || 0,
      status: req.body.status || 'Not Started',
      createdBy: getActorId(req),
      updatedBy: getActorId(req),
    });
    await audit(req, record, 'GOAL_CREATE', null, goal.toObject(), { goalId: goal._id });
    res.status(201).json({ success: true, data: goal });
  } catch (err) { next(err); }
};

exports.extendDeadline = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404);
    if (['Completed', 'Archived', 'Cancelled'].includes(cycle.status)) {
      throw error('Deadlines cannot be changed after cycle completion', 409, 'APPRAISAL_CYCLE_LOCKED');
    }
    const newDeadline = new Date(req.body.newDeadline);
    if (newDeadline.getTime() <= Date.now()) {
      throw error('The extended deadline must be in the future', 422, 'APPRAISAL_INVALID_DEADLINE');
    }
    const oldValue = { [req.body.deadlineField]: cycle[req.body.deadlineField] };
    cycle[req.body.deadlineField] = newDeadline;
    validateCycle(cycle.toObject());
    cycle.version += 1;
    await cycle.save();
    const stageByDeadline = {
      selfAssessmentDeadline: 'Self Assessment',
      teamLeadReviewDeadline: 'Team Lead Review',
      hrReviewDeadline: 'HR Review',
      adminApprovalDeadline: 'Admin Decision',
      publicationDeadline: 'Publication',
    };
    await AppraisalRecord.updateMany({
      cycleId: cycle._id,
      currentStage: stageByDeadline[req.body.deadlineField],
      status: { $nin: ['Published', 'Acknowledged', 'Rejected'] },
    }, { $set: { dueDate: newDeadline }, $inc: { version: 1 } });
    await audit(req, cycle, 'DEADLINE_EXTEND', oldValue, { [req.body.deadlineField]: cycle[req.body.deadlineField] }, { reason: req.body.reason });
    res.json({ success: true, data: cycle });
  } catch (err) { next(err); }
};
