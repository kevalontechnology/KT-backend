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
  const withIdentity = (testRequest) => {
    testRequest
      .set('x-test-role', role)
      .set('x-test-user', String(user._id));
    if (user.companyId) testRequest.set('x-test-company', String(user.companyId));
    return testRequest;
  };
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
      companyId: req.get('x-test-company') || null,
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

  test('activation resolves a legacy Employee.user link through a unique Team membership', async () => {
    employee.user = employeeUser._id;
    employee.userID = null;
    employee.userId = null;
    employee.teamLeadEmployee = null;
    await employee.save();
    await Team.create({
      name: 'Legacy User Membership',
      teamLeadUser: teamLead._id,
      interns: [employeeUser._id],
    });

    const activated = await requestAs('admin', admin)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(activated.status).toBe(200);
    const record = await AppraisalRecord.findOne({ cycleId: cycle._id }).lean();
    expect(String(record.assignedTeamLeadId)).toBe(String(teamLead._id));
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

    const readiness = await requestAs('hr', hr)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(readiness.status).toBe(200);
    expect(readiness.body.data).toEqual(expect.objectContaining({
      eligibleEmployees: 2,
      validReviewerAssignments: 1,
      missingReviewerAssignments: 1,
      invalidReviewerAssignments: 0,
      ready: false,
    }));
    expect(readiness.body.data.issues).toEqual([
      expect.objectContaining({
        employeeId: String(missingEmployee._id),
        status: 'missing',
        code: 'REVIEWER_ASSIGNMENT_MISSING',
      }),
    ]);
    expect(JSON.stringify(readiness.body.data)).not.toContain(missingEmployee.name);

    const response = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});

    expect(response.status).toBe(422);
    expect(response.body.errorCode).toBe('APPRAISAL_REVIEWER_ASSIGNMENT_REQUIRED');
    expect(response.body.message).not.toContain('Kuresh Punawala');
    expect(response.body.message).not.toContain(String(missingEmployee._id));
    expect(response.body.details.readiness).toEqual(expect.objectContaining({
      ready: false,
      eligibleEmployees: 2,
      issues: [
        expect.objectContaining({
          employeeId: String(missingEmployee._id),
          status: 'missing',
          code: 'REVIEWER_ASSIGNMENT_MISSING',
        }),
      ],
    }));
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
    expect(response.body.message).not.toContain('Inactive Reviewer');
    expect(response.body.details.readiness.issues).toEqual([
      expect.objectContaining({
        employeeId: String(employee._id),
        status: 'invalid',
        code: 'REVIEWER_INACTIVE',
      }),
    ]);
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(0);
    expect((await AppraisalCycle.findById(cycle._id)).status).toBe('Draft');
  });

  test('readiness rejects an active same-company user without an authorized reviewer role', async () => {
    const unauthorizedReviewer = await User.create({
      name: 'Employee Reviewer',
      email: 'employee-reviewer@appraisal.test',
      phoneNumber: '9000000309',
      password: 'Password123!',
      role: 'employee',
      isActive: true,
    });
    cycle.reviewerAssignments = [{
      employeeId: employee._id,
      teamLeadId: unauthorizedReviewer._id,
    }];
    await cycle.save();

    const readiness = await requestAs('hr', hr)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);

    expect(readiness.status).toBe(200);
    expect(readiness.body.data.ready).toBe(false);
    expect(readiness.body.data.issues).toEqual([
      expect.objectContaining({
        employeeId: String(employee._id),
        status: 'invalid',
        code: 'REVIEWER_ROLE_INVALID',
      }),
    ]);

    const activation = await requestAs('hr', hr)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(activation.status).toBe(422);
    expect(activation.body.details.readiness.issues[0].code).toBe('REVIEWER_ROLE_INVALID');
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
    expect(response.body.message).not.toContain('Employee');
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(0);
    expect((await AppraisalCycle.findById(cycle._id)).status).toBe('Draft');
  });

  test('readiness distinguishes a stale employee manager reference from a missing relationship', async () => {
    employee.teamLeadEmployee = null;
    employee.teamLeadUser = new mongoose.Types.ObjectId();
    await employee.save();

    const readiness = await requestAs('hr', hr)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(readiness.status).toBe(200);
    expect(readiness.body.data.invalidReviewerAssignments).toBe(1);
    expect(readiness.body.data.missingReviewerAssignments).toBe(0);
    expect(readiness.body.data.issues[0].code).toBe('MANAGER_REFERENCE_INVALID');
  });

  test('readiness rejects self-assignment and reviewers from another organization', async () => {
    cycle.reviewerAssignments = [{
      employeeId: employee._id,
      teamLeadId: employeeUser._id,
    }];
    await cycle.save();

    const selfAssignment = await requestAs('admin', admin)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(selfAssignment.status).toBe(200);
    expect(selfAssignment.body.data.invalidReviewerAssignments).toBe(1);
    expect(selfAssignment.body.data.issues[0].code).toBe('REVIEWER_SELF_ASSIGNMENT');

    const companyA = new mongoose.Types.ObjectId();
    const companyB = new mongoose.Types.ObjectId();
    await Employee.updateOne({ _id: employee._id }, { $set: { companyId: companyA } });
    cycle.companyId = companyA;
    const externalReviewer = await User.create({
      name: 'External Reviewer',
      email: 'external-reviewer@appraisal.test',
      phoneNumber: '9000000308',
      password: 'Password123!',
      role: 'team lead',
      companyId: companyB,
      isActive: true,
    });
    cycle.reviewerAssignments = [{
      employeeId: employee._id,
      teamLeadId: externalReviewer._id,
    }];
    await cycle.save();

    const crossOrganization = await requestAs('admin', admin)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(crossOrganization.status).toBe(200);
    expect(crossOrganization.body.data.invalidReviewerAssignments).toBe(1);
    expect(crossOrganization.body.data.issues[0].code).toBe('REVIEWER_OUTSIDE_ORGANIZATION');

    const failedActivation = await requestAs('admin', admin)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(failedActivation.status).toBe(422);
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(0);
    expect((await AppraisalCycle.findById(cycle._id)).status).toBe('Draft');
  });

  test('eligibility filters exclude inactive, excluded, and non-matching employees before reviewer validation', async () => {
    const inactiveEmployee = await Employee.create({
      name: 'Inactive Employee',
      email: 'inactive-employee@appraisal.test',
      employeeStatus: 'Inactive',
    });
    const excludedEmployee = await Employee.create({
      name: 'Excluded Employee',
      email: 'excluded-employee@appraisal.test',
      teamLeadUser: teamLead._id,
      employeeStatus: 'Active',
      role: 'employee',
    });
    employee.role = 'employee';
    await employee.save();
    cycle.eligibleEmployees = [employee._id, inactiveEmployee._id, excludedEmployee._id];
    cycle.excludedEmployees = [excludedEmployee._id];
    cycle.eligibleEmploymentTypes = ['employee'];
    await cycle.save();

    const readiness = await requestAs('admin', admin)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(readiness.status).toBe(200);
    expect(readiness.body.data.eligibleEmployees).toBe(1);
    expect(readiness.body.data.validReviewerAssignments).toBe(1);
    expect(readiness.body.data.ready).toBe(true);

    const activation = await requestAs('admin', admin)
      .post(`/api/appraisals/cycles/${cycle._id}/activate`)
      .send({});
    expect(activation.status).toBe(200);
    expect(await AppraisalRecord.countDocuments({ cycleId: cycle._id })).toBe(1);
    expect(String((await AppraisalRecord.findOne({ cycleId: cycle._id })).employeeId))
      .toBe(String(employee._id));
  });

  test('activation-readiness enforces the cycle manager role and company scope', async () => {
    const deniedRole = await requestAs('employee', employeeUser)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(deniedRole.status).toBe(403);

    const companyA = new mongoose.Types.ObjectId();
    const companyB = new mongoose.Types.ObjectId();
    cycle.companyId = companyA;
    await cycle.save();
    const otherCompanyHr = await User.create({
      name: 'Other Company HR',
      email: 'other-company-hr@appraisal.test',
      phoneNumber: '9000000309',
      password: 'Password123!',
      role: 'hr',
      companyId: companyB,
      isActive: true,
    });
    const deniedScope = await requestAs('hr', otherCompanyHr)
      .get(`/api/appraisals/cycles/${cycle._id}/activation-readiness`);
    expect(deniedScope.status).toBe(404);
  });

  test('cycle creation rejects employee/reviewer references outside its company and non-User reviewer IDs', async () => {
    const companyA = new mongoose.Types.ObjectId();
    const companyB = new mongoose.Types.ObjectId();
    admin.companyId = companyA;
    await Employee.updateOne({ _id: employee._id }, { $set: { companyId: companyA } });
    const externalEmployee = await Employee.create({
      name: 'External Employee',
      email: 'external-employee@appraisal.test',
      companyId: companyB,
      employeeStatus: 'Active',
    });
    const externalReviewer = await User.create({
      name: 'External Reviewer',
      email: 'external-cycle-reviewer@appraisal.test',
      phoneNumber: '9000000310',
      password: 'Password123!',
      role: 'team lead',
      companyId: companyB,
      isActive: true,
    });
    const cyclePayload = {
      name: 'Company Scoped Cycle',
      startDate: '2028-01-01T00:00:00.000Z',
      endDate: '2028-12-31T23:59:59.000Z',
      selfAssessmentDeadline: '2029-01-07T23:59:59.000Z',
      teamLeadReviewDeadline: '2029-01-14T23:59:59.000Z',
      hrReviewDeadline: '2029-01-21T23:59:59.000Z',
      adminApprovalDeadline: '2029-01-28T23:59:59.000Z',
      publicationDeadline: '2029-02-04T23:59:59.000Z',
    };

    const outsideEmployee = await requestAs('admin', admin)
      .post('/api/appraisals/cycles')
      .send({ ...cyclePayload, eligibleEmployees: [String(externalEmployee._id)] });
    expect(outsideEmployee.status).toBe(403);

    const outsideReviewer = await requestAs('admin', admin)
      .post('/api/appraisals/cycles')
      .send({
        ...cyclePayload,
        eligibleEmployees: [String(employee._id)],
        reviewerAssignments: [{
          employeeId: String(employee._id),
          teamLeadId: String(externalReviewer._id),
        }],
      });
    expect(outsideReviewer.status).toBe(403);

    const wrongReviewerIdType = await requestAs('admin', admin)
      .post('/api/appraisals/cycles')
      .send({
        ...cyclePayload,
        eligibleEmployees: [String(employee._id)],
        reviewerAssignments: [{
          employeeId: String(employee._id),
          teamLeadId: 'EMP-104',
        }],
      });
    expect(wrongReviewerIdType.status).toBe(400);
    expect(await AppraisalCycle.countDocuments({ name: 'Company Scoped Cycle' })).toBe(0);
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
    expect(response.body.data.items[0].cycle).not.toHaveProperty('reviewerAssignments');
    const teamLeadQueue = await requestAs('team lead', teamLead).get('/api/appraisals/records');
    expect(teamLeadQueue.status).toBe(200);
    expect(teamLeadQueue.body.data.items).toHaveLength(2);
  });

  test('Admin-created cycles are visible to same-scope HR and the four-role workflow is reflected in audit and dashboard APIs', async () => {
    const hrCycles = await requestAs('hr', hr).get('/api/appraisals/cycles');
    expect(hrCycles.status).toBe(200);
    expect(hrCycles.body.data.items.map((item) => item._id)).toContain(String(cycle._id));

    await requestAs('admin', admin).post(`/api/appraisals/cycles/${cycle._id}/activate`).send({});
    const record = await AppraisalRecord.findOne({ cycleId: cycle._id });
    const ratings = DEFAULT_CRITERIA.map(({ key }) => ({ key, rating: 4 }));

    const selfSubmission = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/records/${record._id}/self-assessment`)
      .send({ version: 1, draft: false, achievements: 'Delivered the release', criteriaRatings: ratings });
    expect(selfSubmission.status).toBe(201);
    expect(selfSubmission.body.data.nextResponsibleRole).toBe('Team Lead');
    expect(selfSubmission.body.data.allowedActions).toEqual([]);

    const teamLeadReview = await requestAs('team lead', teamLead)
      .post(`/api/appraisals/records/${record._id}/team-lead-review`)
      .send({ version: 2, criteriaRatings: ratings, comments: 'Strong delivery' });
    expect(teamLeadReview.status).toBe(201);
    const employeePrivateView = await requestAs('employee', employeeUser)
      .get(`/api/appraisals/records/${record._id}`);
    expect(employeePrivateView.body.data).not.toHaveProperty('reviews');
    expect(employeePrivateView.body.data).not.toHaveProperty('finalScore');
    const hrReviewQueueDetail = await requestAs('hr', hr)
      .get(`/api/appraisals/records/${record._id}`);
    expect(hrReviewQueueDetail.body.data.reviews).toEqual([
      expect.objectContaining({ reviewType: 'Team Lead', comments: 'Strong delivery' }),
    ]);

    const hrReview = await requestAs('hr', hr)
      .post(`/api/appraisals/records/${record._id}/hr-review`)
      .send({ version: 3, criteriaRatings: ratings, comments: 'Recommendation verified' });
    expect(hrReview.status).toBe(201);

    const decision = await requestAs('admin', admin)
      .post(`/api/appraisals/records/${record._id}/admin-decision`)
      .send({
        version: 4,
        decision: 'Approved',
        reason: 'Final review complete',
        proposedIncrement: { incrementPercentage: 5 },
      });
    expect(decision.status).toBe(201);
    expect(decision.body.data.record.status).toBe('Approved');
    const adminDetail = await requestAs('admin', admin)
      .get(`/api/appraisals/records/${record._id}`);
    expect(adminDetail.body.data.approvalHistory).toHaveLength(1);

    const published = await requestAs('admin', admin)
      .post(`/api/appraisals/records/${record._id}/publish`)
      .send({ version: 5 });
    expect(published.status).toBe(200);
    expect(published.body.data.status).toBe('Published');

    const acknowledged = await requestAs('employee', employeeUser)
      .post(`/api/appraisals/records/${record._id}/acknowledge`)
      .send({ version: 6, acknowledged: true, response: 'Acknowledged' });
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.body.data.status).toBe('Acknowledged');

    const dashboard = await requestAs('admin', admin).get('/api/appraisals/dashboard');
    expect(dashboard.body.data).toEqual(expect.objectContaining({
      totalCycles: 1,
      activeCycles: 1,
      eligibleEmployees: 1,
      pendingSelfAssessments: 0,
      pendingTeamLeadReviews: 0,
      pendingHrReviews: 0,
      pendingAdminApprovals: 0,
      completedPublished: 1,
      overdueReviews: 0,
    }));

    const audit = await requestAs('hr', hr).get(`/api/appraisals/audit?entityId=${record._id}`);
    expect(audit.status).toBe(200);
    expect(audit.body.data.items.some((item) => item.action === 'PUBLISH')).toBe(true);

    const adminIncrements = await requestAs('admin', admin).get('/api/appraisals/increments');
    expect(adminIncrements.status).toBe(200);
    expect(adminIncrements.body.data.items[0].incrementPercentage).toBe(5);
    const hrIncrements = await requestAs('hr', hr).get('/api/appraisals/increments');
    expect(hrIncrements.status).toBe(200);
    expect(hrIncrements.body.data.items[0]).not.toHaveProperty('incrementPercentage');

    const report = await requestAs('hr', hr).get('/api/appraisals/reports');
    expect(report.status).toBe(200);
    expect(report.body.data.summary).toEqual(expect.objectContaining({
      departmentBreakdown: expect.any(Array),
      ratingDistribution: expect.any(Array),
      cycleProgress: expect.any(Array),
      recommendationSummary: expect.any(Array),
    }));
  });

  test('company-scoped HR can see authorized cycles but cannot read another company appraisal', async () => {
    const companyA = new mongoose.Types.ObjectId();
    const companyB = new mongoose.Types.ObjectId();
    admin.companyId = companyA;
    hr.companyId = companyA;
    await AppraisalCycle.updateOne({ _id: cycle._id }, { $set: { companyId: companyA } });
    await Employee.updateMany(
      { _id: { $in: [employee._id, teamLeadEmployee._id] } },
      { $set: { companyId: companyA } },
    );

    const otherCompanyHr = await User.create({
      name: 'Other Company HR',
      email: 'other-hr@appraisal.test',
      phoneNumber: '9000000307',
      password: 'Password123!',
      role: 'hr',
      companyId: companyB,
      isActive: true,
    });
    const hrCycles = await requestAs('hr', hr).get('/api/appraisals/cycles');
    expect(hrCycles.body.data.items.map((item) => item._id)).toContain(String(cycle._id));
    const otherCycles = await requestAs('hr', otherCompanyHr).get('/api/appraisals/cycles');
    expect(otherCycles.body.data.items).toHaveLength(0);

    await requestAs('admin', admin).post(`/api/appraisals/cycles/${cycle._id}/activate`).send({});
    const record = await AppraisalRecord.findOne({ cycleId: cycle._id });
    const denied = await requestAs('hr', otherCompanyHr).get(`/api/appraisals/records/${record._id}`);
    expect(denied.status).toBe(403);
    expect(denied.body.errorCode).toBe('APPRAISAL_FORBIDDEN');
  });

  test('cycle creation persists a resolved company scope and remains visible to HR', async () => {
    const cyclePayload = {
      name: '2028 Annual Appraisal',
      frequency: 'Yearly',
      startDate: '2028-01-01T00:00:00.000Z',
      endDate: '2028-12-31T23:59:59.000Z',
      selfAssessmentDeadline: '2029-01-07T23:59:59.000Z',
      teamLeadReviewDeadline: '2029-01-14T23:59:59.000Z',
      hrReviewDeadline: '2029-01-21T23:59:59.000Z',
      adminApprovalDeadline: '2029-01-28T23:59:59.000Z',
      publicationDeadline: '2029-02-04T23:59:59.000Z',
    };
    const created = await requestAs('admin', admin)
      .post('/api/appraisals/cycles')
      .send(cyclePayload);
    expect(created.status).toBe(201);
    const visibleToHr = await requestAs('hr', hr).get('/api/appraisals/cycles');
    expect(visibleToHr.body.data.items.map((item) => item._id)).toContain(created.body.data._id);

    const hrWithoutCompanyScope = await requestAs('hr', hr)
      .post('/api/appraisals/cycles')
      .send({ ...cyclePayload, name: 'Unauthorized HR Cycle' });
    expect(hrWithoutCompanyScope.status).toBe(400);
    expect(hrWithoutCompanyScope.body.errorCode).toBe('APPRAISAL_COMPANY_CONTEXT_REQUIRED');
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
