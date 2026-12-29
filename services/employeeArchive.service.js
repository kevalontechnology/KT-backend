const mongoose = require('mongoose');
const Employee = require('../models/Employee');
const { recordAuditEvent } = require('./auditLog.service');

const normalizeRole = (role) => String(role || '')
  .trim()
  .toLowerCase()
  .replace(/[\s_-]+/g, '');

const isAdminRole = (role) => {
  const normalizedRole = normalizeRole(role);
  return normalizedRole.includes('admin')
    && !normalizedRole.startsWith('hr')
    && !normalizedRole.includes('humanresource');
};

const isObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value || ''));

const getArchivedEmployeeUserIds = async () => {
  const employees = await Employee.find({ isArchived: true })
    .setOptions({ includeArchived: true, includeDeleted: true, includeHidden: true })
    .select('userID userId user')
    .lean();

  return [...new Set(employees.flatMap((employee) => [
    employee.userID,
    employee.userId,
    employee.user,
  ]).filter(Boolean).map(String))];
};

const excludeArchivedEmployeeUsers = async (filter = {}) => {
  const archivedUserIds = await getArchivedEmployeeUserIds();
  if (!archivedUserIds.length) return filter;

  return {
    $and: [
      filter,
      { _id: { $nin: archivedUserIds } },
    ],
  };
};

const assertArchiveAccess = (req, companyId) => {
  const roleValues = [
    req.user?.role,
    ...(Array.isArray(req.user?.roles) ? req.user.roles : []),
    ...(Array.isArray(req.user?.companyAccess)
      ? req.user.companyAccess
        .filter((access) => access && access.isActive !== false)
        .map((access) => access.role)
      : []),
  ];
  const roles = roleValues.map(normalizeRole);
  const isSuperAdmin = roles.includes('superadmin') || roles.includes('superadministrator');
  if (!isSuperAdmin && !roleValues.some(isAdminRole)) {
    throw Object.assign(new Error('Only Admin users can archive or restore employees'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_ARCHIVE_FORBIDDEN',
    });
  }

  const requestedCompanyId = req.company?._id
    || req.header?.('x-company-id')
    || req.query?.companyId;
  if (requestedCompanyId && !isObjectId(requestedCompanyId)) {
    throw Object.assign(new Error('Invalid company ID'), {
      statusCode: 400,
      errorCode: 'INVALID_COMPANY_ID',
    });
  }
  if (requestedCompanyId && companyId
      && String(requestedCompanyId) !== String(companyId)) {
    throw Object.assign(new Error('Employee is outside the selected company'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_ARCHIVE_FORBIDDEN',
    });
  }
  if (isSuperAdmin) return;

  const allowedCompanyIds = [
    req.user?.companyId,
    ...(Array.isArray(req.user?.companyAccess)
      ? req.user.companyAccess
        .filter((access) => access && access.isActive !== false
          && isAdminRole(access.role))
        .map((access) => access.companyId)
      : []),
  ].filter(Boolean).map(String);

  const effectiveCompanyId = requestedCompanyId || companyId;
  if (!effectiveCompanyId || !companyId
      || !allowedCompanyIds.includes(String(effectiveCompanyId))) {
    throw Object.assign(new Error('Employee is outside your company scope'), {
      statusCode: 403,
      errorCode: 'EMPLOYEE_ARCHIVE_FORBIDDEN',
    });
  }
};

const setEmployeeArchived = async (req, userId, shouldArchive) => {
  if (!req.user) {
    throw Object.assign(new Error('Unauthorized'), {
      statusCode: 401,
      errorCode: 'UNAUTHORIZED',
    });
  }
  if (!isObjectId(userId)) {
    throw Object.assign(new Error('A valid User ObjectId is required'), {
      statusCode: 400,
      errorCode: 'INVALID_USER_ID',
    });
  }

  const linkedEmployees = await Employee.find({
    $or: [
      { userID: userId },
      { userId },
      { user: userId },
    ],
  })
    .setOptions({ includeArchived: true, includeHidden: true })
    .limit(2)
    .lean();
  if (linkedEmployees.length > 1) {
    throw Object.assign(new Error('The selected User is linked to multiple Employee records'), {
      statusCode: 409,
      errorCode: 'AMBIGUOUS_EMPLOYEE_USER_LINK',
    });
  }
  const employee = linkedEmployees[0];
  if (!employee) {
    throw Object.assign(new Error('No Employee record is linked to the selected User'), {
      statusCode: 404,
      errorCode: 'EMPLOYEE_NOT_FOUND',
    });
  }
  assertArchiveAccess(req, employee.companyId);

  const actorId = req.user._id || req.user.id || req.user.userId;
  if (!isObjectId(actorId)) {
    throw Object.assign(new Error('Authenticated actor ID is invalid'), {
      statusCode: 401,
      errorCode: 'UNAUTHORIZED',
    });
  }

  const currentArchivedState = employee.isArchived === true;
  const alreadyInRequestedState = currentArchivedState === shouldArchive;
  if (alreadyInRequestedState) {
    return {
      employeeId: String(employee._id),
      userId: String(userId),
      isArchived: shouldArchive,
      alreadyInRequestedState: true,
      archivedAt: employee.archivedAt || null,
      archivedBy: employee.archivedBy ? String(employee.archivedBy) : null,
    };
  }

  const now = new Date();
  const oldValues = {
    isArchived: Boolean(employee.isArchived),
    archivedAt: employee.archivedAt || null,
    archivedBy: employee.archivedBy || null,
  };
  const update = shouldArchive
    ? {
      isArchived: true,
      archivedAt: now,
      archivedBy: actorId,
    }
    : {
      isArchived: false,
      archivedAt: null,
      archivedBy: null,
    };
  const result = await Employee.updateOne(
    {
      _id: employee._id,
      ...(currentArchivedState
        ? { isArchived: true }
        : {
          $or: [
            { isArchived: false },
            { isArchived: { $exists: false } },
            { isArchived: null },
          ],
        }),
      isDeleted: { $ne: true },
    },
    { $set: update },
  ).setOptions({ includeArchived: true, includeHidden: true });

  if (result.modifiedCount !== 1) {
    const currentEmployee = await Employee.findById(employee._id)
      .setOptions({ includeArchived: true })
      .lean();
    if (!currentEmployee) {
      throw Object.assign(new Error('Employee not found'), {
        statusCode: 404,
        errorCode: 'EMPLOYEE_NOT_FOUND',
      });
    }
    if ((currentEmployee.isArchived === true) === shouldArchive) {
      return {
        employeeId: String(currentEmployee._id),
        userId: String(userId),
        isArchived: shouldArchive,
        alreadyInRequestedState: true,
        archivedAt: currentEmployee.archivedAt || null,
        archivedBy: currentEmployee.archivedBy ? String(currentEmployee.archivedBy) : null,
      };
    }
    throw Object.assign(new Error('Employee archive state changed concurrently; retry the request'), {
      statusCode: 409,
      errorCode: 'EMPLOYEE_ARCHIVE_CONFLICT',
    });
  }

  try {
    await recordAuditEvent({
      req,
      companyId: employee.companyId || req.user.companyId || null,
      module: 'EMPLOYEE',
      action: shouldArchive ? 'ARCHIVE' : 'RESTORE',
      actionType: shouldArchive ? 'EMPLOYEE_ARCHIVED' : 'EMPLOYEE_RESTORED',
      entityType: 'Employee',
      entityId: employee._id,
      description: shouldArchive
        ? `Employee ${employee.employeeID || employee._id} archived`
        : `Employee ${employee.employeeID || employee._id} restored`,
      oldValues,
      newValues: update,
    });
  } catch (auditError) {
    let rollbackResult;
    try {
      rollbackResult = await Employee.updateOne(
        {
          _id: employee._id,
          isArchived: shouldArchive,
          archivedAt: shouldArchive ? now : null,
          archivedBy: shouldArchive ? actorId : null,
        },
        { $set: oldValues },
      ).setOptions({ includeArchived: true, includeHidden: true });
    } catch (rollbackError) {
      throw Object.assign(new Error(
        `Audit logging failed and archive rollback failed: ${rollbackError.message}`,
      ), {
        statusCode: 500,
        errorCode: 'EMPLOYEE_ARCHIVE_AUDIT_ROLLBACK_FAILED',
      });
    }

    if (rollbackResult.modifiedCount !== 1) {
      throw Object.assign(new Error('Audit logging failed and the archive state could not be rolled back'), {
        statusCode: 500,
        errorCode: 'EMPLOYEE_ARCHIVE_AUDIT_ROLLBACK_FAILED',
      });
    }
    throw auditError;
  }

  return {
    employeeId: String(employee._id),
    userId: String(userId),
    isArchived: shouldArchive,
    alreadyInRequestedState: false,
    archivedAt: shouldArchive ? now : null,
    archivedBy: shouldArchive ? String(actorId) : null,
  };
};

module.exports = {
  setEmployeeArchived,
  getArchivedEmployeeUserIds,
  excludeArchivedEmployeeUsers,
};
