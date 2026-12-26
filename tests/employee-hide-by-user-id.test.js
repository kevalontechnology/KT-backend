const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { generateAccessToken } = require('../utils/jwt');

const User = require('../models/User');
const Employee = require('../models/Employee');
const Company = require('../models/Company');
const EmployeeHistory = require('../models/EmployeeHistory');
const AuditLog = require('../models/AuditLog');
require('../models/FinancialYear');
const userRoutes = require('../routes/userRoutes');
const employeeRoutes = require('../routes/employeeRoutes');
const authController = require('../controllers/auth.controller');

jest.mock('../utils/sendNotification', () => ({ notify: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120000);

describe('hide employee request by stable User ID', () => {
  let mongo;
  let app;
  let admin;
  let companyId;
  let adminToken;
  let phoneCounter = 1;

  const createUser = (overrides = {}) => User.create({
    name: `Hide Test User ${new mongoose.Types.ObjectId()}`,
    email: `hide-${new mongoose.Types.ObjectId()}@example.com`,
    phoneNumber: `555${String(++phoneCounter).padStart(7, '0')}`,
    password: 'TestPassword123!',
    role: 'employee',
    companyId,
    ...overrides,
  });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    companyId = (await Company.create({ name: 'Hide Test Company' }))._id;
    admin = await User.create({
      name: 'Hide Test Admin',
      email: 'hide-admin@example.com',
      phoneNumber: '5550000001',
      password: 'TestPassword123!',
      role: 'admin',
      isApproved: true,
      isActive: true,
      companyId,
    });
    adminToken = generateAccessToken({ userId: String(admin._id), role: 'admin' });

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const role = req.header('x-test-role');
      if (role) {
        req.user = {
          _id: admin._id,
          role,
          companyId: admin.companyId,
        };
      }
      next();
    });
    app.use('/api/users', userRoutes);
    app.use('/api/employee', employeeRoutes);
    app.use('/api/employees', employeeRoutes);
    app.post('/api/auth/login', authController.login);
  });

  beforeEach(async () => {
    await Promise.all([
      Employee.deleteMany({}),
      User.deleteMany({ _id: { $ne: admin._id } }),
      EmployeeHistory.deleteMany({}),
      AuditLog.collection.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('hides only the selected user and stable-linked employees, preserving status and history', async () => {
    const selected = await createUser({
      isApproved: false,
      status: 'rejected',
      isActive: false,
      isDeactivated: true,
      refreshTokens: [{
        tokenHash: 'unchanged-refresh-token-hash',
        expiresAt: new Date(Date.now() + 60_000),
      }],
    });
    const unrelated = await createUser({ isApproved: true, isActive: true });

    const selectedEmployee = await Employee.create({
      companyId,
      userID: selected._id,
      employeeID: 'DUPLICATE-CODE',
      employeeCode: 'DUPLICATE-CODE',
      name: 'Same Name',
      email: selected.email,
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
    });
    const unrelatedEmployee = await Employee.create({
      companyId,
      userID: unrelated._id,
      employeeID: 'DUPLICATE-CODE',
      employeeCode: 'DUPLICATE-CODE',
      name: 'Same Name',
      email: unrelated.email,
    });
    const history = await EmployeeHistory.create({
      employeeID: selectedEmployee._id,
      action: 'created',
      message: 'Retained onboarding history',
      actionBy: admin._id,
    });

    const beforeUser = await User.findById(selected._id)
      .select('+password +passwordHash')
      .lean();
    const response = await request(app)
      .delete(`/api/users/${selected._id}/hide`)
      .set('x-test-role', 'admin');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: {
        userId: String(selected._id),
        employeeIds: [String(selectedEmployee._id)],
        isHiddenFromOperations: true,
        alreadyHidden: false,
      },
    });

    const afterUser = await User.findById(selected._id)
      .setOptions({ includeHidden: true })
      .select('+password +passwordHash')
      .lean();
    const afterEmployee = await Employee.findById(selectedEmployee._id)
      .setOptions({ includeDeleted: true })
      .lean();
    expect(afterUser).toMatchObject({
      isHiddenFromOperations: true,
      isApproved: beforeUser.isApproved,
      isActive: beforeUser.isActive,
      isDeactivated: beforeUser.isDeactivated,
      status: beforeUser.status,
      password: beforeUser.password,
      passwordHash: beforeUser.passwordHash,
      refreshTokens: beforeUser.refreshTokens,
    });
    expect(afterUser.hiddenFromOperationsAt).toBeInstanceOf(Date);
    expect(String(afterUser.hiddenFromOperationsBy)).toBe(String(admin._id));
    expect(afterEmployee).toMatchObject({
      isHiddenFromOperations: true,
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      isDeleted: false,
    });
    expect(afterEmployee.hiddenFromOperationsAt).toBeInstanceOf(Date);
    expect(String(afterEmployee.hiddenFromOperationsBy)).toBe(String(admin._id));

    expect(await User.findById(selected._id)).toBeNull();
    expect(await Employee.findById(selectedEmployee._id)).toBeNull();
    expect(await User.countDocuments({ _id: selected._id })).toBe(0);
    expect(await Employee.countDocuments({ _id: selectedEmployee._id })).toBe(0);
    expect(await User.findById(unrelated._id)).not.toBeNull();
    expect(await Employee.findById(unrelatedEmployee._id)).not.toBeNull();

    const userList = await request(app).get('/api/users/all');
    expect(userList.body).toMatchObject({ success: true });
    expect(userList.body.users.map((user) => String(user._id))).not.toContain(String(selected._id));
    const pendingUserList = await request(app).get('/api/users/pending');
    expect(pendingUserList.status).toBe(200);
    expect(pendingUserList.body.users.map((user) => String(user._id))).not.toContain(String(selected._id));

    const employeeList = await request(app)
      .get('/api/employee/list')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(employeeList.status).toBe(200);
    expect(employeeList.body.employees.map((employee) => String(employee._id)))
      .not.toContain(String(selectedEmployee._id));
    const employeeAliasList = await request(app)
      .get('/api/employees/list')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(employeeAliasList.status).toBe(200);
    expect(employeeAliasList.body.employees.map((employee) => String(employee._id)))
      .not.toContain(String(selectedEmployee._id));

    const historyResponse = await request(app).get('/api/employee/history');
    expect(historyResponse.status).toBe(200);
    expect(historyResponse.body.data.some((entry) =>
      String(entry._id) === String(history._id)
      && String(entry.employeeID?._id) === String(selectedEmployee._id)
    )).toBe(true);
    expect(await EmployeeHistory.exists({ _id: history._id })).not.toBeNull();

    const audit = await AuditLog.findOne({
      actionType: 'EMPLOYEE_REQUEST_HIDDEN',
      entityId: String(selected._id),
    }).lean();
    expect(audit).toMatchObject({
      userId: admin._id,
      entityType: 'EmployeeRequest',
      newValues: { isHiddenFromOperations: true },
    });
    expect(audit.timestamp).toBeInstanceOf(Date);

    const retry = await request(app)
      .delete(`/api/users/${selected._id}/hide`)
      .set('x-test-role', 'admin');
    expect(retry.status).toBe(200);
    expect(retry.body.data.alreadyHidden).toBe(true);
    expect(await AuditLog.countDocuments({ actionType: 'EMPLOYEE_REQUEST_HIDDEN' })).toBe(1);
  });

  test('handles legacy relationship fields and users without a linked Employee', async () => {
    const legacyUserField = await createUser({ isApproved: true, isActive: true });
    const legacyUserIdField = await createUser({ isApproved: true, isActive: true });
    const missingEmployee = await createUser({ isApproved: false, isActive: false });
    const legacyEmployee = await Employee.create({
      companyId,
      user: legacyUserField._id,
      employeeID: 'LEGACY-CODE',
      employeeCode: 'LEGACY-CODE',
      name: 'Legacy Employee',
      email: legacyUserField.email,
    });
    const unrelatedOrphanEmployee = await Employee.create({
      companyId,
      employeeID: legacyEmployee.employeeID,
      employeeCode: legacyEmployee.employeeCode,
      name: legacyEmployee.name,
      email: missingEmployee.email,
    });
    const legacyUserIdEmployee = await Employee.create({
      companyId,
      userId: legacyUserIdField._id,
      employeeID: 'LEGACY-USER-ID',
      employeeCode: 'LEGACY-USER-ID',
      name: 'Legacy UserId Employee',
      email: legacyUserIdField.email,
    });

    const linkedResponse = await request(app)
      .delete(`/api/users/${legacyUserField._id}/hide`)
      .set('x-test-role', 'admin');
    const legacyUserIdResponse = await request(app)
      .delete(`/api/users/${legacyUserIdField._id}/hide`)
      .set('x-test-role', 'admin');
    const noEmployeeResponse = await request(app)
      .delete(`/api/users/${missingEmployee._id}/hide`)
      .set('x-test-role', 'admin');

    expect(linkedResponse.status).toBe(200);
    expect(linkedResponse.body.data.employeeIds).toEqual([String(legacyEmployee._id)]);
    expect(legacyUserIdResponse.status).toBe(200);
    expect(legacyUserIdResponse.body.data.employeeIds).toEqual([String(legacyUserIdEmployee._id)]);
    expect(noEmployeeResponse.status).toBe(200);
    expect(noEmployeeResponse.body.data).toMatchObject({
      userId: String(missingEmployee._id),
      employeeIds: [],
      isHiddenFromOperations: true,
    });
    expect(await Employee.findById(legacyEmployee._id)).toBeNull();
    expect((await Employee.findById(unrelatedOrphanEmployee._id)).isHiddenFromOperations).toBe(false);
    expect(await Employee.findById(legacyUserIdEmployee._id)).toBeNull();
    expect(await User.findById(missingEmployee._id)).toBeNull();

    const loginResponse = await request(app)
      .post('/api/users/login')
      .send({ email: legacyUserField.email, password: 'TestPassword123!' });
    expect(loginResponse.status).toBe(200);
    expect(loginResponse.body.success).toBe(true);
    const financeLoginResponse = await request(app)
      .post('/api/auth/login')
      .send({ email: legacyUserField.email, password: 'TestPassword123!' });
    expect(financeLoginResponse.status).toBe(200);
    expect(financeLoginResponse.body.success).toBe(true);
    expect(await Employee.collection.countDocuments({
      $or: [
        { userID: legacyUserField._id },
        { userId: legacyUserField._id },
        { user: legacyUserField._id },
      ],
    })).toBe(1);
  });

  test('rejects unauthenticated, unauthorized, and cross-company requests', async () => {
    const otherCompany = (await Company.create({ name: 'Other Company' }))._id;
    const target = await createUser({ companyId: otherCompany });

    const unauthenticated = await request(app).delete(`/api/users/${target._id}/hide`);
    const unauthorized = await request(app)
      .delete(`/api/users/${target._id}/hide`)
      .set('x-test-role', 'employee');
    const crossCompany = await request(app)
      .delete(`/api/users/${target._id}/hide`)
      .set('x-test-role', 'admin');

    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body.success).toBe(false);
    expect(unauthorized.status).toBe(403);
    expect(unauthorized.body.success).toBe(false);
    expect(crossCompany.status).toBe(403);
    expect(crossCompany.body.success).toBe(false);
    expect((await User.findById(target._id)).isHiddenFromOperations).toBe(false);
  });
});
