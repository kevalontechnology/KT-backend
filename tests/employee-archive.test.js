const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/User');
const Employee = require('../models/Employee');
const Company = require('../models/Company');
const EmployeeHistory = require('../models/EmployeeHistory');
const AuditLog = require('../models/AuditLog');
require('../models/FinancialYear');
const employeeRoutes = require('../routes/employeeRoutes');
const userRoutes = require('../routes/userRoutes');
const authController = require('../controllers/auth.controller');

jest.mock('../utils/sendNotification', () => ({ notify: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120000);

describe('reversible employee archiving', () => {
  let mongo;
  let app;
  let admin;
  let companyId;
  let otherCompanyId;
  let phoneCounter = 0;

  const createUser = (overrides = {}) => User.create({
    name: `Archive Test User ${new mongoose.Types.ObjectId()}`,
    email: `archive-${new mongoose.Types.ObjectId()}@example.com`,
    phoneNumber: `556${String(++phoneCounter).padStart(7, '0')}`,
    password: 'TestPassword123!',
    role: 'employee',
    companyId,
    isApproved: true,
    isActive: true,
    status: 'Active',
    ...overrides,
  });

  const createEmployee = (overrides = {}) => Employee.create({
    companyId,
    employeeID: `EMP-${new mongoose.Types.ObjectId()}`,
    employeeCode: 'DUPLICATE-CODE',
    name: 'Duplicate Employee Name',
    email: `employee-${new mongoose.Types.ObjectId()}@example.com`,
    employeeStatus: 'Active',
    status: 'ACTIVE',
    isDeactivated: false,
    ...overrides,
  });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    companyId = (await Company.create({ name: 'Archive Test Company' }))._id;
    otherCompanyId = (await Company.create({ name: 'Other Archive Company' }))._id;
    admin = await User.create({
      name: 'Archive Test Admin',
      email: 'archive-admin@example.com',
      phoneNumber: '5569999999',
      password: 'TestPassword123!',
      role: 'admin',
      isApproved: true,
      isActive: true,
      companyId,
    });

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
    app.use('/api/employee', employeeRoutes);
    app.use('/api/employees', employeeRoutes);
    app.use('/api/users', userRoutes);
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

  test('normal user lists filter inactive linked records and retain them for authorized Employee Requests reads', async () => {
    const activeUser = await createUser();
    const inactiveUser = await createUser({
      isApproved: false,
      isActive: false,
      status: 'Inactive',
    });
    const inactiveNonEmployee = await createUser({
      role: 'accountant',
      isActive: false,
      status: 'Inactive',
    });
    const activeUserWithInactiveEmployee = await createUser();
    await createEmployee({ userID: activeUser._id });
    await createEmployee({
      userID: inactiveUser._id,
      employeeStatus: 'Terminated',
      status: 'TERMINATED',
    });
    await createEmployee({
      userID: activeUserWithInactiveEmployee._id,
      employeeStatus: 'Active',
      status: 'ACTIVE',
    });
    await Employee.collection.updateOne(
      { userID: activeUserWithInactiveEmployee._id },
      { $set: { employmentStatus: 'Deactivated' } },
    );

    const normalList = await request(app).get('/api/users/all');
    expect(normalList.status).toBe(200);
    const normalUserIds = normalList.body.users.map((user) => String(user._id));
    expect(normalUserIds).toContain(String(activeUser._id));
    expect(normalUserIds).toContain(String(inactiveNonEmployee._id));
    expect(normalUserIds).not.toContain(String(inactiveUser._id));
    expect(normalUserIds).not.toContain(String(activeUserWithInactiveEmployee._id));

    const unauthorizedInclude = await request(app).get('/api/users/all?includeInactive=true');
    expect(unauthorizedInclude.status).toBe(401);

    const employeeInclude = await request(app)
      .get('/api/users/all?includeInactive=true')
      .set('x-test-role', 'employee');
    expect(employeeInclude.status).toBe(403);

    const employeeRequests = await request(app)
      .get('/api/users/all?includeInactive=true')
      .set('x-test-role', 'admin');
    expect(employeeRequests.status).toBe(200);
    const requestUserIds = employeeRequests.body.users.map((user) => String(user._id));
    expect(requestUserIds).toContain(String(inactiveUser._id));
    expect(requestUserIds).toContain(String(activeUserWithInactiveEmployee._id));

    const pendingRequests = await request(app)
      .get('/api/users/pending?includeInactive=true')
      .set('x-test-role', 'hr');
    expect(pendingRequests.status).toBe(200);
    expect(pendingRequests.body.users.map((user) => String(user._id)))
      .toContain(String(inactiveUser._id));
  });

  test('archives and restores only the selected Employee and preserves status, user, and history', async () => {
    const selectedUser = await createUser({
      refreshTokens: [{
        tokenHash: 'archive-test-refresh-token',
        expiresAt: new Date(Date.now() + 60_000),
      }],
    });
    const otherUser = await createUser();
    const selected = await createEmployee({
      userID: selectedUser._id,
      employeeID: 'DUPLICATE-CODE',
      employeeCode: 'DUPLICATE-CODE',
      email: selectedUser.email,
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
    });
    const sameCodeEmployee = await createEmployee({
      userId: otherUser._id,
      employeeID: 'DUPLICATE-CODE',
      employeeCode: 'DUPLICATE-CODE',
    });
    const history = await EmployeeHistory.create({
      employeeID: selected._id,
      action: 'created',
      message: 'Retained employee history',
      actionBy: admin._id,
    });
    const userBefore = await User.findById(selectedUser._id)
      .select('+password +passwordHash')
      .lean();

    const response = await request(app)
      .patch(`/api/employee/archive/${selectedUser._id}`)
      .set('x-test-role', 'admin');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: {
        employeeId: String(selected._id),
        userId: String(selectedUser._id),
        isArchived: true,
        alreadyInRequestedState: false,
        archivedBy: String(admin._id),
      },
    });
    expect(response.body.data.archivedAt).toEqual(expect.any(String));

    const archived = await Employee.findById(selected._id)
      .setOptions({ includeArchived: true })
      .lean();
    expect(archived).toMatchObject({
      isArchived: true,
      archivedBy: admin._id,
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      isDeleted: false,
    });
    expect(archived.archivedAt).toBeInstanceOf(Date);
    expect(await Employee.findById(selected._id)).toBeNull();
    expect(await Employee.countDocuments({ _id: selected._id })).toBe(0);
    expect(await Employee.findById(sameCodeEmployee._id)).not.toBeNull();

    const userAfter = await User.findById(selectedUser._id)
      .select('+password +passwordHash')
      .lean();
    expect(userAfter).toMatchObject({
      isApproved: userBefore.isApproved,
      isActive: userBefore.isActive,
      isDeactivated: userBefore.isDeactivated,
      status: userBefore.status,
      password: userBefore.password,
      passwordHash: userBefore.passwordHash,
      refreshTokens: userBefore.refreshTokens,
    });
    expect(await User.findById(selectedUser._id)).not.toBeNull();

    const employeeList = await request(app)
      .get('/api/employee/list')
      .set('x-test-role', 'admin');
    expect(employeeList.status).toBe(200);
    expect(employeeList.body.employees.map((employee) => String(employee._id)))
      .not.toContain(String(selected._id));

    const userList = await request(app)
      .get('/api/users/all')
      .set('x-test-role', 'admin');
    expect(userList.status).toBe(200);
    expect(userList.body.users.map((user) => String(user._id)))
      .not.toContain(String(selectedUser._id));

    const employeeRequests = await request(app)
      .get('/api/users/all?includeInactive=true')
      .set('x-test-role', 'admin');
    expect(employeeRequests.status).toBe(200);
    expect(employeeRequests.body.users.map((user) => String(user._id)))
      .toContain(String(selectedUser._id));

    const historyResponse = await request(app)
      .get('/api/employee/history')
      .set('x-test-role', 'admin');
    expect(historyResponse.status).toBe(200);
    expect(historyResponse.body.data.some((entry) =>
      String(entry._id) === String(history._id)
      && String(entry.employeeID?._id) === String(selected._id)
    )).toBe(true);
    expect(await EmployeeHistory.exists({ _id: history._id })).not.toBeNull();

    const audit = await AuditLog.findOne({
      actionType: 'EMPLOYEE_ARCHIVED',
      entityId: String(selected._id),
    }).lean();
    expect(audit).toMatchObject({
      userId: admin._id,
      entityType: 'Employee',
      newValues: { isArchived: true },
    });
    expect(String(audit.newValues.archivedBy)).toBe(String(admin._id));
    expect(audit.timestamp).toBeInstanceOf(Date);

    const retry = await request(app)
      .patch(`/api/employee/archive/${selectedUser._id}`)
      .set('x-test-role', 'admin');
    expect(retry.status).toBe(200);
    expect(retry.body.data.alreadyInRequestedState).toBe(true);
    expect(await AuditLog.countDocuments({ actionType: 'EMPLOYEE_ARCHIVED' })).toBe(1);

    const restore = await request(app)
      .patch(`/api/employees/restore/${selectedUser._id}`)
      .set('x-test-role', 'admin');
    expect(restore.status).toBe(200);
    expect(restore.body.data).toMatchObject({
      isArchived: false,
      alreadyInRequestedState: false,
      archivedAt: null,
      archivedBy: null,
    });
    expect(await Employee.findById(selected._id)).not.toBeNull();
    expect((await Employee.findById(selected._id).lean()).isDeactivated).toBe(true);
    expect(await AuditLog.countDocuments({ actionType: 'EMPLOYEE_RESTORED' })).toBe(1);
  });

  test('archives legacy records without archive fields and rejects unauthorized or cross-company changes', async () => {
    const legacyUser = await createUser();
    const legacy = await createEmployee({ companyId, user: legacyUser._id });
    await Employee.collection.updateOne(
      { _id: legacy._id },
      { $unset: { isArchived: '', archivedAt: '', archivedBy: '' } },
    );

    const archiveLegacy = await request(app)
      .patch(`/api/employee/archive/${legacyUser._id}`)
      .set('x-test-role', 'admin');
    expect(archiveLegacy.status).toBe(200);
    expect(archiveLegacy.body.data.isArchived).toBe(true);

    const unauthorizedUser = await createUser();
    const unauthorizedEmployee = await createEmployee({
      companyId,
      userID: unauthorizedUser._id,
    });
    const unauthenticated = await request(app)
      .patch(`/api/employee/archive/${unauthorizedUser._id}`);
    expect(unauthenticated.status).toBe(401);

    const unauthorized = await request(app)
      .patch(`/api/employee/archive/${unauthorizedUser._id}`)
      .set('x-test-role', 'hr');
    expect(unauthorized.status).toBe(403);

    const otherCompanyUser = await createUser({ companyId: otherCompanyId });
    const otherCompanyEmployee = await createEmployee({
      companyId: otherCompanyId,
      userId: otherCompanyUser._id,
    });
    const crossCompany = await request(app)
      .patch(`/api/employee/archive/${otherCompanyUser._id}`)
      .set('x-test-role', 'admin');
    expect(crossCompany.status).toBe(403);
    expect(await Employee.findById(otherCompanyEmployee._id)).not.toBeNull();
  });

  test('keeps an active archived employee able to log in without creating a duplicate Employee', async () => {
    const user = await createUser();
    const employee = await createEmployee({
      userID: user._id,
      email: user.email,
      employeeStatus: 'Active',
      status: 'ACTIVE',
      isDeactivated: false,
    });
    const archive = await request(app)
      .patch(`/api/employee/archive/${user._id}`)
      .set('x-test-role', 'admin');
    expect(archive.status).toBe(200);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: user.email, password: 'TestPassword123!' });
    expect(login.status).toBe(200);
    expect(login.body.success).toBe(true);
    expect(await Employee.collection.countDocuments({
      $or: [
        { userID: user._id },
        { userId: user._id },
        { user: user._id },
      ],
    })).toBe(1);
    expect(await Employee.findById(employee._id)).toBeNull();
  });
});
