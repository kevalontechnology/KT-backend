jest.mock("../utils/assignmentNotifications", () => ({
  notifyNewAssignments: jest.fn().mockResolvedValue(undefined),
}));

const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Employee = require("../models/Employee");
const Project = require("../models/projectModel");
const User = require("../models/User");
const { assignTeamLead } = require("../controllers/projectController");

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
  mongo = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([
    Employee.deleteMany({}),
    Project.deleteMany({}),
    User.deleteMany({}),
  ]);
});

describe("project team-leader assignment validation", () => {
  it("rejects a non-team-lead without changing employee roles or flags", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const user = await User.create({
      name: "Regular Employee",
      email: "regular-project-employee@example.com",
      phoneNumber: "9000000301",
      password: "StrongPassword123",
      role: "employee",
      companyId,
      isApproved: true,
    });
    const employee = await Employee.create({
      companyId,
      userID: user._id,
      synchronizationKey: user._id,
      email: user.email,
      firstName: "Regular",
      lastName: "Employee",
      isTeamLead: false,
    });
    const project = await Project.create({
      projectName: "Assignment Validation",
      clientName: "Kevalon",
    });
    const res = createResponse();

    await assignTeamLead({
      params: { id: String(project._id) },
      body: { teamLeadId: String(employee._id) },
      user: { _id: new mongoose.Types.ObjectId(), role: "hr", companyId },
    }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("Selected employee is not an eligible team leader");
    expect((await User.findById(user._id)).role).toBe("employee");
    expect((await Employee.findById(employee._id)).isTeamLead).toBe(false);
  });

  it("assigns an existing eligible team lead without changing their role", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const user = await User.create({
      name: "Eligible Team Lead",
      email: "eligible-project-lead@example.com",
      phoneNumber: "9000000302",
      password: "StrongPassword123",
      role: "team lead",
      companyId,
      isApproved: true,
    });
    const employee = await Employee.create({
      companyId,
      userID: user._id,
      synchronizationKey: user._id,
      email: user.email,
      firstName: "Eligible",
      lastName: "Lead",
      isTeamLead: true,
    });
    const project = await Project.create({
      projectName: "Eligible Assignment",
      clientName: "Kevalon",
    });
    const res = createResponse();

    await assignTeamLead({
      params: { id: String(project._id) },
      body: { teamLeadId: String(user._id) },
      user: { _id: new mongoose.Types.ObjectId(), role: "hr", companyId },
    }, res);

    expect(res.statusCode).toBe(200);
    const teamLeadUserId = res.body.data.teamLeadUser?._id || res.body.data.teamLeadUser;
    const teamLeadEmployeeId = res.body.data.teamLeadEmployee?._id || res.body.data.teamLeadEmployee;
    expect(String(teamLeadUserId)).toBe(String(user._id));
    expect(String(teamLeadEmployeeId)).toBe(String(employee._id));
    expect((await User.findById(user._id)).role).toBe("team lead");
  });
});
