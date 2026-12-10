const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const DailyReport = require("../models/DailyReport");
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
  await DailyReport.deleteMany({});
  await User.deleteMany({});
});

describe("daily report creation safety", () => {
  it("does not create a daily report by default unless submit is explicitly enabled", async () => {
    const user = await User.create({
      name: "Aarav Shah",
      email: "aarav@example.com",
      password: "StrongPass123",
      role: "employee",
      isApproved: true,
    });

    const res = {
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
    };

    await dailyReportController.createDailyReport(
      {
        body: {
          employeeId: user._id.toString(),
          projectId: new mongoose.Types.ObjectId().toString(),
          todaysWork: "Completed login flow QA",
          hoursWorked: 8,
        },
      },
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(await DailyReport.countDocuments()).toBe(0);
  });

  it("creates a daily report when the submission flag is explicitly set", async () => {
    const user = await User.create({
      name: "Meera Joshi",
      email: "meera@example.com",
      password: "StrongPass123",
      role: "employee",
      isApproved: true,
    });

    const res = {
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
    };

    await dailyReportController.createDailyReport(
      {
        body: {
          employeeId: user._id.toString(),
          projectId: new mongoose.Types.ObjectId().toString(),
          todaysWork: "Worked on report export",
          hoursWorked: 7,
          submit: true,
        },
      },
      res,
    );

    expect(res.statusCode).toBe(201);
    expect(await DailyReport.countDocuments()).toBe(1);
  });

  it("creates a report with a custom project name when Other is selected", async () => {
    const user = await User.create({
      name: "Riya Patel",
      email: "riya@example.com",
      password: "StrongPass123",
      role: "employee",
      isApproved: true,
    });

    const res = {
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
    };

    await dailyReportController.createDailyReport(
      {
        body: {
          employeeId: user._id.toString(),
          projectId: "Other",
          otherProjectName: "Internal Training",
          todaysWork: "Prepared the training material",
          hoursWorked: 3,
          submit: true,
        },
      },
      res,
    );

    expect(res.statusCode).toBe(201);
    expect(res.body.data.projectId).toBeNull();
    expect(res.body.data.otherProjectName).toBe("Internal Training");

    const savedReport = await DailyReport.findById(res.body.data._id);
    expect(savedReport.projectId).toBeNull();
    expect(savedReport.otherProjectName).toBe("Internal Training");
  });

  it("requires a custom project name when Other is selected", async () => {
    const user = await User.create({
      name: "Kiran Shah",
      email: "kiran@example.com",
      password: "StrongPass123",
      role: "employee",
      isApproved: true,
    });

    const res = {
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
    };

    await dailyReportController.createDailyReport(
      {
        body: {
          employeeId: user._id.toString(),
          projectId: "Other",
          todaysWork: "Worked on an unassigned task",
          hoursWorked: 2,
          submit: true,
        },
      },
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/otherProjectName/);
    expect(await DailyReport.countDocuments()).toBe(0);
  });

  it("prevents employees from creating reports for another employee", async () => {
    const user = await User.create({
      name: "Nisha Patel",
      email: "nisha@example.com",
      password: "StrongPass123",
      role: "employee",
      isApproved: true,
    });
    const res = {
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
    };

    await dailyReportController.createDailyReport(
      {
        user,
        body: {
          employeeId: new mongoose.Types.ObjectId().toString(),
          todaysWork: "Attempted to submit another employee's report",
          hoursWorked: 4,
          projectId: new mongoose.Types.ObjectId().toString(),
          submit: true,
        },
      },
      res,
    );

    expect(res.statusCode).toBe(403);
    expect(await DailyReport.countDocuments()).toBe(0);
  });

  it("limits employee daily report lists to their own reports", async () => {
    const [employee, otherEmployee] = await Promise.all([
      User.create({
        name: "Aarav Shah",
        email: "aarav2@example.com",
        phoneNumber: "9876543210",
        password: "StrongPass123",
        role: "employee",
        isApproved: true,
      }),
      User.create({
        name: "Meera Joshi",
        email: "meera2@example.com",
        phoneNumber: "9876543211",
        password: "StrongPass123",
        role: "employee",
        isApproved: true,
      }),
    ]);

    await DailyReport.create([
      {
        employeeId: employee._id,
        todaysWork: "Employee's report",
        hoursWorked: 4,
      },
      {
        employeeId: otherEmployee._id,
        todaysWork: "Other employee's report",
        hoursWorked: 5,
      },
    ]);

    const res = {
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
    };
    await dailyReportController.getAllDailyReports(
      { user: employee, query: {} },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.data[0].employeeId._id.toString()).toBe(employee._id.toString());
  });
});
