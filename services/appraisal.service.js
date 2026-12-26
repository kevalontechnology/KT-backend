const mongoose = require('mongoose');
const AppraisalCycle = require('../models/AppraisalCycle');
const AppraisalRecord = require('../models/AppraisalRecord');
const AppraisalSelfAssessment = require('../models/AppraisalSelfAssessment');
const AppraisalPerformanceReview = require('../models/AppraisalPerformanceReview');
const AppraisalApproval = require('../models/AppraisalApproval');
const AppraisalSalaryRevision = require('../models/AppraisalSalaryRevision');
const Employee = require('../models/Employee');
const User = require('../models/User');
const Notification = require('../models/notification');
const { recordAuditEvent } = require('./auditLog.service');
const { emitNotificationOnce } = require('../utils/notificationSocket');

const DEFAULT_CRITERIA = [
  { key: 'workQuality', name: 'Work Quality', weight: 20 },
  { key: 'productivity', name: 'Productivity', weight: 20 },
  { key: 'technicalRoleSkills', name: 'Technical / Role Skills', weight: 15 },
  { key: 'communication', name: 'Communication', weight: 10 },
  { key: 'teamwork', name: 'Teamwork', weight: 10 },
  { key: 'problemSolving', name: 'Problem Solving', weight: 10 },
  { key: 'punctualityDiscipline', name: 'Punctuality & Discipline', weight: 10 },
  { key: 'learningGrowth', name: 'Learning & Growth', weight: 5 },
];

const error = (message, statusCode = 422, errorCode = 'APPRAISAL_VALIDATION') =>
  Object.assign(new Error(message), { statusCode, errorCode });

const normalizeRole = (role) => {
  const value = String(role || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (value === 'intern') return 'employee';
  if (['teamlead', 'teamleader', 'tl'].includes(value)) return 'teamlead';
  if (['superadmin', 'administrator'].includes(value) || value.includes('admin')) return 'admin';
  if (value === 'hr' || value.startsWith('hr') || value.includes('humanresource')) return 'hr';
  return value;
};

const getRequestRole = (req) => (
  req.user?.isTeamLead === true && normalizeRole(req.user.role) === 'employee'
    ? 'teamlead'
    : normalizeRole(req.user?.role)
);

const getActorId = (req) => req.user?._id || req.user?.id || req.user?.userId;

const resolveEmployeeForUser = async (req) => {
  const userId = getActorId(req);
  if (!userId) return null;
  return Employee.findOne({
    $or: [
      { userID: userId },
      { userId },
      { user: userId },
      ...(req.user.email ? [{ email: req.user.email.toLowerCase() }] : []),
    ].filter(Boolean),
  }).lean();
};

const audit = async (req, record, action, oldValues = null, newValues = null, metadata = {}, session = null) => {
  await recordAuditEvent({
    req,
    companyId: req.company?._id || record?.companyId || req.user.companyId || null,
    module: 'APPRAISAL',
    action,
    actionType: `APPRAISAL_${action}`,
    entityId: record?._id || record,
    entityType: record?.constructor?.modelName || 'AppraisalRecord',
    description: `Appraisal ${action.toLowerCase()}`,
    oldValues,
    newValues,
    metadata,
    session,
  });
};

const calculateWeightedScore = (criteria, ratings) => {
  if (!Array.isArray(criteria) || !criteria.length) throw error('Evaluation criteria are required');
  const totalWeight = criteria.reduce((sum, item) => sum + Number(item.weight || 0), 0);
  if (Math.abs(totalWeight - 100) > 0.001) throw error('Criteria weights must total exactly 100%');

  const ratingMap = new Map();
  for (const item of ratings || []) {
    const rating = Number(item.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw error('Every rating must be an integer from 1 to 5');
    if (ratingMap.has(item.key)) throw error('Duplicate criterion ratings are not allowed');
    ratingMap.set(item.key, rating);
  }

  if (ratingMap.size !== criteria.length) throw error('All required criteria ratings are required');
  let score = 0;
  for (const criterion of criteria) {
    if (!ratingMap.has(criterion.key)) throw error(`Missing rating for criterion: ${criterion.name}`);
    score += (ratingMap.get(criterion.key) / 5) * Number(criterion.weight);
  }
  return Math.round(score * 100) / 100;
};

const validateCycle = (body) => {
  const start = new Date(body.startDate);
  const end = new Date(body.endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    const message = 'Start date must precede end date.';
    throw Object.assign(error(message, 422, 'APPRAISAL_CYCLE_DATE_INVALID'), {
      details: { fieldErrors: [{ field: 'startDate', message }] },
    });
  }
  const deadlines = [
    ['selfAssessmentDeadline', body.selfAssessmentDeadline],
    ['teamLeadReviewDeadline', body.teamLeadReviewDeadline],
    ['hrReviewDeadline', body.hrReviewDeadline],
    ['adminApprovalDeadline', body.adminApprovalDeadline],
    ['publicationDeadline', body.publicationDeadline],
  ];
  let previous = end;
  for (const [index, [name, value]] of deadlines.entries()) {
    const date = new Date(value);
    const invalidOrder = index === 0 ? date < previous : date <= previous;
    if (Number.isNaN(date.getTime()) || invalidOrder) {
      const message = index === 0
        ? 'Self-assessment deadline must be on or after the cycle end date.'
        : `${name} must follow the preceding appraisal deadline.`;
      throw Object.assign(error(message, 422, 'APPRAISAL_CYCLE_DATE_INVALID'), {
        details: { fieldErrors: [{ field: name, message }] },
      });
    }
    previous = date;
  }
  const criteria = body.evaluationTemplate?.criteria || DEFAULT_CRITERIA;
  const keys = new Set();
  for (const criterion of criteria) {
    if (keys.has(criterion.key)) throw error('Duplicate criterion keys are not allowed');
    keys.add(criterion.key);
  }
  calculateWeightedScore(criteria, criteria.map((item) => ({ key: item.key, rating: 3 })));
  return criteria;
};

const canManageCycles = (req) => ['admin', 'hr'].includes(normalizeRole(req.user.role));

const getCompanyScope = (req) => {
  const selectedCompanyId = req.company?._id
    || req.headers?.['x-company-id']
    || req.query?.companyId;
  if (selectedCompanyId && !mongoose.isValidObjectId(selectedCompanyId)) {
    throw error('Invalid company ID', 400, 'APPRAISAL_COMPANY_CONTEXT_INVALID');
  }

  const companyAccess = (req.user.companyAccess || [])
    .filter((access) => access && access.isActive !== false && access.companyId);
  const authorizedCompanyIds = [...new Set(companyAccess.map((access) => String(access.companyId)))];
  if (selectedCompanyId) {
    const selectedId = String(selectedCompanyId);
    const hasPrimaryAccess = String(req.user.companyId || '') === selectedId;
    const hasCompanyAccess = authorizedCompanyIds.includes(selectedId);
    const isGlobalAdmin = ['admin', 'superadmin'].includes(normalizeRole(req.user.role))
      && !req.user.companyId
      && !authorizedCompanyIds.length;
    if (!hasPrimaryAccess && !hasCompanyAccess && !isGlobalAdmin) {
      throw error('Forbidden: appraisal is outside your company scope', 403, 'APPRAISAL_FORBIDDEN');
    }
    return { companyId: selectedCompanyId };
  }

  const companyId = req.company?._id || req.user.companyId;
  if (companyId) return { companyId };

  if (authorizedCompanyIds.length) return { companyId: { $in: authorizedCompanyIds } };
  if (normalizeRole(req.user.role) === 'hr') return { companyId: null };
  return {};
};

const getRecordAccess = async (req, recordId) => {
  if (!mongoose.isValidObjectId(recordId)) throw error('Appraisal record not found', 404, 'APPRAISAL_RECORD_NOT_FOUND');
  const record = await AppraisalRecord.findById(recordId);
  if (!record) throw error('Appraisal record not found', 404, 'APPRAISAL_RECORD_NOT_FOUND');

  const role = getRequestRole(req);
  const companyScope = getCompanyScope(req).companyId;
  const companyAllowed = companyScope && typeof companyScope === 'object' && companyScope.$in
    ? companyScope.$in.some((companyId) => String(companyId) === String(record.companyId || ''))
    : companyScope === undefined
      || (companyScope === null ? !record.companyId : String(record.companyId || '') === String(companyScope));
  if (!companyAllowed) {
    throw error('Forbidden: appraisal is outside your company scope', 403, 'APPRAISAL_FORBIDDEN');
  }
  if (role === 'admin') return record;
  if (role === 'hr') return record;
  if (role === 'teamlead') {
    if (String(record.assignedTeamLeadId) === String(getActorId(req))) {
      return record;
    }
    const employee = await resolveEmployeeForUser(req);
    if (!employee || String(record.employeeId) !== String(employee._id)) {
      throw error('Forbidden: appraisal is neither assigned to this Team Lead nor owned by them', 403, 'APPRAISAL_FORBIDDEN');
    }
    return record;
  }
  const employee = await resolveEmployeeForUser(req);
  if (!employee || String(record.employeeId) !== String(employee._id)) {
    throw error('Forbidden: this is not your appraisal', 403, 'APPRAISAL_FORBIDDEN');
  }
  return record;
};

const notify = async (req, userId, type, title, message, record, session = null) => {
  if (!userId || !record?._id || !record?.cycleId) return null;
  const dedupeKey = `appraisal:${record._id}:${String(userId)}:${type}`;
  const updateOptions = { upsert: true };
  if (session) updateOptions.session = session;
  const result = await Notification.updateOne(
    { dedupeKey },
    {
      $setOnInsert: {
        userId,
        companyId: record.companyId || req.company?._id || req.user.companyId || null,
        type,
        title,
        message,
        channel: 'IN_APP',
        meta: {
          appraisalRecordId: String(record._id),
          cycleId: String(record.cycleId),
        },
        read: false,
        dedupeKey,
      },
    },
    updateOptions,
  );
  let notificationQuery = Notification.findOne({ dedupeKey });
  if (session) notificationQuery = notificationQuery.session(session);
  const notification = await notificationQuery;
  if (result.upsertedCount && !session) emitNotificationOnce(notification);
  return notification;
};

const paginate = (req) => {
  const rawPage = req.query.page === undefined ? '1' : String(req.query.page);
  const rawLimit = req.query.limit === undefined ? '20' : String(req.query.limit);
  if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1) {
    throw error('Page must be a positive integer', 400, 'APPRAISAL_INVALID_PAGINATION');
  }
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
    throw error('Limit must be a positive integer', 400, 'APPRAISAL_INVALID_PAGINATION');
  }
  const page = Number(rawPage);
  const limit = Math.min(100, Number(rawLimit));
  return { page, limit, skip: (page - 1) * limit };
};

const publicRecordView = (record, req, cycle = null) => {
  const role = getRequestRole(req);
  const view = record.toObject ? record.toObject() : { ...record };
  if (role === 'employee') {
    delete view.nextResponsibleOwner;
    delete view.returnedBy;
  }
  if (role !== 'admin' && role !== 'hr') {
    delete view.approvalId;
  }
  if (cycle) view.cycle = cycle;
  return view;
};

module.exports = {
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
};
