const Employee = require('../models/Employee');
const Department = require('../models/Department');
const User = require('../models/User');
const mongoose = require('mongoose');
const {
  excludeInactiveLinkedUsers,
  getActiveEmployeeFilter,
} = require('./employeeDirectory.service');
const {
  assertRegistrationContactUnique,
  DUPLICATE_CONTACT_MESSAGE,
} = require('./registrationContact.service');

const fail = (message, statusCode = 400, errorCode) =>
  Object.assign(new Error(message), { statusCode, errorCode });

const id = (val) => val?.toString() || null;

const shape = (emp, detail = false) => ({
  id: id(emp._id),
  companyId: id(emp.companyId),
  employeeCode: emp.employeeCode,
  firstName: emp.firstName,
  middleName: emp.middleName || '',
  lastName: emp.lastName || '',
  fullName: emp.fullName,
  email: emp.email || null,
  phone: emp.phone || null,
  dateOfJoining: emp.dateOfJoining,
  designation: emp.designation || null,
  departmentId: id(emp.departmentId),
  userId: id(emp.userId),
  status: emp.status,
  employeeStatus: emp.employeeStatus || (emp.isDeactivated || String(emp.status || '').toLowerCase() === 'inactive' ? 'Inactive' : 'Active'),
  isDeactivated: Boolean(
    emp.isDeactivated ||
    String(emp.employeeStatus || '').toLowerCase() === 'inactive' ||
    String(emp.status || '').toLowerCase() === 'inactive'
  ),
  isActive: !Boolean(
    emp.isDeactivated ||
    String(emp.employeeStatus || '').toLowerCase() === 'inactive' ||
    String(emp.status || '').toLowerCase() === 'inactive'
  ),
  deactivatedAt: emp.deactivatedAt || null,
  deactivationReason: emp.deactivationReason || null,
  reactivatedAt: emp.reactivatedAt || null,
  createdAt: emp.createdAt,
  updatedAt: emp.updatedAt,
  ...(detail ? {
    address: emp.address || {},
    emergencyContact: emp.emergencyContact || {}
  } : {})
});

const createEmployee = async (data, creatorId) => {
  const {
    companyId,
    employeeCode,
    firstName,
    middleName,
    lastName,
    email,
    phone,
    dateOfJoining,
    designation,
    departmentId,
    userId,
    status,
    address,
    emergencyContact
  } = data;

  try {
    await assertRegistrationContactUnique({
      email,
      phone,
      allowLinkedUserId: userId,
    });
  } catch (error) {
    if (error.errorCode === 'DUPLICATE_CONTACT') {
      throw fail(DUPLICATE_CONTACT_MESSAGE, 409, 'DUPLICATE_CONTACT');
    }
    throw error;
  }

  // 1. Verify unique employeeCode in this company
  const existingCode = await Employee.findOne({
    companyId,
    employeeCode: employeeCode.trim().toUpperCase()
  }).setOptions({ includeDeleted: true, includeArchived: true });
  if (existingCode) {
    throw fail('Employee code already exists for this company', 400, 'DUPLICATE_EMPLOYEE_CODE');
  }

  // 2. Verify unique email in this company if email is provided
  if (email && email.trim() !== '') {
    const existingEmail = await Employee.findOne({
      companyId,
      email: email.trim().toLowerCase()
    }).setOptions({ includeDeleted: true, includeArchived: true });
    if (existingEmail) {
      throw fail('Employee email already exists for this company', 400, 'DUPLICATE_EMPLOYEE_EMAIL');
    }
  }

  // 3. Verify departmentId belongs to the same company if provided
  if (departmentId) {
    const dept = await Department.findOne({ _id: departmentId, companyId });
    if (!dept) {
      throw fail('Department not found or does not belong to this company', 400, 'INVALID_DEPARTMENT');
    }
  }

  // 4. Verify userId exists and has access to the company if provided
  if (userId) {
    const user = await User.findById(userId);
    if (!user) {
      throw fail('Linked user not found', 400, 'INVALID_USER');
    }
    const hasAccess =
      id(user.companyId) === id(companyId) ||
      (user.companyAccess || []).some((a) => id(a.companyId) === id(companyId));
    if (!hasAccess) {
      throw fail('Linked user does not have access to this company', 400, 'INVALID_USER_COMPANY');
    }
  }

  const emp = await Employee.create({
    companyId,
    employeeCode: employeeCode.trim().toUpperCase(),
    firstName: firstName.trim(),
    middleName: middleName ? middleName.trim() : '',
    lastName: lastName ? lastName.trim() : '',
    email: email && email.trim() !== '' ? email.trim().toLowerCase() : null,
    phone: phone ? phone.trim() : null,
    dateOfJoining: new Date(dateOfJoining),
    designation: designation ? designation.trim() : null,
    departmentId: departmentId || null,
    userId: userId || null,
    status: status || 'ACTIVE',
    address: address || {},
    emergencyContact: emergencyContact || {}
  });

  return shape(emp, true);
};

const listEmployees = async (companyId, query = {}) => {
  const filter = { companyId, isDeleted: { $ne: true } };
  if (query.status) {
    const qStatus = String(query.status).trim().toUpperCase();
    if (qStatus === 'ACTIVE') {
      filter.$and = [
        { status: 'ACTIVE' },
        { isDeactivated: { $ne: true } }
      ];
    } else if (qStatus === 'INACTIVE') {
      filter.$or = [
        { status: 'INACTIVE' },
        { isDeactivated: true }
      ];
    } else {
      filter.status = query.status;
    }
  }
  if (query.departmentId) {
    filter.departmentId = query.departmentId;
  }

  const employeeFilter = await excludeInactiveLinkedUsers({
    $and: [
      filter,
      getActiveEmployeeFilter(),
    ],
  });

  const page = query.page || 1;
  const limit = query.limit || 20;

  const [items, total] = await Promise.all([
    Employee.find(employeeFilter)
      .sort({ firstName: 1, lastName: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Employee.countDocuments(employeeFilter)
  ]);

  return {
    items: items.map((item) => shape(item)),
    pagination: { page, limit, total }
  };
};

const getEmployeeDocument = async (empId) => {
  if (!mongoose.isValidObjectId(empId)) {
    throw fail('Employee not found', 404, 'EMPLOYEE_NOT_FOUND');
  }
  const emp = await Employee.findById(empId);
  if (!emp) {
    throw fail('Employee not found', 404, 'EMPLOYEE_NOT_FOUND');
  }
  return emp;
};

const updateEmployee = async (emp, changes) => {
  const companyId = emp.companyId;

  // 1. Verify unique email if email is being updated
  if (changes.email && changes.email.trim().toLowerCase() !== id(emp.email)) {
    const existingEmail = await Employee.findOne({
      companyId,
      email: changes.email.trim().toLowerCase()
    }).setOptions({ includeDeleted: true, includeArchived: true });
    if (existingEmail) {
      throw fail('Employee email already exists for this company', 400, 'DUPLICATE_EMPLOYEE_EMAIL');
    }
  }

  // 2. Verify departmentId if it is being updated
  if (changes.departmentId && id(changes.departmentId) !== id(emp.departmentId)) {
    const dept = await Department.findOne({ _id: changes.departmentId, companyId });
    if (!dept) {
      throw fail('Department not found or does not belong to this company', 400, 'INVALID_DEPARTMENT');
    }
  }

  // 3. Verify userId if it is being updated
  if (changes.userId && id(changes.userId) !== id(emp.userId)) {
    const user = await User.findById(changes.userId);
    if (!user) {
      throw fail('Linked user not found', 400, 'INVALID_USER');
    }
    const hasAccess =
      id(user.companyId) === id(companyId) ||
      (user.companyAccess || []).some((a) => id(a.companyId) === id(companyId));
    if (!hasAccess) {
      throw fail('Linked user does not have access to this company', 400, 'INVALID_USER_COMPANY');
    }
  }

  // Apply changes (preventing manual modification of companyId and employeeCode)
  delete changes.companyId;
  delete changes.employeeCode;

  // Address and EmergencyContact update merging
  if (changes.address) {
    changes.address = { ...(emp.address?.toObject() || {}), ...changes.address };
  }
  if (changes.emergencyContact) {
    changes.emergencyContact = {
      ...(emp.emergencyContact?.toObject() || {}),
      ...changes.emergencyContact
    };
  }

  Object.assign(emp, changes);
  await emp.save();

  return shape(emp, true);
};

module.exports = {
  createEmployee,
  listEmployees,
  getEmployeeDocument,
  updateEmployee,
  shape
};
