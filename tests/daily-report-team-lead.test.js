const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const DailyReport = require("../models/DailyReport");
const Employee = require("../models/Employee");
const Team = require("../models/Team");
const User = require("../models/User");
const dailyReportController = require("../controllers/dailyReportController");

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

beforeEach(async () => {
  await Promise.all([
    DailyReport.deleteMany({}),
    Employee.deleteMany({}),
    Team.deleteMany({}),
    User.deleteMany({}),
  ]);
});

const createMockRes = () => ({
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

describe("getTeamLeadDailyReports", () => {
  it("returns reports only for employees assigned to the logged-in team lead", async () => {
    const [teamLead, assignedEmployee, unassignedEmployee] = await User.create([
      {
        name: "Team Lead",
        email: "lead@example.com",
        phoneNumber: "9000000001",
        password: "StrongPassword123",
        role: "team lead",
      },
      {
        name: "Assigned Employee",
        email: "assigned@example.com",
        phoneNumber: "9000000002",
        password: "StrongPassword123",
        role: "employee",
      },
      {
        name: "Unassigned Employee",
        email: "unassigned@example.com",
        phoneNumber: "9000000003",
        password: "StrongPassword123",
        role: "employee",
      },
    ]);
    const employee = await Employee.create({
      email: assignedEmployee.email,
      userID: assignedEmployee._id,
    });

    await Team.create({
      teamLeadUser: teamLead._id,
      employees: [employee._id],
    });

    const projectId = new mongoose.Types.ObjectId();
    await DailyReport.create([
      {
        employeeId: assignedEmployee._id,
        projectId,
        todaysWork: "Assigned employee report",
        hoursWorked: 7,
      },
      {
        employeeId: employee._id,
        projectId,
        todaysWork: "Assigned employee report using employee ID",
        hoursWorked: 6,
      },
      {
        employeeId: teamLead._id,
        projectId,
        todaysWork: "Team lead's own report",
        hoursWorked: 8,
      },
      {
        employeeId: unassignedEmployee._id,
        projectId,
        todaysWork: "Unassigned employee report",
        hoursWorked: 8,
      },
    ]);

    const req = {
      user: teamLead,
      query: { teamLeadId: unassignedEmployee._id.toString() },
    };
    const res = createMockRes();

    await dailyReportController.getTeamLeadDailyReports(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.count).toBe(2);
    expect(res.body.data.map((report) => report.todaysWork)).toEqual(
      expect.arrayContaining([
        "Assigned employee report",
        "Assigned employee report using employee ID",
      ])
    );
  });
});

describe("getAdminDailyReports", () => {
  it("returns daily reports for employees in the admin's company only", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const otherCompanyId = new mongoose.Types.ObjectId();
    const [companyEmployee, outsideEmployee] = await User.create([
      {
        name: "Company Employee",
        email: "company-employee@example.com",
        phoneNumber: "9000000011",
        password: "StrongPassword123",
        role: "employee",
        companyId,
        profileImage: "https://example.com/company-employee.png",
      },
      {
        name: "Outside Employee",
        email: "outside-employee@example.com",
        phoneNumber: "9000000012",
        password: "StrongPassword123",
        role: "employee",
        companyId: otherCompanyId,
      },
    ]);
    const employeeWithoutCompany = await User.create({
      name: "Employee Without Company Link",
      email: "unlinked-employee@example.com",
      phoneNumber: "9000000013",
      password: "StrongPassword123",
      role: "employee",
    });
    const projectId = new mongoose.Types.ObjectId();
    await DailyReport.create([
      {
        employeeId: companyEmployee._id,
        companyId,
        projectId,
        todaysWork: "Company report",
        hoursWorked: 7,
      },
      {
        employeeId: outsideEmployee._id,
        companyId: otherCompanyId,
        projectId,
        todaysWork: "Outside report",
        hoursWorked: 8,
      },
      {
        employeeId: employeeWithoutCompany._id,
        companyId,
        projectId,
        todaysWork: "Company-scoped report without employee company link",
        hoursWorked: 6,
      },
    ]);
    const req = { user: { companyId }, query: {} };
    const res = createMockRes();

    await dailyReportController.getAdminDailyReports(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.data.map((report) => report.todaysWork)).toEqual(
      expect.arrayContaining([
        "Company report",
        "Company-scoped report without employee company link",
      ])
    );
    const populatedCompanyReport = res.body.data.find(
      (report) => report.todaysWork === "Company report"
    );
    expect(populatedCompanyReport.employeeId.name).toBe("Company Employee");
    expect(populatedCompanyReport.employeeId.profileImage).toBe("https://example.com/company-employee.png");
  });
});

describe("daily report status filtering", () => {
  it("persists status values and filters reports by status", async () => {
    const employeeId = new mongoose.Types.ObjectId();
    const [pending, approved] = await DailyReport.create([
      {
        employeeId,
        todaysWork: "Pending report",
        hoursWorked: 6,
      },
      {
        employeeId,
        todaysWork: "Approved report",
        hoursWorked: 7,
        status: "Approved",
      },
    ]);

    expect(pending.status).toBe("Pending");
    expect(approved.status).toBe("Approved");

    const res = createMockRes();
    await dailyReportController.getAllDailyReports(
      {
        user: { _id: employeeId, role: "employee" },
        query: { status: "Approved" },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.data[0].todaysWork).toBe("Approved report");
  });

  it("scopes HR report listings to the company and includes only safe legacy reports", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const otherCompanyId = new mongoose.Types.ObjectId();
    const [hr, employee, otherEmployee] = await User.create([
      {
        name: "Report HR",
        email: "report-hr@example.com",
        phoneNumber: "9000000041",
        password: "StrongPassword123",
        role: "hr",
        companyId,
      },
      {
        name: "Report Employee",
        email: "report-employee@example.com",
        phoneNumber: "9000000042",
        password: "StrongPassword123",
        role: "employee",
        companyId,
      },
      {
        name: "Other Company Employee",
        email: "other-report-employee@example.com",
        phoneNumber: "9000000043",
        password: "StrongPassword123",
        role: "employee",
        companyId: otherCompanyId,
      },
    ]);
    await DailyReport.create([
      {
        employeeId: employee._id,
        companyId,
        todaysWork: "Company report",
        hoursWorked: 6,
      },
      {
        employeeId: employee._id,
        todaysWork: "Legacy company report",
        hoursWorked: 5,
      },
      {
        employeeId: otherEmployee._id,
        companyId: otherCompanyId,
        todaysWork: "Other company report",
        hoursWorked: 7,
      },
    ]);

    const res = createMockRes();
    await dailyReportController.getAllDailyReports(
      { user: hr, query: {} },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.data.map((report) => report.todaysWork)).toEqual(
      expect.arrayContaining(["Company report", "Legacy company report"])
    );
    expect(res.body.data.map((report) => report.todaysWork)).not.toContain(
      "Other company report"
    );
  });

  it("rejects malformed report filters instead of silently widening results", async () => {
    const res = createMockRes();
    await dailyReportController.getAllDailyReports(
      {
        user: { _id: new mongoose.Types.ObjectId(), role: "admin", companyId: new mongoose.Types.ObjectId() },
        query: { projectId: "not-an-object-id" },
      },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe("Invalid projectId");
  });
});
