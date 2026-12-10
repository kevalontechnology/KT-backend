const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { generateAccessToken } = require('../utils/jwt');
const Employee = require('../models/Employee');
const User = require('../models/User');
const Company = require('../models/Company');
const Attendance = require('../models/Attendance');
const Leave = require('../models/Leave');
const Expense = require('../models/Expense');
const Project = require('../models/projectModel');
const Task = require('../models/taskModel');
const EmployeeDeletionAudit = require('../models/EmployeeDeletionAudit');
const employeeRoutes = require('../routes/employee.routes');
const userRoutes = require('../routes/userRoutes');
const attendanceRoutes = require('../routes/attendanceRoutes');
const performanceRoutes = require('../routes/performanceRoutes');

jest.setTimeout(120000);

describe('permanent employee deletion API', () => {
  let mongo;
  let app;
  let admin;
  let adminToken;

  const createUser = (overrides = {}) => User.create({
    name: overrides.name || 'Deletion Test User',
    email: overrides.email || `employee-${new mongoose.Types.ObjectId()}@example.com`,
    phoneNumber: overrides.phoneNumber || `555${new mongoose.Types.ObjectId().toString().slice(-7)}`,
    companyId: overrides.companyId || admin?.companyId || null,
    password: 'TestPassword123!',
    role: overrides.role || 'employee',
    isApproved: true,
    isActive: true,
    ...overrides
  });

  const createEmployee = async (overrides = {}) => {
    const user = overrides.user || await createUser();
    const employee = await Employee.create({
      name: user.name,
      email: user.email,
      userID: user._id,
      userId: user._id,
      companyId: overrides.companyId || admin.companyId,
      employeeID: `EMP-${new mongoose.Types.ObjectId().toString().slice(-6)}`,
      employeeCode: `EMP-${new mongoose.Types.ObjectId().toString().slice(-6)}`,
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      ...overrides
    });
    return { employee, user };
  };

  const deleteRequest = (employeeId, operationId, body = {}, role = 'admin') =>
    request(app)
      .delete(`/api/employees/${employeeId}`)
      .set('x-test-role', role)
      .send({
        confirmationPhrase: 'DELETE PERMANENTLY',
        confirmedEmployeeId: employeeId,
        reason: 'Employee record is no longer required',
        operationId,
        ...body
      });

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    admin = await createUser({
      name: 'Deletion Admin',
      email: 'deletion-admin@example.com',
      role: 'admin'
    });
    const company = await Company.create({ name: 'Deletion Test Company', createdBy: admin._id });
    admin.companyId = company._id;
    await admin.save();
    adminToken = generateAccessToken({ userId: String(admin._id), role: 'admin' });

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.header('x-test-role')) {
        const role = req.header('x-test-role');
        req.user = {
          _id: admin._id,
          role: role === 'hr-authorized' ? 'hr' : role,
          companyId: admin.companyId,
          permanentEmployeeDeletePermission: role === 'hr-authorized'
        };
      }
      next();
    });
    app.use('/api/employees', employeeRoutes);
    app.use('/api/employee', employeeRoutes);
    app.use('/api/users', userRoutes);
    app.use('/api/attendance', attendanceRoutes);
    app.use('/api/performance', performanceRoutes);
  });

  beforeEach(async () => {
    await Promise.all([
      Employee.deleteMany({}),
      User.deleteMany({ _id: { $ne: admin._id } }),
      Attendance.deleteMany({}),
      Leave.deleteMany({}),
      Expense.deleteMany({}),
      Project.deleteMany({}),
      Task.deleteMany({}),
      EmployeeDeletionAudit.deleteMany({})
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('permanently deletes the employee and removes it from employee, user, and attendance rosters', async () => {
    const { employee, user } = await createEmployee();
    const project = await Project.create({
      projectName: 'Completed historical project',
      clientName: 'Deletion Test Client',
      status: 'completed',
      employees: [employee._id],
      interns: [user._id],
      teamLeadEmployee: employee._id,
      teamLeadUser: user._id
    });
    const task = await Task.create({
      projectId: project._id,
      taskTitle: 'Completed historical task',
      status: 'Completed',
      assignedEmployee: user._id,
      assignedIntern: user._id,
      assignedTeamLeadUser: user._id,
      assignedTeamLeadEmployee: employee._id,
      assignedBy: user._id,
      taskHistory: [{ updatedBy: user._id }],
      comments: [{ userId: user._id, commentedBy: user._id, text: 'Historical note' }]
    });
    await Attendance.create({
      userId: user._id,
      userType: 'employee',
      date: '2026-12-09',
      status: 'present',
      approvalStatus: 'approved'
    });

    const response = await deleteRequest(employee._id, 'delete-valid-001');

    expect(response.status).toBe(200);
    expect(await Employee.exists({ _id: employee._id })).toBeNull();
    expect(await User.exists({ _id: user._id })).toBeNull();
    const retainedProject = await Project.findById(project._id).lean();
    expect(retainedProject.employees).not.toContainEqual(employee._id);
    expect(retainedProject.interns).not.toContainEqual(user._id);
    expect(retainedProject.teamLeadEmployee).toBeNull();
    expect(retainedProject.teamLeadUser).toBeNull();
    const retainedTask = await Task.findById(task._id).lean();
    expect(retainedTask.assignedEmployee).toBeNull();
    expect(retainedTask.assignedTeamLeadEmployee).toBeNull();
    expect(retainedTask.assignedBy).toBeNull();
    expect(retainedTask.taskHistory[0].updatedBy).toBeNull();
    expect(retainedTask.comments[0].userId).toBeNull();

    const audit = await EmployeeDeletionAudit.findOne({ operationId: 'delete-valid-001' }).lean();
    expect(audit).toEqual(expect.objectContaining({
      deletedEmployeeId: employee._id,
      deletedBy: admin._id,
      deletionReason: 'Employee record is no longer required',
      deletionStatus: 'completed'
    }));
    expect(audit.deletedAt).toBeInstanceOf(Date);

    const userList = await request(app).get('/api/users/all');
    expect(userList.status).toBe(200);
    expect(userList.body.users.some((item) => item.email === user.email)).toBe(false);

    const employeeList = await request(app).get('/api/employee/list');
    expect(employeeList.status).toBe(200);
    expect(employeeList.body.employees.some((item) => String(item._id) === String(employee._id))).toBe(false);

    const financeEmployeeList = await request(app)
      .get(`/api/employees?companyId=${admin.companyId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(financeEmployeeList.status).toBe(200);
    expect(financeEmployeeList.body.data.items.some((item) => item.email === user.email)).toBe(false);

    const performanceDropdown = await request(app)
      .get('/api/performance/dropdown')
      .set('x-test-role', 'admin');
    expect(performanceDropdown.status).toBe(200);
    expect(performanceDropdown.body.data.some((item) =>
      item.email === user.email || String(item._id) === String(employee._id)
    )).toBe(false);

    const attendanceList = await request(app)
      .get('/api/attendance/admin/all?date=2026-12-09')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(attendanceList.status).toBe(200);
    expect(attendanceList.body.attendance).toHaveLength(0);

    const retainedAttendance = await Attendance.findOne({ date: '2026-12-09' }).lean();
    expect(retainedAttendance).not.toBeNull();
    expect(retainedAttendance.userId).toBeUndefined();
  });

  test('returns readable blockers and preserves employee and user records', async () => {
    const { employee, user } = await createEmployee();
    await Leave.create({
      employeeId: user._id,
      applicantRole: 'employee',
      leaveType: 'paid',
      startDate: new Date('2026-12-10'),
      endDate: new Date('2026-12-10'),
      totalDays: 1,
      reason: 'Pending leave request',
      status: 'pending'
    });

    const response = await deleteRequest(employee._id, 'delete-blocked-001');

    expect(response.status).toBe(409);
    expect(response.body.blockingReasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'PENDING_LEAVE', collection: 'Leave', count: 1 })
    ]));
    expect(await Employee.exists({ _id: employee._id })).not.toBeNull();
    expect(await User.exists({ _id: user._id })).not.toBeNull();
  });

  test('blocks deletion for active work assignments and retained financial records', async () => {
    const { employee, user } = await createEmployee();
    const project = await Project.create({
      projectName: 'Active assigned project',
      clientName: 'Deletion Test Client',
      status: 'in_progress',
      employees: [employee._id]
    });
    await Task.create({
      projectId: project._id,
      taskTitle: 'Active assigned task',
      status: 'in_progress',
      assignedEmployee: user._id
    });
    const expense = await Expense.create({ employeeId: employee._id });

    const response = await deleteRequest(employee._id, 'delete-active-dependencies');

    expect(response.status).toBe(409);
    expect(response.body.blockingReasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ACTIVE_TASK_ASSIGNMENT' }),
      expect.objectContaining({ code: 'ACTIVE_PROJECT_ASSIGNMENT' }),
      expect.objectContaining({ code: 'FINANCIAL_RETENTION' })
    ]));
    expect(await Employee.exists({ _id: employee._id })).not.toBeNull();
    expect(await Expense.exists({ _id: expense._id })).not.toBeNull();
  });

  test('returns the deletion-impact contract shape', async () => {
    const { employee } = await createEmployee();
    const response = await request(app)
      .get(`/api/employees/${employee._id}/deletion-impact`)
      .set('x-test-role', 'admin');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ canDelete: true, blockingReasons: [] });

    const invalidId = await request(app)
      .get('/api/employees/not-an-object-id/deletion-impact')
      .set('x-test-role', 'admin');
    expect(invalidId.status).toBe(400);
  });

  test.each([
    ['invalid employee ObjectId', 'not-an-object-id', {}, 400],
    ['invalid confirmation phrase', null, { confirmationPhrase: 'DELETE' }, 400],
    ['invalid confirmed employee ID', null, { confirmedEmployeeId: 'not-an-object-id' }, 400],
    ['mismatched confirmed employee ID', null, { confirmedEmployeeId: new mongoose.Types.ObjectId().toString() }, 400],
    ['empty deletion reason', null, { reason: '   ' }, 400],
    ['missing operationId', null, { operationId: '' }, 400]
  ])('rejects %s', async (_label, pathId, body, status) => {
    const { employee } = await createEmployee();
    const employeeId = pathId || employee._id;
    const response = await deleteRequest(employeeId, `invalid-${new mongoose.Types.ObjectId()}`, body);
    expect(response.status).toBe(status);
  });

  test('requires authentication and denies HR without explicit delete permission', async () => {
    const { employee } = await createEmployee();
    const body = {
      confirmationPhrase: 'DELETE PERMANENTLY',
      confirmedEmployeeId: String(employee._id),
      reason: 'Approved request',
      operationId: 'auth-check-001'
    };

    const unauthenticated = await request(app)
      .delete(`/api/employees/${employee._id}`)
      .send(body);
    expect(unauthenticated.status).toBe(401);

    const unauthorizedHr = await deleteRequest(employee._id, 'auth-check-002', {}, 'hr');
    expect(unauthorizedHr.status).toBe(403);
  });

  test('allows HR with explicit permanent-delete permission', async () => {
    const { employee } = await createEmployee();
    const response = await deleteRequest(employee._id, 'auth-check-hr-authorized', {}, 'hr-authorized');

    expect(response.status).toBe(200);
    expect(await Employee.exists({ _id: employee._id })).toBeNull();
  });

  test('rejects a reused operationId', async () => {
    const { employee } = await createEmployee();
    await EmployeeDeletionAudit.create({
      operationId: 'delete-duplicate-001',
      deletedEmployeeId: employee._id,
      deletedBy: admin._id,
      deletedByRole: 'admin',
      deletionReason: 'Prior operation',
      deletionStatus: 'completed'
    });

    const response = await deleteRequest(employee._id, 'delete-duplicate-001');

    expect(response.status).toBe(409);
    expect(response.body.message).toMatch(/operationId has already been used/i);
    expect(await Employee.exists({ _id: employee._id })).not.toBeNull();
  });
});
