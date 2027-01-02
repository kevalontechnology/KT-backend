jest.mock("../utils/assignmentNotifications", () => ({
  notifyNewAssignments: jest.fn().mockResolvedValue(undefined),
}));

const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/User");
const Employee = require("../models/Employee");
const Team = require("../models/Team");
const Attendance = require("../models/Attendance");
const authController = require("../controllers/auth.controller");
const attendanceController = require("../controllers/attendanceController");
const {
  createOrUpdateTeam,
  getDashboard,
  getMyTeam,
} = require("../controllers/teamLeadController");

let mongo;

const createResponse = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([
    Attendance.deleteMany({}),
    Team.deleteMany({}),
    Employee.deleteMany({}),
    User.deleteMany({}),
  ]);
});

describe("team lead assignment propagation", () => {
  it("returns company-scoped HR team members once by canonical employee identity", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const otherCompanyId = new mongoose.Types.ObjectId();
    const [hr, leadUser, memberUser, otherLeadUser, otherMemberUser] = await User.create([
      {
        name: "Directory HR",
        email: "directory-hr@example.com",
        phoneNumber: "9000000201",
        password: "StrongPassword123",
        role: "hr",
        companyId,
      },
      {
        name: "Directory Lead",
        email: "directory-lead@example.com",
        phoneNumber: "9000000202",
        password: "StrongPassword123",
        role: "team lead",
        companyId,
        isApproved: true,
      },
      {
        name: "Directory Member",
        email: "directory-member@example.com",
        phoneNumber: "9000000203",
        password: "StrongPassword123",
        role: "employee",
        companyId,
        isApproved: true,
      },
      {
        name: "Other Lead",
        email: "other-directory-lead@example.com",
        phoneNumber: "9000000204",
        password: "StrongPassword123",
        role: "team lead",
        companyId: otherCompanyId,
        isApproved: true,
      },
      {
        name: "Other Member",
        email: "other-directory-member@example.com",
        phoneNumber: "9000000205",
        password: "StrongPassword123",
        role: "employee",
        companyId: otherCompanyId,
        isApproved: true,
      },
    ]);
    const [leadEmployee, memberEmployee, otherLeadEmployee, otherMemberEmployee] =
      await Employee.create([
        {
          companyId,
          userID: leadUser._id,
          synchronizationKey: leadUser._id,
          email: leadUser.email,
          firstName: "Directory",
          lastName: "Lead",
          isTeamLead: true,
        },
        {
          companyId,
          userID: memberUser._id,
          synchronizationKey: memberUser._id,
          email: memberUser.email,
          firstName: "Directory",
          lastName: "Member",
        },
        {
          companyId: otherCompanyId,
          userID: otherLeadUser._id,
          synchronizationKey: otherLeadUser._id,
          email: otherLeadUser.email,
          firstName: "Other",
          lastName: "Lead",
          isTeamLead: true,
        },
        {
          companyId: otherCompanyId,
          userID: otherMemberUser._id,
          synchronizationKey: otherMemberUser._id,
          email: otherMemberUser.email,
          firstName: "Other",
          lastName: "Member",
        },
      ]);
    await Team.create([
      {
        name: "Company Team",
        teamLeadUser: leadUser._id,
        teamLeadEmployee: leadEmployee._id,
        employees: [memberEmployee._id],
        developers: [memberUser._id],
        teamMembers: [memberUser._id],
      },
      {
        name: "Other Company Team",
        teamLeadUser: otherLeadUser._id,
        teamLeadEmployee: otherLeadEmployee._id,
        employees: [otherMemberEmployee._id],
      },
    ]);

    const response = createResponse();
    await getMyTeam({ user: hr }, response);

    expect(response.statusCode).toBe(200);
    expect(response.body.total).toBe(1);
    expect(response.body.data[0].name).toBe("Company Team");
    expect(response.body.data[0].employees).toHaveLength(1);
    expect(String(response.body.data[0].employees[0]._id)).toBe(
      String(memberEmployee._id)
    );
    expect(response.body.data[0].totalEmployees).toBe(1);
  });

  it("makes a created team assignment visible to the employee and team-scoped app APIs", async () => {
    const [leadUser, memberUser] = await User.create([
      {
        name: "Pallav",
        email: "pallav@example.com",
        phoneNumber: "9000000101",
        password: "StrongPassword123",
        role: "employee",
      },
      {
        name: "Rana Sujal",
        email: "rana@example.com",
        phoneNumber: "9000000102",
        password: "StrongPassword123",
        role: "employee",
      },
    ]);
    const [leadEmployee, memberEmployee] = await Employee.create([
      {
        userID: leadUser._id,
        email: leadUser.email,
        firstName: "Pallav",
        lastName: "Lead",
      },
      {
        userID: memberUser._id,
        email: memberUser.email,
        firstName: "Rana",
        lastName: "Sujal",
        employeeID: "EMP0102",
      },
    ]);

    const createResponseObject = createResponse();
    await createOrUpdateTeam(
      {
        body: {
          teamLead: String(leadUser._id),
          employees: [String(memberEmployee._id)],
        },
      },
      createResponseObject
    );

    expect(createResponseObject.statusCode).toBe(201);
    const persistedMember = await Employee.findById(memberEmployee._id);
    expect(String(persistedMember.teamLeadUser)).toBe(String(leadUser._id));
    expect(String(persistedMember.teamLeadEmployee)).toBe(String(leadEmployee._id));

    const [otherLeadUser, otherLeadEmployee] = await Promise.all([
      User.create({
        name: "Other Lead",
        email: "other-lead@example.com",
        phoneNumber: "9000000103",
        password: "StrongPassword123",
        role: "team lead",
      }),
      Employee.create({
        email: "other-lead@example.com",
        firstName: "Other",
        lastName: "Lead",
        isTeamLead: true,
      }),
    ]);
    await Team.create({
      name: "Other Team",
      teamLeadUser: otherLeadUser._id,
      teamLeadEmployee: otherLeadEmployee._id,
      employees: [],
    });

    const teamResponse = createResponse();
    await getMyTeam({ user: leadUser }, teamResponse);
    expect(teamResponse.statusCode).toBe(200);
    expect(teamResponse.body.data).toHaveLength(1);
    expect(
      teamResponse.body.data
        .flatMap((team) => team.employees)
        .map((employee) => employee._id.toString())
    ).toContain(memberEmployee._id.toString());

    const memberTeamResponse = createResponse();
    await getMyTeam({ user: memberUser }, memberTeamResponse);
    expect(memberTeamResponse.statusCode).toBe(200);
    expect(memberTeamResponse.body.data).toHaveLength(1);
    expect(memberTeamResponse.body.data[0]._id.toString()).toBe(
      teamResponse.body.data[0]._id.toString()
    );

    const authResponse = createResponse();
    await authController.getMyTeamLead(
      { user: memberUser },
      authResponse,
      (error) => {
        throw error;
      }
    );
    expect(authResponse.statusCode).toBe(200);
    expect(String(authResponse.body.data.teamLead.userId)).toBe(
      String(leadUser._id)
    );

    await Attendance.create({
      userId: memberUser._id,
      userType: "employee",
      date: "2026-12-10",
      checkInTime: new Date("2026-12-10T09:00:00.000Z"),
      approvalStatus: "pending",
    });
    const attendanceResponse = createResponse();
    const authenticatedLead = await User.findById(leadUser._id);
    await attendanceController.getPendingAttendance(
      { user: authenticatedLead, query: {} },
      attendanceResponse
    );

    expect(attendanceResponse.statusCode).toBe(200);
    expect(attendanceResponse.body.data).toHaveLength(1);
    expect(String(attendanceResponse.body.data[0].userId._id)).toBe(
      String(memberUser._id)
    );

    const dashboardResponse = createResponse();
    await getDashboard({ user: authenticatedLead }, dashboardResponse);
    expect(dashboardResponse.statusCode).toBe(200);
    expect(dashboardResponse.body.data.totalTeam).toBe(1);
    expect(dashboardResponse.body.data.todayAttendance).toBe(1);
  });
});
