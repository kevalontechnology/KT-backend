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
const EmployeeDocument = require('../models/EmployeeDocument');
const Team = require('../models/Team');
const employeeRoutes = require('../routes/employee.routes');
const userRoutes = require('../routes/userRoutes');
const attendanceRoutes = require('../routes/attendanceRoutes');
const performanceRoutes = require('../routes/performanceRoutes');

jest.setTimeout(120000);

describe('employee deletion APIs', () => {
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
      .delete(`/api/employees/hard-delete/${employeeId}`)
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
      Team.deleteMany({}),
      EmployeeDeletionAudit.deleteMany({}),
      EmployeeDocument.deleteMany({})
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
    expect(response.body.data.employeeId).toBe(String(employee._id));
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

    const retry = await deleteRequest(
      employee._id,
      'delete-valid-001',
      { reason: 'Retry after the browser confirmed completion' }
    );
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({
      success: true,
      data: {
        employeeId: String(employee._id),
        deleted: true,
        operationId: 'delete-valid-001'
      }
    });
    expect(await EmployeeDeletionAudit.countDocuments({ operationId: 'delete-valid-001' })).toBe(1);

    const userList = await request(app).get('/api/users/all');
    expect(userList.status).toBe(200);
    expect(userList.body.users.some((item) => item.email === user.email)).toBe(false);

    const employeeList = await request(app)
      .get('/api/employee/list')
      .set('Authorization', `Bearer ${adminToken}`);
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

  test('regular delete accepts the selected User request ID and hides linked records', async () => {
    const { employee, user } = await createEmployee();
    const originalStatus = employee.employeeStatus;
    const originalDeactivated = employee.isDeactivated;
    const originalActive = user.isActive;

    const response = await request(app)
      .delete(`/api/employees/${user._id}`)
      .set('x-test-role', 'admin');

    expect(response.status).toBe(200, JSON.stringify(response.body));
    expect(response.body.data).toEqual(expect.objectContaining({
      requestId: String(user._id),
      employeeId: String(employee._id),
      isDeleted: true,
      alreadyDeleted: false,
    }));
    const retainedEmployee = await Employee.findById(employee._id)
      .setOptions({ includeDeleted: true });
    const retainedUser = await User.findById(user._id);
    expect(retainedEmployee.isDeleted).toBe(true);
    expect(retainedEmployee.employeeStatus).toBe(originalStatus);
    expect(retainedEmployee.isDeactivated).toBe(originalDeactivated);
    expect(retainedUser.isDeleted).toBe(true);
    expect(retainedUser.isActive).toBe(originalActive);
    expect(await Employee.findById(employee._id)).toBeNull();

    const userList = await request(app).get('/api/users/all');
    expect(userList.status).toBe(200);
    expect(userList.body.users.some((item) => String(item._id) === String(user._id))).toBe(false);
  });

  test('returns an empty attendance response for a day with no record', async () => {
    const response = await request(app)
      .get('/api/attendance/today')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: null });
  });

  test('employee documents are self-scoped and return an empty value when none exist', async () => {
    const employee = await Employee.create({
      name: admin.name,
      email: admin.email,
      userID: admin._id,
      companyId: admin.companyId,
    });

    const emptyResponse = await request(app)
      .get(`/api/employees/documents/${employee._id}`)
      .set('x-test-role', 'employee');
    expect(emptyResponse.status).toBe(200);
    expect(emptyResponse.body).toEqual({ success: true, documents: null });

    await EmployeeDocument.create({ employeeID: employee._id });
    const documentsResponse = await request(app)
      .get(`/api/employees/documents/${employee._id}`)
      .set('x-test-role', 'employee');
    expect(documentsResponse.status).toBe(200);
    expect(documentsResponse.body.documents.employeeID._id.toString()).toBe(employee._id.toString());

    const otherEmployee = await Employee.create({
      name: 'Other Employee',
      email: 'other-employee-documents@example.com',
      userID: new mongoose.Types.ObjectId(),
      companyId: admin.companyId,
    });
    const forbiddenResponse = await request(app)
      .get(`/api/employees/documents/${otherEmployee._id}`)
      .set('x-test-role', 'employee');
    expect(forbiddenResponse.status).toBe(403);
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
    expect(response.body).toEqual({
      success: true,
      data: {
        employeeId: String(employee._id),
        canDelete: true,
        blockingReasons: []
      }
    });

    const invalidId = await request(app)
      .get('/api/employees/not-an-object-id/deletion-impact')
      .set('x-test-role', 'admin');
    expect(invalidId.status).toBe(400);

    const unauthenticated = await request(app)
      .get(`/api/employees/${employee._id}/deletion-impact`);
    expect(unauthenticated.status).toBe(401);

    const unauthorized = await request(app)
      .get(`/api/employees/${employee._id}/deletion-impact`)
      .set('x-test-role', 'employee');
    expect(unauthorized.status).toBe(403);
  });

  test('lists inactive employees with canonical Employee ID and distinct linked user ID', async () => {
    const { employee, user } = await createEmployee({
      name: 'Inactive Employee',
      employeeCode: 'EMP-INACTIVE-1'
    });
    expect(String(employee._id)).not.toBe(String(user._id));

    const response = await request(app)
      .get('/api/employee/list?includeInactive=true')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    const listed = response.body.employees.find((item) => item.email === user.email);
    expect(listed).toEqual(expect.objectContaining({
      _id: String(employee._id),
      name: 'Inactive Employee',
      email: user.email,
      employeeCode: 'EMP-INACTIVE-1',
      userId: String(user._id),
      userID: String(user._id),
      isDeactivated: true
    }));
    expect(response.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 1,
      pages: 1
    });
  });

  test('resolves inactive employees linked through the legacy user field without using the User ID as Employee ID', async () => {
    const user = await createUser({
      name: 'Legacy User Link',
      email: 'legacy-user-link@example.com',
      isActive: false
    });
    const employee = await Employee.create({
      name: user.name,
      email: user.email,
      user: user._id,
      employeeCode: 'EMP-LEGACY-USER-LINK',
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      companyId: admin.companyId
    });
    expect(String(employee._id)).not.toBe(String(user._id));

    const listed = await request(app)
      .get('/api/employee/list?includeInactive=true')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listed.status).toBe(200);
    const row = listed.body.employees.find((item) => item.email === user.email);
    expect(row).toEqual(expect.objectContaining({
      _id: String(employee._id),
      userId: String(user._id),
      userID: String(user._id),
      employeeCode: 'EMP-LEGACY-USER-LINK',
      isDeactivated: true
    }));

    const impact = await request(app)
      .get(`/api/employees/${row._id}/deletion-impact`)
      .set('x-test-role', 'admin');
    expect(impact.status).toBe(200);
    expect(impact.body.data.employeeId).toBe(String(employee._id));

    const deletion = await deleteRequest(employee._id, 'delete-legacy-user-link-001');
    expect(deletion.status).toBe(200);
    expect(deletion.body.data.employeeId).toBe(String(employee._id));
    expect(await Employee.exists({ _id: employee._id })).toBeNull();
    expect(await User.exists({ _id: user._id })).toBeNull();
  });

  test('does not infer a user relationship from email when deleting an employee', async () => {
    const user = await createUser({
      name: 'Legacy Email Match',
      email: 'legacy-email-match@example.com',
      isActive: false
    });
    const employee = await Employee.create({
      name: user.name,
      email: user.email,
      employeeCode: 'EMP-EMAIL-ONLY',
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      companyId: admin.companyId
    });

    const listed = await request(app)
      .get('/api/employee/list?includeInactive=true')
      .set('Authorization', `Bearer ${adminToken}`);
    const row = listed.body.employees.find((item) => String(item._id) === String(employee._id));
    expect(row).toEqual(expect.objectContaining({
      _id: String(employee._id),
      email: user.email,
      employeeCode: 'EMP-EMAIL-ONLY',
      userId: null
    }));

    const response = await deleteRequest(employee._id, 'delete-email-only-link-001');
    expect(response.status).toBe(200);
    expect(await Employee.exists({ _id: employee._id })).toBeNull();
    expect(await User.exists({ _id: user._id })).not.toBeNull();
    expect(await EmployeeDeletionAudit.findOne({ operationId: 'delete-email-only-link-001' }).lean())
      .toEqual(expect.objectContaining({
        deletionReason: 'Employee record is no longer required'
      }));
  });

  test('does not treat an orphan user ID as an employee document ID', async () => {
    const orphanUser = await createUser({
      name: 'Old Inactive User',
      isActive: false
    });
    const sameNameEmployee = await Employee.create({
      name: orphanUser.name,
      email: 'different-employee@example.com',
      employeeCode: 'EMP-SAME-NAME',
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      companyId: admin.companyId
    });

    const impact = await request(app)
      .get(`/api/employees/${orphanUser._id}/deletion-impact`)
      .set('x-test-role', 'admin');
    expect(impact.status).toBe(404);
    expect(impact.body.message).toMatch(/employee not found/i);

    const deletion = await deleteRequest(orphanUser._id, 'delete-orphan-user-001');
    expect(deletion.status).toBe(404);
    expect(await User.exists({ _id: orphanUser._id })).not.toBeNull();
    expect(await Employee.exists({ _id: sameNameEmployee._id })).not.toBeNull();
    expect(await EmployeeDeletionAudit.exists({ operationId: 'delete-orphan-user-001' })).toBeNull();
  });

  test('blocks deletion when one user reference is shared by multiple employee documents', async () => {
    const user = await createUser();
    const { employee: target } = await createEmployee({ user });
    const { employee: other } = await createEmployee({ user });

    const impact = await request(app)
      .get(`/api/employees/${target._id}/deletion-impact`)
      .set('x-test-role', 'admin');
    expect(impact.status).toBe(409);
    expect(impact.body.message).toMatch(/multiple employee records/i);

    const deletion = await deleteRequest(target._id, 'delete-ambiguous-user-link-001');
    expect(deletion.status).toBe(409);
    expect(await Employee.exists({ _id: target._id })).not.toBeNull();
    expect(await Employee.exists({ _id: other._id })).not.toBeNull();
    expect(await User.exists({ _id: user._id })).not.toBeNull();
    expect(await EmployeeDeletionAudit.exists({ operationId: 'delete-ambiguous-user-link-001' })).toBeNull();
  });

  test('resolves a unique legacy employee by exact name and allows deletion by its canonical ID', async () => {
    const employee = await Employee.create({
      name: 'Old Legacy Employee',
      email: 'old-legacy-employee@example.com',
      employeeStatus: 'Inactive',
      status: 'INACTIVE',
      isDeactivated: true,
      companyId: admin.companyId
    });

    const resolution = await request(app)
      .get('/api/employees/resolve-for-deletion')
      .query({ name: '  old   legacy employee  ' })
      .set('x-test-role', 'admin');

    expect(resolution.status).toBe(200);
    expect(resolution.body.data).toEqual(expect.objectContaining({
      employeeId: String(employee._id),
      employeeName: 'Old Legacy Employee'
    }));

    const deletion = await deleteRequest(
      resolution.body.data.employeeId,
      'delete-resolved-legacy-employee-001'
    );
    expect(deletion.status).toBe(200);
    expect(deletion.body.data.employeeId).toBe(String(employee._id));
    expect(await Employee.exists({ _id: employee._id })).toBeNull();
  });

  test('rejects name resolution when multiple employee records match', async () => {
    const employees = await Employee.create([
      {
        name: 'Duplicate Legacy Name',
        email: 'duplicate-legacy-one@example.com',
        employeeStatus: 'Inactive',
        isDeactivated: true,
        companyId: admin.companyId
      },
      {
        name: 'Duplicate Legacy Name',
        email: 'duplicate-legacy-two@example.com',
        employeeStatus: 'Inactive',
        isDeactivated: true,
        companyId: admin.companyId
      }
    ]);

    const response = await request(app)
      .get('/api/employees/resolve-for-deletion')
      .query({ name: 'Duplicate Legacy Name' })
      .set('x-test-role', 'admin');

    expect(response.status).toBe(409);
    expect(response.body.errorCode).toBe('AMBIGUOUS_EMPLOYEE_NAME');
    expect(await Employee.countDocuments({ _id: { $in: employees.map((item) => item._id) } })).toBe(2);
  });

  test('returns not found when no employee record has the requested name', async () => {
    const response = await request(app)
      .get('/api/employees/resolve-for-deletion')
      .query({ name: 'Unknown Legacy Employee' })
      .set('x-test-role', 'admin');

    expect(response.status).toBe(404);
    expect(response.body.errorCode).toBe('EMPLOYEE_NOT_FOUND');
  });

  test('denies name resolution to users without a permanent-deletion role', async () => {
    const response = await request(app)
      .get('/api/employees/resolve-for-deletion')
      .query({ name: 'Old Legacy Employee' })
      .set('x-test-role', 'employee');

    expect(response.status).toBe(403);
  });

  test('duplicate employee names do not affect canonical-ID deletion', async () => {
    const [{ employee: target }, { employee: other }] = await Promise.all([
      createEmployee({ name: 'Duplicate Name' }),
      createEmployee({ name: 'Duplicate Name' })
    ]);

    const response = await deleteRequest(target._id, 'delete-duplicate-name-001');

    expect(response.status).toBe(200);
    expect(response.body.data.employeeId).toBe(String(target._id));
    expect(await Employee.exists({ _id: target._id })).toBeNull();
    expect(await Employee.exists({ _id: other._id })).not.toBeNull();
  });

  test('removes only the target employee from team membership', async () => {
    const { employee: target } = await createEmployee();
    const { employee: other } = await createEmployee({ name: 'Other Team Member' });
    const team = await Team.create({
      name: 'Shared Team',
      employees: [target._id, other._id]
    });

    const response = await deleteRequest(target._id, 'delete-team-member-001');

    expect(response.status).toBe(200);
    const retainedTeam = await Team.findById(team._id).lean();
    expect(retainedTeam.employees.map(String)).toEqual([String(other._id)]);
  });

  test('blocks team-leader deletion until team and direct-report leadership are reassigned', async () => {
    const { employee: target } = await createEmployee();
    const { employee: report } = await createEmployee({ name: 'Direct Report' });
    report.teamLeadEmployee = target._id;
    await report.save();
    await Team.create({
      name: 'Led Team',
      teamLeadEmployee: target._id,
      employees: [report._id]
    });

    const response = await request(app)
      .get(`/api/employees/${target._id}/deletion-impact`)
      .set('x-test-role', 'admin');

    expect(response.status).toBe(200);
    expect(response.body.data.canDelete).toBe(false);
    expect(response.body.data.blockingReasons).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'TEAM_LEADER_REASSIGNMENT_REQUIRED',
        message: expect.stringMatching(/reassign/i)
      }),
      expect.objectContaining({
        code: 'DIRECT_REPORT_LEADER_REASSIGNMENT_REQUIRED',
        collection: 'Employee'
      })
    ]));

    const deletion = await deleteRequest(target._id, 'delete-team-leader-001');
    expect(deletion.status).toBe(409);
    expect(deletion.body.blockingReasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'TEAM_LEADER_REASSIGNMENT_REQUIRED' })
    ]));
    expect(await Employee.exists({ _id: target._id })).not.toBeNull();
    expect(String((await Team.findOne({ name: 'Led Team' })).teamLeadEmployee)).toBe(String(target._id));
  });

  test('rolls back relationship and retention-reference changes when a transaction step fails', async () => {
    const { employee, user } = await createEmployee();
    const otherMember = await createEmployee({ name: 'Unaffected Member' });
    const team = await Team.create({
      name: 'Rollback Team',
      employees: [employee._id, otherMember.employee._id]
    });
    const attendance = await Attendance.create({
      userId: user._id,
      userType: 'employee',
      date: '2026-12-10',
      status: 'present',
      approvalStatus: 'approved'
    });
    const updateMany = jest.spyOn(Team, 'updateMany').mockRejectedValueOnce(new Error('Injected transaction failure'));

    const response = await deleteRequest(employee._id, 'delete-transaction-failure-001');
    updateMany.mockRestore();

    expect(response.status).toBe(500);
    expect(await Employee.exists({ _id: employee._id })).not.toBeNull();
    expect(await User.exists({ _id: user._id })).not.toBeNull();
    expect(await EmployeeDeletionAudit.exists({ operationId: 'delete-transaction-failure-001' })).toBeNull();
    const retainedTeam = await Team.findById(team._id).lean();
    expect(retainedTeam.employees.map(String)).toEqual([
      String(employee._id),
      String(otherMember.employee._id)
    ]);
    expect(String((await Attendance.findById(attendance._id)).userId)).toBe(String(user._id));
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
