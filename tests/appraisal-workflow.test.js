jest.mock('../utils/assignmentNotifications', () => ({
  notifyNewAssignments: jest.fn().mockResolvedValue(undefined),
}));

const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const AppraisalCycle = require('../models/AppraisalCycle');
const AppraisalRecord = require('../models/AppraisalRecord');
const AppraisalSelfAssessment = require('../models/AppraisalSelfAssessment');
const Employee = require('../models/Employee');
const Team = require('../models/Team');
const User = require('../models/User');
const appraisalRoutes = require('../routes/appraisalRoutes');
const { createOrUpdateTeam } = require('../controllers/teamLeadController');
const { DEFAULT_CRITERIA } = require('../services/appraisal.service');

jest.setTimeout(30000);

let mongoServer;
let app;
let admin;
let hr;
let teamLead;
let employeeUser;
let teamLeadEmployee;
let employee;
let cycle;

const requestAs = (role, user) => {
  const withIdentity = (testRequest) => testRequest
    .set('x-test-role', role)
    .set('x-test-user', String(user._id));
  return {
    get: (path) => withIdentity(request(app).get(path)),
    post: (path) => withIdentity(request(app).post(path)),
  };
};

const createCycle = async (employeeIds = [employee._id]) => AppraisalCycle.create({
  name: 'Annual Appraisal',
  startDate: new Date('2026-01-01T00:00:00.000Z'),
  endDate: new Date('2026-12-31T23:59:59.000Z'),
  selfAssessmentDeadline: new Date('2027-01-07T23:59:59.000Z'),
  teamLeadReviewDeadline: new Date('2027-01-14T23:59:59.000Z'),
  hrReviewDeadline: new Date('2027-01-21T23:59:59.000Z'),
  adminApprovalDeadline: new Date('2027-01-28T23:59:59.000Z'),
  publicationDeadline: new Date('2027-02-04T23:59:59.000Z'),
  eligibleEmployees: employeeIds,
  evaluationTemplate: { name: 'Standard', ratingScale: 5, criteria: DEFAULT_CRITERIA },
  createdBy: admin._id,
});

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());

  app = express();
  app.use(express.json());
  app.use('/api/appraisals', (req, res, next) => {
    req.user = {
      _id: req.get('x-test-user'),
      id: req.get('x-test-user'),
      role: req.get('x-test-role'),
    };
    next();
  }, appraisalRoutes);
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({
    success: false,
    message: err.message,
    errorCode: err.errorCode,
  }));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    AppraisalCycle.deleteMany({}),
    AppraisalRecord.deleteMany({}),
    AppraisalSelfAssessment.deleteMany({}),
    Team.deleteMany({}),
    Employee.deleteMany({}),
    User.deleteMany({}),
  ]);
  [admin, hr, teamLead, employeeUser] = await User.create([
    { name: 'Admin', email: 'admin@appraisal.test', phoneNumber: '9000000301', password: 'Password123!', role: 'admin', isActive: true },
    { name: 'HR', email: 'hr@appraisal.test', phoneNumber: '9000000302', password: 'Password123!', role: 'hr', isActive: true },
    { name: 'Team Lead', email: 'lead@appraisal.test', phoneNumber: '9000000303', password: 'Password123!', role: 'team lead', isActive: true },
    { name: 'Employee', email: 'employee@appraisal.test', phoneNumber: '9000000304', password: 'Password123!', role: 'employee', isActive: true },
  ]);
  teamLeadEmployee = await Employee.create({
    name: 'Team Lead',
    email: teamLead.email,
    userID: teamLead._id,
    companyId: null,
    employeeStatus: 'Active',
  });
  employee = await Employee.create({
    name: 'Employee',
    email: employeeUser.email,
    userID: employeeUser._id,
    companyId: null,
    teamLeadEmployee: teamLeadEmployee._id,
    employeeStatus: 'Active',
  });
  cycle = await createCycle();
});

describe('appraisal workflow API', () => {
  test('Admin/HR activation creates one complete initial record and is idempotent', async () => {
    const response = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data.createdRecords).toBe(1);
    expect(response.body.data.totalRecords).toBe(1);
    const record = await AppraisalRecord.findOne({ cycleId: cycle._id }).lean();
    expect(record).toEqual(expect.objectContaining({
      employeeId: employee._id,
      cycleId: cycle._id,
      assignedTeamLeadId: teamLead._id,
      currentStage: 'Self Assessment',
      status: 'Draft',
      version: 1,
      dueDate: cycle.selfAssessmentDeadline,
    }));

    const retry = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(retry.status).toBe(200);
    expect(retry.body.data.createdRecords).toBe(0);
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id, employeeId: employee._id })).toBe(1);
  });

  test('activation resolves Team membership assignments and employees can read their generated record', async () => {
    employee.teamLeadEmployee = null;
    await employee.save();
    await Team.create({
      name: 'Assigned Team',
      teamLeadUser: teamLead._id,
      teamLeadEmployee: teamLeadEmployee._id,
      employees: [employee._id],
    });

    const activated = await requestAs('admin', admin)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(activated.status).toBe(200);
    expect(String((await AppraisalRecord.findOne({ cycleId: cycle._id })).assignedTeamLeadId)).toBe(String(teamLead._id));

    const response = await requestAs('employee', employeeUser).get('/api/appraisals/records');
    expect(response.status).toBe(200);
    expect(response.body.data.items).toHaveLength(1);
    expect(response.body.data.items[0].employeeId).toBe(String(employee._id));
  });

  test('activation recognizes assignments persisted by team creation for an employee without a linked User ID', async () => {
    const unlinkedEmployee = await Employee.create({
      name: 'Unlinked Employee',
      email: 'unlinked@appraisal.test',
      employeeStatus: 'Active',
    });
    cycle.eligibleEmployees = [unlinkedEmployee._id];
    await cycle.save();

    const teamResponse = {
      statusCode: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    await createOrUpdateTeam({
      body: {
        teamLead: String(teamLead._id),
        employees: [String(unlinkedEmployee._id)],
      },
    }, teamResponse);

    expect(teamResponse.statusCode).toBe(201);
    const assignedEmployee = await Employee.findById(unlinkedEmployee._id).lean();
    expect(String(assignedEmployee.teamLeadUser)).toBe(String(teamLead._id));
    expect(String(assignedEmployee.teamLeadEmployee)).toBe(String(teamLeadEmployee._id));

    const activated = await requestAs('admin', admin)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});

    expect(activated.status).toBe(200);
    const record = await AppraisalRecord.findOne({
      cycleId: cycle._id,
      employeeId: unlinkedEmployee._id,
    }).lean();
    expect(String(record.assignedTeamLeadId)).toBe(String(teamLead._id));
  });

  test('preflights all eligible employees and creates no partial activation when one assignment is missing', async () => {
    const missingEmployee = await Employee.create({
      name: 'Kuresh Punawala',
      email: 'kuresh@appraisal.test',
      employeeStatus: 'Active',
    });
    cycle.eligibleEmployees = [employee._id, missingEmployee._id];
    await cycle.save();

    const response = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});

    expect(response.status).toBe(422);
    expect(response.body.errorCode).toBe('APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED');
    expect(response.body.message).toContain('Kuresh Punawala');
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(0);
    expect((await AppraisalCycle.findById(cycle._id)).status).toBe('Draft');
  });

  test('rejects an inactive explicitly assigned reviewer without falling back to the employee mapping', async () => {
    const inactiveReviewer = await User.create({
      name: 'Inactive Reviewer',
      email: 'inactive-reviewer@appraisal.test',
      phoneNumber: '9000000306',
      password: 'Password123!',
      role: 'team lead',
      isActive: false,
    });
    cycle.reviewerAssignments = [{
      employeeId: employee._id,
      teamLeadId: inactiveReviewer._id,
    }];
    await cycle.save();

    const response = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});

    expect(response.status).toBe(422);
    expect(response.body.errorCode).toBe('APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED');
    expect(response.body.message).toContain('Employee');
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(0);
    expect((await AppraisalCycle.findById(cycle._id)).status).toBe('Draft');
  });

  test('rejects a reviewer reference that does not resolve to a user', async () => {
    cycle.reviewerAssignments = [{
      employeeId: employee._id,
      teamLeadId: new mongoose.Types.ObjectId(),
    }];
    await cycle.save();

    const response = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});

    expect(response.status).toBe(422);
    expect(response.body.errorCode).toBe('APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED');
    expect(response.body.message).toContain('Employee');
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(0);
    expect((await AppraisalCycle.findById(cycle._id)).status).toBe('Draft');
  });

  test('employees see only their own record and responses include saved workflow fields', async () => {
    await requestAs('admin', admin).post(`/api/appraisals/cycles/${cycle._id}/activate`).send({});
    const anotherUser = await User.create({
      name: 'Another Employee',
      email: 'another-employee@appraisal.test',
      phoneNumber: '9000000305',
      password: 'Password123!',
      role: 'employee',
    });
    const anotherEmployee = await Employee.create({
      name: anotherUser.name,
      email: anotherUser.email,
      userID: anotherUser._id,
      teamLeadUser: teamLead._id,
      employeeStatus: 'Active',
    });
    await AppraisalRecord.create({
      cycleId: cycle._id,
      employeeId: anotherEmployee._id,
      assignedTeamLeadId: teamLead._id,
      dueDate: cycle.selfAssessmentDeadline,
    });
    const response = await requestAs('employee', employeeUser).get('/api/appraisals/records');

    expect(response.status).toBe(200);
    expect(response.body.data.items).toHaveLength(1);
    expect(response.body.data.items[0]).toEqual(expect.objectContaining({
      id: expect.any(String),
      _id: expect.any(String),
      status: 'Draft',
      currentStage: 'Self Assessment',
      version: 1,
      cycle: expect.objectContaining({ _id: String(cycle._id) }),
      selfAssessment: null,
      criteriaRatings: [],
    }));
    const teamLeadQueue = await requestAs('team lead', teamLead).get('/api/appraisals/records');
    expect(teamLeadQueue.status).toBe(200);
    expect(teamLeadQueue.body.data.items).toHaveLength(2);
  });

  test('draft saves map app/web fields and reload without advancing the stage', async () => {
    await requestAs('admin', admin).post(`/api/appraisals/cycles/${cycle._id}/activate`).send({});
    const record = await AppraisalRecord.findOne({ cycleId: cycle._id });
    const saved = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/records/${record._id}/self-assessment`)
      .send({
        version: 1,
        draft: true,
        achievements: 'Delivered the release',
        completedTasks: 'Completed planned work',
        contributions: 'Supported the team',
        improvements: 'Improve estimation',
        comments: 'Draft notes',
        criteriaRatings: [{ key: DEFAULT_CRITERIA[0].key, rating: 4 }],
      });

    expect(saved.status).toBe(200);
    expect(saved.body.data).toEqual(expect.objectContaining({
      status: 'Draft',
      currentStage: 'Self Assessment',
      version: 2,
      selfAssessment: expect.objectContaining({
        achievements: 'Delivered the release',
        completedTasks: 'Completed planned work',
        contributions: 'Supported the team',
        improvements: 'Improve estimation',
        comments: 'Draft notes',
      }),
    }));

    const reloaded = await requestAs('employee', employeeUser)
      .get(`/api/appraisals/records/${record._id}`);
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.data.selfAssessment.completedTasks).toBe('Completed planned work');
    expect(reloaded.body.data.criteriaRatings).toEqual([
      expect.objectContaining({ key: DEFAULT_CRITERIA[0].key, rating: 4 }),
    ]);
  });

  test('final submission requires every criterion and advances to Team Lead Review', async () => {
    await requestAs('admin', admin).post(`/api/appraisals/cycles/${cycle._id}/activate`).send({});
    const record = await AppraisalRecord.findOne({ cycleId: cycle._id });
    const incomplete = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/records/${record._id}/self-assessment`)
      .send({
        version: 1,
        draft: false,
        criteriaRatings: [{ key: DEFAULT_CRITERIA[0].key, rating: 4 }],
      });
    expect(incomplete.status).toBe(422);

    const submitted = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/records/${record._id}/self-assessment`)
      .send({
        version: 1,
        draft: false,
        achievements: 'Completed all goals',
        criteriaRatings: DEFAULT_CRITERIA.map(({ key }) => ({ key, rating: 4 })),
      });

    expect(submitted.status).toBe(201);
    expect(submitted.body.data).toEqual(expect.objectContaining({
      status: 'Submitted',
      currentStage: 'Team Lead Review',
      version: 2,
    }));
    expect(submitted.body.data.selfAssessment.status).toBe('Submitted');
    expect(submitted.body.data.criteriaRatings).toHaveLength(8);

    const stale = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/records/${record._id}/self-assessment`)
      .send({ version: 1, draft: true });
    expect(stale.status).toBe(409);
    expect(stale.body.errorCode).toBe('APPRAISAL_VERSION_CONFLICT');
  });

  test('denies unauthorized activation and returns 404 for missing records', async () => {
    const denied = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(denied.status).toBe(403);

    const missing = await requestAs('employee', employeeUser)
      .get(`/api/appraisals/records/${new mongoose.Types.ObjectId()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.errorCode).toBe('APPRAISAL_RECORD_NOT_FOUND');
  });
});
