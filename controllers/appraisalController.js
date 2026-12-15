const mongoose = require('mongoose');
const AppraisalCycle = require('../models/AppraisalCycle');
const AppraisalRecord = require('../models/AppraisalRecord');
const AppraisalSelfAssessment = require('../models/AppraisalSelfAssessment');
const AppraisalPerformanceReview = require('../models/AppraisalPerformanceReview');
const AppraisalApproval = require('../models/AppraisalApproval');
const AppraisalSalaryRevision = require('../models/AppraisalSalaryRevision');
const AppraisalGoal = require('../models/AppraisalGoal');
const Employee = require('../models/Employee');
const Team = require('../models/Team');
const User = require('../models/User');
const { getTeamLeadForUser, getTeamLeadForEmployee } = require('../utils/teamLeadLookup');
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

const recordResponse = async (req, record) => {
  const recordObject = record.toObject ? record.toObject() : { ...record };
  const [cycle, selfAssessment] = await Promise.all([
    AppraisalCycle.findById(record.cycleId).lean(),
    AppraisalSelfAssessment.findOne({ appraisalRecordId: record._id }).sort({ version: -1 }).lean(),
  ]);
  const result = publicRecordView(recordObject, req, cycle);
  result.id = String(recordObject._id);
  const role = normalizeRole(req.user.role);
  if (role === 'employee' && !['Published', 'Acknowledged'].includes(record.status)) {
    delete result.finalScore;
  }
  if (role === 'teamlead') {
    delete result.finalScore;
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
    ...selfAssessmentFields,
    selfAssessment: assessmentView,
    criteriaRatings: assessmentView?.criteriaRatings || [],
  };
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
    const [total, pending, completed, overdue, cycleActive] = await Promise.all([
      AppraisalRecord.countDocuments(recordQuery),
      AppraisalRecord.countDocuments({ ...recordQuery, status: { $in: ['Draft', 'Submitted', 'Pending review', 'Returned'] } }),
      AppraisalRecord.countDocuments({ ...recordQuery, status: { $in: ['Approved', 'Published', 'Acknowledged'] } }),
      AppraisalRecord.countDocuments({ ...recordQuery, dueDate: { $lt: new Date() }, status: { $nin: ['Published', 'Acknowledged', 'Approved'] } }),
      AppraisalCycle.countDocuments({ ...scope, status: 'Active' }),
    ]);
    res.json({ success: true, data: { total, pending, completed, overdue, activeCycles: cycleActive } });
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
    if (req.body.eligibleEmployees?.length) {
      const count = await Employee.countDocuments({ _id: { $in: req.body.eligibleEmployees } });
      if (count !== req.body.eligibleEmployees.length) throw error('One or more eligible employees are invalid');
    }
    if (req.body.reviewerAssignments?.length) {
      for (const assignment of req.body.reviewerAssignments) {
        if (!await Employee.exists({ _id: assignment.employeeId })) throw error('One or more reviewer employee assignments are invalid');
        if (!await User.exists({ _id: assignment.teamLeadId })) throw error('Invalid Team Lead reviewer');
      }
    }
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
      ...getCompanyScope(req),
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

exports.activateCycle = async (req, res, next) => {
  try {
    if (!canManageCycles(req)) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const cycleId = req.params.cycleId || req.params.id;
    if (!mongoose.isValidObjectId(cycleId)) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
    const session = await mongoose.startSession();
    let result;
    let auditValues;
    try {
      await session.withTransaction(async () => {
        result = null;
        auditValues = null;
        const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...getCompanyScope(req) }).session(session);
        if (!cycle) throw error('Appraisal cycle not found', 404, 'APPRAISAL_CYCLE_NOT_FOUND');
        if (!['Draft', 'Scheduled', 'Active'].includes(cycle.status)) {
          throw error('Only Draft or Scheduled cycles can be activated', 409, 'APPRAISAL_INVALID_TRANSITION');
        }
        validateCycle(cycle.toObject());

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
        if (cycle.eligibleDepartments?.length) employeeQuery.$or = [
          { departmentId: { $in: cycle.eligibleDepartments } },
          { department: { $in: cycle.eligibleDepartments } },
        ];
        if (cycle.eligibleTeams?.length) {
          if (cycle.eligibleTeams.some((teamId) => !mongoose.isValidObjectId(teamId))) {
            throw error('One or more eligible teams are invalid');
          }
          const teams = await Team.find({ _id: { $in: cycle.eligibleTeams } })
            .select('employees')
            .session(session)
            .lean();
          const teamEmployeeIds = new Set(teams.flatMap((team) => (team.employees || []).map(String)));
          const existingEmployeeFilter = employeeQuery._id || {};
          const eligibleIds = existingEmployeeFilter.$in
            ? existingEmployeeFilter.$in.filter((employeeId) => teamEmployeeIds.has(String(employeeId)))
            : [...teamEmployeeIds];
          employeeQuery._id = {
            $in: eligibleIds,
            ...(existingEmployeeFilter.$nin ? { $nin: existingEmployeeFilter.$nin } : {}),
          };
        }
        const employees = await Employee.find(employeeQuery)
          .select('_id name department departmentId designation role employmentType userID userId teamLeadUser teamLeadEmployee teamLeadId companyId email')
          .session(session)
          .lean();
        const eligibleEmployees = cycle.eligibleEmploymentTypes?.length
          ? employees.filter((employee) => {
              const employmentType = String(employee.employmentType || employee.role || '').toLowerCase();
              return cycle.eligibleEmploymentTypes.some((type) => employmentType === String(type).toLowerCase());
            })
          : employees;
        if (!eligibleEmployees.length) throw error('At least one eligible employee is required');

        const assignments = new Map(cycle.reviewerAssignments.map((item) => [String(item.employeeId), item]));
        const existingRecords = await AppraisalRecord.find({ cycleId: cycle._id })
          .select('employeeId assignedTeamLeadId')
          .session(session)
          .lean();
        const existingByEmployee = new Map(existingRecords.map((record) => [String(record.employeeId), record]));
        const reviewerCandidates = await Promise.all(eligibleEmployees.map(async (employee) => {
          const employeeKey = String(employee._id);
          const existingRecord = existingByEmployee.get(employeeKey);
          const assignment = assignments.get(employeeKey);
          if (existingRecord?.assignedTeamLeadId) {
            return { employee, assignment, reviewerId: existingRecord.assignedTeamLeadId };
          }
          if (assignment) {
            return { employee, assignment, reviewerId: assignment.teamLeadId };
          }

          let employeeUserId = employee.userID || employee.userId;
          if (!employeeUserId && employee.email) {
            const linkedUser = await User.findOne({ email: employee.email.toLowerCase() })
              .select('_id')
              .session(session)
              .lean();
            employeeUserId = linkedUser?._id;
          }
          if (!employee.teamLeadUser && !employee.teamLeadEmployee && !employee.teamLeadId) {
            const memberIds = [employee._id, employeeUserId].filter(Boolean);
            const matchingTeams = await Team.find({
              $or: [
                { employees: { $in: memberIds } },
                { interns: { $in: memberIds } },
              ],
            })
              .select('_id')
              .limit(2)
              .session(session)
              .lean();
            if (matchingTeams.length !== 1) return { employee, assignment, reviewerId: null };
          }
          const reviewer = employeeUserId
            ? await getTeamLeadForUser(employeeUserId, { session })
            : await getTeamLeadForEmployee(employee._id, { session });
          return { employee, assignment, reviewerId: reviewer?.userId || null };
        }));

        const candidateIds = reviewerCandidates
          .map(({ reviewerId }) => reviewerId)
          .filter((reviewerId) => reviewerId && mongoose.isValidObjectId(reviewerId));
        const activeReviewers = await User.find({
          _id: { $in: candidateIds },
          isActive: true,
          isDeactivated: { $ne: true },
          status: { $nin: ['inactive', 'INACTIVE', 'Inactive', 'deactivated', 'DEACTIVATED', 'Deactivated'] },
        })
          .select('_id')
          .session(session)
          .lean();
        const activeReviewerIds = new Set(activeReviewers.map((reviewer) => String(reviewer._id)));
        const missingEmployees = reviewerCandidates
          .filter(({ reviewerId }) => !reviewerId || !activeReviewerIds.has(String(reviewerId)))
          .map(({ employee }) => `${employee.name || 'Unnamed'} (${employee._id})`);
        if (missingEmployees.length) {
          throw error(
            `Reviewer assignment is missing or invalid for employees: ${missingEmployees.join(', ')}`,
            422,
            'APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED',
          );
        }

        let created = 0;
        for (const { employee, assignment, reviewerId } of reviewerCandidates) {
          if (existingByEmployee.has(String(employee._id))) continue;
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
                supportingReviewerIds: assignment?.supportingReviewerIds || [],
                nextResponsibleOwner: employee.userID || employee.userId || null,
                dueDate: cycle.selfAssessmentDeadline,
                companyId: cycle.companyId || employee.companyId || null,
                version: 1,
              },
            },
            { upsert: true, session },
          );
          if (recordResult.upsertedCount) created += 1;
        }

        let oldValue = null;
        if (cycle.status !== 'Active') {
          oldValue = cycle.toObject();
          cycle.status = 'Active';
          cycle.activatedBy = getActorId(req);
          cycle.activatedAt = new Date();
          cycle.version += 1;
          await cycle.save({ session });
        }
        const totalRecords = await AppraisalRecord.countDocuments({ cycleId: cycle._id }).session(session);
        result = { cycle, createdRecords: created, totalRecords };
        if (oldValue) auditValues = { oldValue, newValue: cycle.toObject(), created };
      });
    } finally {
      await session.endSession();
    }
    if (auditValues) {
      await audit(req, auditValues.newValue._id, 'ACTIVATE', auditValues.oldValue, auditValues.newValue, {
        createdRecords: auditValues.created,
      });
    }
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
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
    const publicItems = await Promise.all(items.map((item) => recordResponse(req, item)));
    res.json({ success: true, data: { items: publicItems, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } });
  } catch (err) { next(err); }
};

exports.getRecord = async (req, res, next) => {
  try {
    const record = await getRecordAccess(req, req.params.id);
    res.json({ success: true, data: await recordResponse(req, record) });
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
    if (req.body.version && req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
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
    const hrUsers = await User.find({ role: /^hr$/i }).select('_id').lean();
    for (const hrUser of hrUsers) {
      await notify(req, hrUser._id, 'APPRAISAL_HR_REVIEW_PENDING', 'Appraisal HR review pending', 'A Team Lead review is ready for HR review.', record);
    }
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
    if (req.body.version && req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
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
    const admins = await User.find({ role: /^admin$/i }).select('_id').lean();
    for (const admin of admins) await notify(req, admin._id, 'APPRAISAL_ADMIN_APPROVAL_PENDING', 'Appraisal approval pending', 'An HR-reviewed appraisal is ready for final decision.', record);
    res.status(201).json({ success: true, data: { record, review } });
  } catch (err) { next(err); }
};

exports.adminDecision = async (req, res, next) => {
  try {
    if (normalizeRole(req.user.role) !== 'admin') throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const record = await getRecordAccess(req, req.params.id);
    if (record.currentStage !== 'Admin Decision' && req.body.decision === 'Approved') {
      throw error('Appraisal is not waiting for Admin decision', 409, 'APPRAISAL_INVALID_TRANSITION');
    }
    if (req.body.version && req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');

    const employee = await Employee.findById(record.employeeId).lean();
    if (req.body.decision === 'Approved' && (employee?.role && String(employee.role).toLowerCase() === 'intern')) {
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
    await notify(req, employeeUserId, `APPRAISAL_${req.body.decision.toUpperCase()}`, `Appraisal ${req.body.decision.toLowerCase()}`, `Your appraisal was ${req.body.decision.toLowerCase()}.`, record);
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
    if (req.body.version && req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const oldRecord = record.toObject();
    record.status = 'Published';
    record.currentStage = 'Acknowledgement';
    record.publishedAt = new Date();
    record.version += 1;
    await record.save();
    await audit(req, record, 'PUBLISH', oldRecord, record.toObject());
    const employee = await Employee.findById(record.employeeId).lean();
    await notify(req, employee?.userID || employee?.userId, 'APPRAISAL_PUBLISHED', 'Appraisal result published', 'Your appraisal result is available for acknowledgement.', record);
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
    if (req.body.version && req.body.version !== record.version) throw error('Record changed; refresh and retry', 409, 'APPRAISAL_VERSION_CONFLICT');
    const oldRecord = record.toObject();
    record.status = 'Acknowledged';
    record.acknowledgedAt = new Date();
    record.employeeResponse = req.body.response || '';
    record.version += 1;
    await record.save();
    await audit(req, record, 'ACKNOWLEDGE', oldRecord, record.toObject());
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
    } else if (role === 'teamlead') {
      const employee = await Employee.findById(req.params.employeeId).lean();
      if (!employee || String(employee.teamLeadUser) !== String(getActorId(req))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    } else if (!['admin', 'hr'].includes(role)) {
      throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    }
    const { page, limit, skip } = paginate(req);
    const query = { employeeId: req.params.employeeId, ...getCompanyScope(req) };
    const [total, items] = await Promise.all([
      AppraisalRecord.countDocuments(query),
      AppraisalRecord.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    res.json({ success: true, data: { items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } });
  } catch (err) { next(err); }
};

exports.reports = async (req, res, next) => {
  try {
    if (!['admin', 'hr'].includes(normalizeRole(req.user.role))) throw error('Forbidden', 403, 'APPRAISAL_FORBIDDEN');
    const { page, limit, skip } = paginate(req);
    const match = getCompanyScope(req);
    if (req.query.cycleId) match.cycleId = new mongoose.Types.ObjectId(req.query.cycleId);
    if (req.query.status) match.status = req.query.status;
    if (req.query.employeeId) match.employeeId = new mongoose.Types.ObjectId(req.query.employeeId);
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
    res.json({ success: true, data: { items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } } });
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
