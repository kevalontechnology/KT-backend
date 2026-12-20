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
const { getTeamLeadForUser, getTeamLeadForEmployee } = require('../utils/teamLeadLookup');
const { emitScopedEventOnce } = require('../utils/notificationSocket');
const {
  DEFAULT_CRITERIA,
  error,
  normalizeRole,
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
  const role = normalizeRole(req.user.role);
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
  if (role === 'employee' && !['Published', 'Acknowledged'].includes(record.status)) {
    delete result.finalScore;
  }
  if (role === 'teamlead') {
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
  const ownsRecord = role === 'employee'
    || (role === 'teamlead' && String(recordObject.assignedTeamLeadId) === String(getActorId(req)));
  const allowedActions = [];
  if (role === 'employee' && ownsRecord && recordObject.currentStage === 'Self Assessment'
      && ['Draft', 'Returned'].includes(recordObject.status)) {
    allowedActions.push('saveSelfAssessment', 'submitSelfAssessment');
  }
  if (role === 'teamlead' && ownsRecord && recordObject.currentStage === 'Team Lead Review') {
    allowedActions.push('submitTeamLeadReview');
  }
  if (role === 'hr' && recordObject.currentStage === 'HR Review') allowedActions.push('submitHrReview');
  if (role === 'admin' && recordObject.currentStage === 'Admin Decision') allowedActions.push('adminDecision');
  if (['admin', 'hr'].includes(role) && recordObject.status === 'Approved'
      && recordObject.currentStage === 'Publication') allowedActions.push('publish');
  if (role === 'employee' && ownsRecord && recordObject.status === 'Published') {
    allowedActions.push('acknowledge');
  }
  const assessmentView = selfAssessment ? {
    ...selfAssessment,
    completedTasks: selfAssessment.completedProjects || '',
    contributions: selfAssessment.majorContributions || '',
    improvements: selfAssessment.improvementAreas || '',
    comments: selfAssessment.employeeComments || '',
  } : null;
  if (role === 'employee' && assessmentView) delete assessmentView.weightedScore;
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
  const selectedCompanyId = req.company?._id || req.user.companyId;
  if (selectedCompanyId) return selectedCompanyId;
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
    .select('_id companyId');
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
  const users = await User.find({ _id: { $in: reviewerIds } })
    .select('_id companyId email role')
    .lean();
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const reviewerEmployees = await Employee.find({
    $or: [
      { userID: { $in: reviewerIds } },
      { userId: { $in: reviewerIds } },
      { user: { $in: reviewerIds } },
      { email: { $in: users.map((user) => user.email).filter(Boolean) } },
    ],
  }).select('userID userId user email companyId').lean();
  const reviewerEmployeeByUserId = new Map();
  const reviewerEmployeeByEmail = new Map();
  for (const employee of reviewerEmployees) {
    for (const userId of [employee.userID, employee.userId, employee.user]) {
      if (userId) reviewerEmployeeByUserId.set(String(userId), employee);
    }
    if (employee.email) reviewerEmployeeByEmail.set(String(employee.email).toLowerCase(), employee);
  }

  for (const assignment of cycleData.reviewerAssignments || []) {
    const employee = employeesById.get(String(assignment.employeeId));
    const assignmentReviewerIds = [
      assignment.teamLeadId,
      ...(assignment.supportingReviewerIds || []),
    ];
    for (const reviewerId of assignmentReviewerIds) {
      const reviewer = usersById.get(String(reviewerId));
      if (!reviewer) {
        throw error('Reviewer overrides must reference an existing user', 422, 'APPRAISAL_REVIEWER_INVALID');
      }
      const reviewerRole = normalizeRole(reviewer.role);
      if (String(reviewerId) === String(assignment.teamLeadId)
          ? reviewerRole !== 'teamlead'
          : !['admin', 'hr', 'teamlead'].includes(reviewerRole)) {
        throw error('Reviewer overrides must use an authorized appraisal reviewer role', 422, 'APPRAISAL_REVIEWER_ROLE_INVALID');
      }
      const reviewerEmployee = reviewerEmployeeByUserId.get(String(reviewer._id))
        || (reviewer.email
          ? reviewerEmployeeByEmail.get(String(reviewer.email).toLowerCase())
          : null);
      if (!reviewerBelongsToCompany(reviewer, reviewerEmployee, employee.companyId)) {
        throw error('Reviewer overrides must belong to the employee organization', 403, 'APPRAISAL_FORBIDDEN');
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

const attachSession = (query, session) => (session ? query.session(session) : query);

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

const getEligibleCycleEmployees = async (cycle, session) => {
  const employeeQuery = {
    isDeactivated: { $ne: true },
    employeeStatus: { $nin: ['Inactive', 'INACTIVE', 'Resigned', 'Terminated', 'TERMINATED'] },
    status: { $nin: ['INACTIVE', 'Inactive', 'TERMINATED'] },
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
    .select('_id employeeID employeeCode department departmentId designation role employmentType userID userId user teamLeadUser teamLeadEmployee teamLeadId companyId email');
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
    .select('employeeId assignedTeamLeadId supportingReviewerIds');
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
  const linkedUsersQuery = User.find({
    $or: [
      { _id: { $in: employeeUserIds } },
      { email: { $in: employeeEmails } },
    ],
  }).select('_id email');
  const linkedUsers = await attachSession(linkedUsersQuery, session).lean();
  const linkedUsersById = new Map(linkedUsers.map((user) => [String(user._id), user]));
  const linkedUsersByEmail = new Map(linkedUsers.map((user) => [String(user.email || '').toLowerCase(), user]));

  const candidates = await Promise.all(eligibleEmployees.map(async (employee) => {
    const employeeKey = String(employee._id);
    const existingRecord = existingByEmployee.get(employeeKey);
    const assignment = assignmentsByEmployee.get(employeeKey);
    let reviewerId = existingRecord?.assignedTeamLeadId || assignment?.teamLeadId || null;
    let relationshipConfigured = Boolean(
      employee.teamLeadUser || employee.teamLeadEmployee || employee.teamLeadId,
    );

    if (!reviewerId && !duplicateAssignments.has(employeeKey)) {
      const linkedUser = [employee.userID, employee.userId, employee.user]
        .filter(Boolean)
        .map((id) => linkedUsersById.get(String(id)))
        .find(Boolean)
        || linkedUsersByEmail.get(String(employee.email || '').toLowerCase());
      const employeeUserId = employee.userID || employee.userId || employee.user || linkedUser?._id;

      if (!employee.teamLeadUser && !employee.teamLeadEmployee && !employee.teamLeadId) {
        const memberIds = [employee._id, employeeUserId].filter(Boolean);
        const teamsQuery = Team.find({
          $or: [
            { employees: { $in: memberIds } },
            { interns: { $in: memberIds } },
          ],
        }).select('_id').limit(2);
        const matchingTeams = await attachSession(teamsQuery, session).lean();
        if (matchingTeams.length > 1) {
          return {
            employee,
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

      const reviewer = employeeUserId
        ? await getTeamLeadForUser(employeeUserId, { session })
        : await getTeamLeadForEmployee(employee._id, { session });
      reviewerId = reviewer?.userId || null;
    }

    return {
      employee,
      assignment,
      existingRecord,
      reviewerId,
      supportingReviewerIds: assignment?.supportingReviewerIds
        || existingRecord?.supportingReviewerIds
        || [],
      duplicateAssignment: duplicateAssignments.has(employeeKey),
      relationshipConfigured,
    };
  }));

  const reviewerIds = candidates.flatMap((candidate) => [
    candidate.reviewerId,
    ...(candidate.supportingReviewerIds || []),
  ]).filter((id) => id && mongoose.isValidObjectId(id));
  const reviewersQuery = User.find({ _id: { $in: reviewerIds } })
    .select('_id companyId isActive isDeactivated status email role');
  const reviewers = await attachSession(reviewersQuery, session).lean();
  const reviewersById = new Map(reviewers.map((reviewer) => [String(reviewer._id), reviewer]));
  const reviewerEmails = reviewers.map((reviewer) => reviewer.email).filter(Boolean);
  const reviewerEmployeesQuery = Employee.find({
    $or: [
      { userID: { $in: reviewerIds } },
      { userId: { $in: reviewerIds } },
      { user: { $in: reviewerIds } },
      { email: { $in: reviewerEmails } },
    ],
  }).select('_id userID userId user email companyId');
  const reviewerEmployees = await attachSession(reviewerEmployeesQuery, session).lean();
  const reviewerEmployeeByUserId = new Map();
  const reviewerEmployeeByEmail = new Map();
  for (const reviewerEmployee of reviewerEmployees) {
    for (const userId of [reviewerEmployee.userID, reviewerEmployee.userId, reviewerEmployee.user]) {
      if (userId) reviewerEmployeeByUserId.set(String(userId), reviewerEmployee);
    }
    if (reviewerEmployee.email) {
      reviewerEmployeeByEmail.set(String(reviewerEmployee.email).toLowerCase(), reviewerEmployee);
    }
  }

  const issues = [...eligibilityErrors.map((issue) => ({ ...issue, status: 'invalid' }))];
  for (const candidate of candidates) {
    const { employee, reviewerId, supportingReviewerIds = [] } = candidate;
    const employeeKey = String(employee._id);
    const linkedUser = [employee.userID, employee.userId, employee.user]
      .filter(Boolean)
      .map((id) => linkedUsersById.get(String(id)))
      .find(Boolean)
      || linkedUsersByEmail.get(String(employee.email || '').toLowerCase());
    const employeeUserIdsForSelfCheck = [
      employee.userID,
      employee.userId,
      employee.user,
      linkedUser?._id,
    ].filter(Boolean).map(String);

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
        issueMessage = 'Repair the employee manager reference or add a verified cycle reviewer override.';
      } else {
        issueCode = 'REVIEWER_ASSIGNMENT_MISSING';
        issueStatus = 'missing';
        issueMessage = 'Assign a Team Lead in the employee/team relationship or add a cycle reviewer override.';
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
      } else if (normalizeRole(primaryReviewer.role) !== 'teamlead') {
        issueCode = 'REVIEWER_ROLE_INVALID';
        issueMessage = 'Assign an active user with the Team Lead role as the primary reviewer.';
      } else if (primaryReviewer.isActive !== true
          || primaryReviewer.isDeactivated === true
          || ['inactive', 'deactivated'].includes(String(primaryReviewer.status || '').toLowerCase())) {
        issueCode = 'REVIEWER_INACTIVE';
      } else if (!reviewerBelongsToCompany(primaryReviewer, linkedReviewerEmployee, expectedCompanyId)) {
        issueCode = 'REVIEWER_OUTSIDE_ORGANIZATION';
      } else {
        const invalidSupportingReviewer = supportingReviewerIds.some((supportingId) => {
          if (!mongoose.isValidObjectId(supportingId)) return true;
          const supportingReviewer = reviewersById.get(String(supportingId));
          if (!supportingReviewer
              || !['admin', 'hr', 'teamlead'].includes(normalizeRole(supportingReviewer.role))
              || supportingReviewer.isActive !== true
              || supportingReviewer.isDeactivated === true
              || ['inactive', 'deactivated'].includes(String(supportingReviewer.status || '').toLowerCase())
              || employeeUserIdsForSelfCheck.includes(String(supportingId))) return true;
          const supportingEmployee = reviewerEmployeeByUserId.get(String(supportingId))
            || (supportingReviewer.email
              ? reviewerEmployeeByEmail.get(String(supportingReviewer.email).toLowerCase())
              : null);
          return !reviewerBelongsToCompany(supportingReviewer, supportingEmployee, expectedCompanyId);
        });
        if (invalidSupportingReviewer) issueCode = 'SUPPORTING_REVIEWER_INVALID';
      }
    }

    if (issueCode) {
      issues.push({
        employeeId: employeeKey,
        employeeCode: employee.employeeID || employee.employeeCode || null,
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

const findUsersInCompanyByRole = async (roleName, companyId) => {
  const rolePattern = new RegExp(`^${roleName}`, 'i');
  const query = {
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
  return User.find(query).select('_id').lean();
};

exports.dashboard = async (req, res, next) => {
  try {
    const role = normalizeRole(req.user.role);
    const scope = getCompanyScope(req);
    let recordQuery = scope;
    if (role === 'teamlead') recordQuery = { ...scope, assignedTeamLeadId: getActorId(req) };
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
      AppraisalCycle.countDocuments({ ...cycleQuery, status: 'Active' }),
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
    await audit(req, cycle._id, 'CREATE', null, cycle.toObject(), { reason: 'Appraisal cycle created' });
    res.status(201).json({ success: true, data: cycle });
  } catch (err) { next(err); }
};

exports.getCycle = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycle = await AppraisalCycle.findOne({ _id: req.params.id, ...getCompanyScope(req) });
    if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    res.json({ success: true, data: cycle });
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
    if (req.body.evaluationTemplate?.criteria) {
      calculateWeightedScore(req.body.evaluationTemplate.criteria, req.body.evaluationTemplate.criteria.map((item) => ({ key: item.key, rating: 3 })));
    }
    const oldValue = cycle.toObject();
    Object.assign(cycle, req.body, { version: cycle.version + 1 });
    await cycle.save();
    await audit(req, cycle._id, 'UPDATE', oldValue, cycle.toObject(), { reason: req.body.reason || 'Cycle updated' });
    res.json({ success: true, data: cycle });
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
    validateCycle(cycle);

    const { readiness } = await getCycleActivationReadiness(cycle);
    const activatableStatus = ['Draft', 'Scheduled', 'Active'].includes(cycle.status);
    if (!activatableStatus) {
      readiness.errors.push({
        code: 'APPRAISAL_INVALID_TRANSITION',
        message: 'Only Draft, Scheduled, or Active cycles can be activated.',
      });
    }
    readiness.ready = readiness.ready && activatableStatus;
    res.json({
      success: true,
      data: {
        cycleId: String(cycle._id),
        status: cycle.status,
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
    try {
      await session.withTransaction(async () => {
        result = null;
        const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...getCompanyScope(req) }).session(session);
        if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
        if (!['Draft', 'Scheduled', 'Active'].includes(cycle.status)) {
          throw error('Only Draft or Scheduled cycles can be activated', 409, 'APPRAISAL_INVALID_TRANSITION');
        }
        validateCycle(cycle.toObject());
        const { eligibleEmployees, candidates, readiness } =
          await getCycleActivationReadiness(cycle, session);
        if (readiness.errors.length) {
          const firstError = readiness.errors[0];
          const readinessError = error(firstError.message, 422, firstError.code);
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
          existingRecord,
          reviewerId,
          supportingReviewerIds,
        } of candidates) {
          if (existingRecord) continue;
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
                nextResponsibleOwner: employee.userID || employee.userId || employee.user || null,
                dueDate: cycle.selfAssessmentDeadline,
                companyId: cycle.companyId || employee.companyId || null,
                version: 1,
              },
            },
            { upsert: true, session },
          );
          if (recordResult.upsertedCount) created += 1;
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
          totalRecords,
        };
      });
    } finally {
      await session.endSession();
    }
    if (activationChanged) {
      const activeRecords = await AppraisalRecord.find({ cycleId })
        .select('_id cycleId employeeId assignedTeamLeadId status currentStage version')
        .lean();
      const employeeIds = activeRecords.map((record) => record.employeeId);
      const employees = await Employee.find({ _id: { $in: employeeIds } })
        .select('_id userID userId')
        .lean();
      const employeeUsers = new Map(employees.map((employee) => [
        String(employee._id),
        employee.userID || employee.userId,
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
    const role = normalizeRole(req.user.role);
    const scope = getCompanyScope(req);
    if (req.query.status) scope.status = req.query.status;
    if (req.query.cycleId) scope.cycleId = req.query.cycleId;
    if (role === 'teamlead') scope.assignedTeamLeadId = getActorId(req);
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
    const role = normalizeRole(req.user.role);
    if (['teamlead', 'hr', 'admin'].includes(role)) {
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
    if (!['employee'].includes(normalizeRole(req.user.role))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    if (!['Draft', 'Returned'].includes(record.status) || record.currentStage !== 'Self Assessment') {
      throw error('Self-assessment is not editable in the current stage', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
    if (!cycle) throw error('Appraisal cycle not found', 404);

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
    if (normalizeRole(req.user.role) !== 'teamlead') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'Team Lead Review' || record.status !== 'Submitted') {
      throw error('Appraisal is not waiting for Team Lead review', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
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

exports.hrReview = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'hr' && normalizeRole(req.user.role) !== 'admin') {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'HR Review' || record.status !== 'Pending review') {
      throw error('Appraisal is not waiting for HR review', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const cycle = await AppraisalCycle.findById(record.cycleId).lean();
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

    const employee = await Employee.findById(record.employeeId).lean();
    const isIntern = ['intern'].includes(String(employee?.role || '').toLowerCase())
      || ['intern'].includes(String(employee?.employmentType || '').toLowerCase());
    if (req.body.decision === 'Approved' && isIntern) {
      if (req.body.proposedIncrement) throw error('Intern increment controls are disabled', 422, 'INTERN_INCREMENT_DISABLED');
      if (req.body.promotion) throw error('Intern promotion controls are disabled', 422, 'INTERN_PROMOTION_DISABLED');
    }
    const employeeUserId = employee?.userID || employee?.userId || null;

    const approval = await AppraisalApproval.create({
      appraisalRecordId: record._id,
      approverId: getActorId(req),
      decision: req.body.decision,
      reason: req.body.reason,
      rejectionReason: req.body.decision === 'Rejected' ? req.body.reason : '',
      proposedIncrement: req.body.proposedIncrement || null,
      promotion: req.body.promotion || null,
      effectiveDate: req.body.effectiveDate ? new Date(req.body.effectiveDate) : null,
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
      record.returnedStage = 'Self Assessment';
      record.returnReason = req.body.reason;
      record.returnedBy = getActorId(req);
      record.returnedAt = new Date();
      record.nextResponsibleOwner = employeeUserId;
      record.dueDate = null;
    } else {
      record.status = 'Rejected';
      record.returnReason = req.body.reason;
    }
    record.version += 1;
    await record.save();

    if (req.body.proposedIncrement || req.body.promotion) {
      await AppraisalSalaryRevision.create({
        employeeId: record.employeeId,
        appraisalRecordId: record._id,
        previousSalarySnapshot: req.body.proposedIncrement ? (employee?.salaryStructure || null) : null,
        proposedSalary: req.body.proposedIncrement?.proposedSalary || null,
        incrementAmount: req.body.proposedIncrement?.incrementAmount || null,
        incrementPercentage: req.body.proposedIncrement?.incrementPercentage || null,
        promotionTitle: req.body.promotion?.title || '',
        effectiveDate: req.body.effectiveDate ? new Date(req.body.effectiveDate) : null,
        recommendationStatus: 'Recommended',
        approvalStatus: req.body.decision,
        reason: req.body.reason,
        createdBy: getActorId(req),
        approvedBy: req.body.decision === 'Approved' ? getActorId(req) : null,
      });
    }
    await audit(req, record, `ADMIN_${req.body.decision.toUpperCase()}`, oldRecord, record.toObject(), { reason: req.body.reason });
    if (req.body.decision === 'Returned') {
      await notify(req, employeeUserId, 'APPRAISAL_RETURNED', 'Appraisal returned for revision', 'Your appraisal was returned for revision.', record);
      emitAppraisalEvent('appraisal.returned', record, [employeeUserId]);
    } else if (req.body.decision === 'Approved') {
      const hrUsers = await findUsersInCompanyByRole('hr', record.companyId);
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
    const oldRecord = record.toObject();
    record.status = 'Published';
    record.currentStage = 'Acknowledgement';
    record.publishedAt = new Date();
    record.version += 1;
    await record.save();
    await audit(req, record, 'PUBLISH', oldRecord, record.toObject());
    const employee = await Employee.findById(record.employeeId).lean();
    await notify(req, employee?.userID || employee?.userId, 'APPRAISAL_PUBLISHED', 'Appraisal result published', 'Your appraisal result is available for acknowledgement.', record);
    emitAppraisalEvent('appraisal.published', record, [employee?.userID || employee?.userId]);
    res.json({ success: true, data: record });
  } catch (err) { next(err); }
};

exports.acknowledge = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'employee') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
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
    const role = normalizeRole(req.user.role);
    if (!mongoose.isValidObjectId(req.params.employeeId)) throw error('Employee not found', 404, 'EMPLOYEE_NOT_FOUND');
    if (role === 'employee') {
      const employee = await resolveEmployeeForUser(req);
      if (!employee || String(employee._id) !== String(req.params.employeeId)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    } else if (!['admin', 'hr', 'teamlead'].includes(role)) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const { page, limit, skip } = paginate(req);
    const query = { employeeId: req.params.employeeId, ...getCompanyScope(req) };
    if (role === 'teamlead') query.assignedTeamLeadId = getActorId(req);
    if (role === 'teamlead' && !await AppraisalRecord.exists(query)) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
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
        { $lookup: { from: 'employees', localField: 'employeeId', foreignField: '_id', as: 'employee' } },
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
    if (req.body.replacementTeamLeadId === String(record.assignedTeamLeadId)) throw error('Replacement reviewer must differ from original reviewer');
    if (!await User.exists({ _id: req.body.replacementTeamLeadId })) throw error('Replacement reviewer not found', 404);
    const oldValue = { assignedTeamLeadId: record.assignedTeamLeadId };
    record.assignedTeamLeadId = req.body.replacementTeamLeadId;
    record.nextResponsibleOwner = req.body.replacementTeamLeadId;
    record.version += 1;
    await record.save();
    await audit(req, record, 'REASSIGN_REVIEWER', oldValue, { assignedTeamLeadId: record.assignedTeamLeadId }, { reason: req.body.reason });
    await notify(req, record.assignedTeamLeadId, 'APPRAISAL_REASSIGNED', 'Appraisal reassigned', 'An appraisal review has been reassigned to you.', record);
    res.json({ success: true, data: record });
  } catch (err) { next(err); }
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
    const role = normalizeRole(req.user.role);
    if (!['admin', 'hr', 'teamlead', 'employee'].includes(role)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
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
    const oldValue = { [req.body.deadlineField]: cycle[req.body.deadlineField] };
    cycle[req.body.deadlineField] = new Date(req.body.newDeadline);
    cycle.version += 1;
    await cycle.save();
    await audit(req, cycle._id, 'DEADLINE_EXTEND', oldValue, { [req.body.deadlineField]: cycle[req.body.deadlineField] }, { reason: req.body.reason });
    res.json({ success: true, data: cycle });
  } catch (err) { next(err); }
};
