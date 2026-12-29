const mongoose = require('mongoose');
const Employee = require('../models/Employee');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { recordAuditEvent } = require('./auditLog.service');

const normalizeRole = (role) => String(role || '')
  .trim()
  .toLowerCase()
  .replace(/[\s_-]+/g, '');

const isObjectId = (value) => (
  typeof value === 'string'
  && /^[0-9a-fA-F]{24}$/.test(value)
  && mongoose.Types.ObjectId.isValid(value)
);

const assertCompanyAccess = (req, targetCompanyId) => {
  const roles = [req.user.role, ...(Array.isArray(req.user.roles) ? req.user.roles : [])]
    .map(normalizeRole);
  const isSuperAdmin = roles.includes('superadmin') || roles.includes('superadministrator');
  const isAdmin = roles.includes('admin') || roles.includes('administrator');
  const isHr = roles.some((role) => role === 'hr' || role.startsWith('hr') || role.includes('humanresource'));
  if (!isSuperAdmin && !isAdmin && !isHr) {
    throw Object.assign(new Error('Only an Admin or HR user can hide an employee request'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }

  const requestedCompanyId = req.company?._id
    || req.header?.('x-company-id')
    || req.query?.companyId;
  if (requestedCompanyId && !isObjectId(String(requestedCompanyId))) {
    throw Object.assign(new Error('Invalid company ID'), {
      statusCode: 400,
      errorCode: 'INVALID_COMPANY_ID',
    });
  }
  if (requestedCompanyId && targetCompanyId
      && String(requestedCompanyId) !== String(targetCompanyId)) {
    throw Object.assign(new Error('Employee request is outside the selected company'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }

  const allowedCompanyIds = [
    req.user.companyId,
    ...(Array.isArray(req.user.companyAccess)
      ? req.user.companyAccess
        .filter((access) => {
          const role = normalizeRole(access?.role);
          return access && access.isActive !== false
            && (role === 'admin' || role === 'superadmin' || role === 'hr');
        })
        .map((access) => access.companyId)
      : []),
  ].filter(Boolean).map(String);
  if (isSuperAdmin || (isAdmin && !allowedCompanyIds.length)) return;

  const effectiveCompanyId = requestedCompanyId || targetCompanyId;
  if (!effectiveCompanyId) {
    if (isHr && !allowedCompanyIds.length) return;
    throw Object.assign(new Error('An authorized company context is required'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }
  if (!allowedCompanyIds.includes(String(effectiveCompanyId))) {
    throw Object.assign(new Error('Employee request is outside your company scope'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }
};

const getLinkedEmployee = async (userId) => {
  const employees = await Employee.find({
    $or: [
      { userID: userId },
      { userId },
      { user: userId },
    ],
  })
    .setOptions({ includeDeleted: true, includeArchived: true })
    .limit(2)
    .lean();
  if (employees.length > 1) {
    throw Object.assign(new Error('The selected request is linked to multiple employee records'), {
      statusCode: 409,
      errorCode: 'AMBIGUOUS_EMPLOYEE_USER_LINK',
    });
  }
  return employees[0] || null;
};

const getLinkedUser = async (employee) => {
  const ids = [...new Set(
    [employee.userID, employee.userId, employee.user]
      .filter(Boolean)
      .map(String),
  )];
  if (ids.length > 1) {
    throw Object.assign(new Error('Employee has conflicting user references'), {
      statusCode: 409,
      errorCode: 'AMBIGUOUS_EMPLOYEE_USER_LINK',
    });
  }
  if (!ids.length) return null;
  return User.findById(ids[0]).lean();
};

const assertHideRequestCompanyAccess = (req, user, employees) => {
  const roles = [req.user.role, ...(Array.isArray(req.user.roles) ? req.user.roles : [])]
    .map(normalizeRole);
  const isSuperAdmin = roles.includes('superadmin') || roles.includes('superadministrator');
  const isAdmin = roles.includes('admin') || roles.includes('administrator');
  const isHr = roles.some((role) => role === 'hr' || role.startsWith('hr') || role.includes('humanresource'));
  if (!isSuperAdmin && !isAdmin && !isHr) {
    throw Object.assign(new Error('Only an Admin or HR user can hide an employee request'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }

  const requestedCompanyId = req.company?._id
    || req.header?.('x-company-id')
    || req.query?.companyId;
  if (requestedCompanyId && !isObjectId(String(requestedCompanyId))) {
    throw Object.assign(new Error('Invalid company ID'), {
      statusCode: 400,
      errorCode: 'INVALID_COMPANY_ID',
    });
  }

  const targetCompanyIds = [...new Set(
    [user.companyId, ...employees.map((employee) => employee.companyId)]
      .filter(Boolean)
      .map(String),
  )];
  if (targetCompanyIds.length > 1) {
    throw Object.assign(new Error('Employee request and linked employees have conflicting organizations'), {
      statusCode: 409,
      errorCode: 'EMPLOYEE_ORGANIZATION_MISMATCH',
    });
  }
  const targetCompanyId = targetCompanyIds[0] || null;

  if (requestedCompanyId && targetCompanyId
      && String(requestedCompanyId) !== targetCompanyId) {
    throw Object.assign(new Error('Employee request is outside the selected company'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }

  if (isSuperAdmin) return;

  const allowedCompanyIds = [
    req.user.companyId,
    ...(Array.isArray(req.user.companyAccess)
      ? req.user.companyAccess
        .filter((access) => {
          const role = normalizeRole(access?.role);
          return access && access.isActive !== false
            && (role === 'admin' || role === 'superadmin' || role === 'hr');
        })
        .map((access) => access.companyId)
      : []),
  ].filter(Boolean).map(String);

  const effectiveCompanyId = requestedCompanyId || targetCompanyId;
  if (!effectiveCompanyId || !targetCompanyId || !allowedCompanyIds.includes(String(effectiveCompanyId))) {
    throw Object.assign(new Error('Employee request is outside your company scope'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_DELETE_FORBIDDEN',
    });
  }
};

const hideEmployeeRequestByUserId = async (req, requestUserId) => {
  if (!req.user) {
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401, errorCode: 'UNAUTHORIZED' });
  }
  if (!requestUserId || !isObjectId(String(requestUserId))) {
    throw Object.assign(new Error('A valid user ID is required'), {
      statusCode: 400,
      errorCode: 'INVALID_USER_ID',
    });
  }

  const user = await User.findById(requestUserId)
    .setOptions({ includeHidden: true })
    .lean();
  if (!user) {
    throw Object.assign(new Error('Employee request was not found'), {
      statusCode: 404,
      errorCode: 'EMPLOYEE_REQUEST_NOT_FOUND',
    });
  }

  const employees = await Employee.find({
    $or: [
      { userID: user._id },
      { userId: user._id },
      { user: user._id },
    ],
  })
    .setOptions({ includeDeleted: true, includeArchived: true })
    .select('_id companyId isHiddenFromOperations hiddenFromOperationsAt')
    .lean();
  assertHideRequestCompanyAccess(req, user, employees);

  const actorId = req.user._id || req.user.id || req.user.userId;
  if (!actorId || !isObjectId(String(actorId))) {
    throw Object.assign(new Error('Authenticated actor ID is invalid'), {
      statusCode: 401,
      errorCode: 'UNAUTHORIZED',
    });
  }

  const now = new Date();
  const marker = {
    isHiddenFromOperations: true,
    hiddenFromOperationsAt: now,
    hiddenFromOperationsBy: actorId,
  };
  const userResult = user.isHiddenFromOperations === true
    ? { modifiedCount: 0 }
    : await User.updateOne(
      { _id: user._id, isHiddenFromOperations: { $ne: true } },
      { $set: marker },
      { timestamps: false },
    );
  const employeeResult = employees.length
    ? await Employee.updateMany(
      {
        _id: { $in: employees.map((employee) => employee._id) },
        isHiddenFromOperations: { $ne: true },
      },
      { $set: marker },
      { timestamps: false },
    )
    : { modifiedCount: 0 };
  const changed = userResult.modifiedCount > 0 || employeeResult.modifiedCount > 0;

  const auditEntityId = String(user._id);
  const existingAudit = await AuditLog.exists({
    actionType: 'EMPLOYEE_REQUEST_HIDDEN',
    entityType: 'EmployeeRequest',
    entityId: auditEntityId,
  });
  if (changed || !existingAudit) {
    const { invalidateEmployeeVisibilityCache } = require('../controllers/employeePanelController');
    invalidateEmployeeVisibilityCache();
    await recordAuditEvent({
      req,
      companyId: user.companyId || employees[0]?.companyId || null,
      module: 'EMPLOYEE',
      action: 'HIDE',
      actionType: 'EMPLOYEE_REQUEST_HIDDEN',
      entityId: auditEntityId,
      entityType: 'EmployeeRequest',
      description: 'Employee request hidden from operational applications',
      oldValues: { isHiddenFromOperations: !changed },
      newValues: { isHiddenFromOperations: true },
      metadata: {
        requestId: auditEntityId,
        employeeIds: employees.map((employee) => String(employee._id)),
      },
    });
  }

  return {
    userId: auditEntityId,
    employeeIds: employees.map((employee) => String(employee._id)),
    isHiddenFromOperations: true,
    alreadyHidden: !changed,
  };
};

const softDeleteEmployeeRequest = async (req) => {
  if (!req.user) {
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401, errorCode: 'UNAUTHORIZED' });
  }

  const requestId = req.params?.employeeId || req.params?.id || req.body?.employeeId;
  if (!requestId || !isObjectId(String(requestId))) {
    throw Object.assign(new Error('A valid employee request ID is required'), {
      statusCode: 400,
      errorCode: 'INVALID_EMPLOYEE_REQUEST_ID',
    });
  }

  const id = new mongoose.Types.ObjectId(String(requestId));
  const selectedUser = await User.findById(id).lean();
  let user = selectedUser;
  let employee = selectedUser ? await getLinkedEmployee(selectedUser._id) : null;

  if (!selectedUser) {
    employee = await Employee.findById(id)
      .setOptions({ includeDeleted: true, includeArchived: true })
      .lean();
    if (employee) user = await getLinkedUser(employee);
  }
  if (!user && !employee) {
    throw Object.assign(new Error('Employee request or employee record was not found'), {
      statusCode: 404,
      errorCode: 'EMPLOYEE_REQUEST_NOT_FOUND',
    });
  }

  const companyIds = [...new Set(
    [user?.companyId, employee?.companyId].filter(Boolean).map(String),
  )];
  if (companyIds.length > 1) {
    throw Object.assign(new Error('Employee request and employee record have conflicting organizations'), {
      statusCode: 409,
      errorCode: 'EMPLOYEE_ORGANIZATION_MISMATCH',
    });
  }
  const companyId = companyIds[0] || null;
  assertCompanyAccess(req, companyId);

  const now = new Date();
  const actorId = req.user._id || req.user.id || req.user.userId;
  let changed = false;

  if (user?.isDeleted !== true) {
    const result = await User.updateOne(
      { _id: user._id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: now, deletedBy: actorId || null } },
    );
    changed = changed || result.modifiedCount > 0;
  }
  if (employee && employee.isDeleted !== true) {
    const result = await Employee.updateOne(
      { _id: employee._id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: now, deletedBy: actorId || null } },
    );
    changed = changed || result.modifiedCount > 0;
  }

  const auditEntityId = String(user?._id || employee?._id);
  const existingAudit = await AuditLog.exists({
    actionType: 'EMPLOYEE_REQUEST_HIDDEN',
    entityType: user ? 'EmployeeRequest' : 'Employee',
    entityId: auditEntityId,
  });
  if (changed || !existingAudit) {
    const { invalidateEmployeeVisibilityCache } = require('../controllers/employeePanelController');
    invalidateEmployeeVisibilityCache();
    await recordAuditEvent({
      req,
      companyId,
      module: 'EMPLOYEE',
      action: 'HIDE',
      actionType: 'EMPLOYEE_REQUEST_HIDDEN',
      entityId: auditEntityId,
      entityType: user ? 'EmployeeRequest' : 'Employee',
      description: 'Employee request hidden from operational applications',
      oldValues: { isDeleted: !changed },
      newValues: { isDeleted: true },
      metadata: {
        requestId: user ? String(user._id) : null,
        employeeId: employee ? String(employee._id) : null,
      },
    });
  }

  return {
    requestId: user ? String(user._id) : null,
    employeeId: employee ? String(employee._id) : null,
    isDeleted: true,
    alreadyDeleted: !changed,
  };
};

module.exports = { softDeleteEmployeeRequest, hideEmployeeRequestByUserId };
