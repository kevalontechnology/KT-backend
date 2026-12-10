const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const MonthlySalary = require("../models/MonthlySalary");
const Payslip = require("../models/Payslip");
const User = require("../models/User");
const {
  getMonthlySalaries,
  getMonthlySalaryById,
} = require("../controllers/monthlySalaryController");
const { getSalarySlipHtml } = require("../controllers/salarySlipController");

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const uri = mongoServer.getUri();
  await mongoose.connect(uri);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

describe("Payslip Collection and Synchronization", () => {
  beforeEach(async () => {
    await MonthlySalary.deleteMany({});
    await Payslip.deleteMany({});
    await User.deleteMany({});
  });

  test("explicitly creates 'payslips' collection in database", async () => {
    await Payslip.syncAllMonthlySalariesToPayslips();
    const collections = await mongoose.connection.db.listCollections({ name: "payslips" }).toArray();
    expect(collections.length).toBe(1);
    expect(collections[0].name).toBe("payslips");
  });

  test("automatically creates a Payslip document when a MonthlySalary is saved", async () => {
    const user = await User.create({
      name: "Payroll User",
      email: "payroll-user@example.com",
      phoneNumber: "9876543210",
      password: "Password123!",
      role: "employee",
    });

    const monthlySalary = await MonthlySalary.create({
      userId: user._id,
      employeeId: user._id,
      month: 10,
      year: 2026,
      basicSalary: 30000,
      hra: 10000,
      conveyanceAllowance: 2000,
      medicalAllowance: 1500,
      specialAllowance: 5000,
      grossSalary: 48500,
      pfDeduction: 1800,
      totalDeduction: 1800,
      netSalary: 46700,
      status: "Approved",
    });

    // Check that Payslip document was synced to collection 'payslips'
    const payslipDoc = await Payslip.findOne({ payrollId: monthlySalary._id });
    expect(payslipDoc).toBeDefined();
    expect(payslipDoc).not.toBeNull();
    expect(payslipDoc.userId.toString()).toBe(user._id.toString());
    expect(payslipDoc.month).toBe(10);
    expect(payslipDoc.year).toBe(2026);
    expect(payslipDoc.grossSalary).toBe(48500);
    expect(payslipDoc.netSalary).toBe(46700);
    expect(payslipDoc.basicSalary).toBe(30000);
  });

  test("employee payroll reads are owner-scoped and paginated", async () => {
    const employee = await User.create({
      name: "Scoped Employee",
      email: "scoped-employee@example.com",
      phoneNumber: "9876543201",
      password: "Password123!",
      role: "employee",
    });
    const otherEmployee = await User.create({
      name: "Other Employee",
      email: "other-employee@example.com",
      phoneNumber: "9876543202",
      password: "Password123!",
      role: "employee",
    });

    const salaryRecords = await MonthlySalary.create([
      { userId: employee._id, employeeId: employee._id, month: 1, year: 2026 },
      { userId: employee._id, employeeId: employee._id, month: 2, year: 2026 },
      { userId: otherEmployee._id, employeeId: otherEmployee._id, month: 1, year: 2026 },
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

    await getMonthlySalaries(
      { user: employee, query: { page: "1", limit: "1" } },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      pages: 2,
    });
    expect(String(res.body.data[0].userId._id)).toBe(String(employee._id));

    const foreignRecordRes = {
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
    await getMonthlySalaryById(
      { user: employee, params: { id: String(salaryRecords[2]._id) }, query: {} },
      foreignRecordRes,
    );
    expect(foreignRecordRes.statusCode).toBe(404);

    const foreignPayslipRes = {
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
    await getSalarySlipHtml(
      {
        user: employee,
        params: { salaryId: String(salaryRecords[2]._id) },
        body: {},
        query: {},
        headers: {},
        method: "GET",
      },
      foreignPayslipRes,
    );
    expect(foreignPayslipRes.statusCode).toBe(404);
  });

  test("syncAllMonthlySalariesToPayslips backfills any un-synced monthly salaries into payslips collection", async () => {
    const user = await User.create({
      name: "Backfill User",
      email: "backfill-user@example.com",
      phoneNumber: "9876543211",
      password: "Password123!",
      role: "employee",
    });

    // Insert directly into monthlysalaries collection bypassing mongoose hooks
    const rawSalary = {
      userId: user._id,
      employeeId: user._id,
      month: 9,
      year: 2026,
      basicSalary: 25000,
      grossSalary: 35000,
      netSalary: 33000,
      totalDeduction: 2000,
      status: "PAID",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const insertRes = await mongoose.connection.db.collection("monthlysalaries").insertOne(rawSalary);
    expect(insertRes.insertedId).toBeDefined();

    // Verify payslips is currently empty for this record
    let payslipBefore = await Payslip.findOne({ payrollId: insertRes.insertedId });
    expect(payslipBefore).toBeNull();

    // Run syncAllMonthlySalariesToPayslips
    await Payslip.syncAllMonthlySalariesToPayslips();

    // Verify it is now present in payslips collection
    const payslipAfter = await Payslip.findOne({ payrollId: insertRes.insertedId });
    expect(payslipAfter).toBeDefined();
    expect(payslipAfter).not.toBeNull();
    expect(payslipAfter.grossSalary).toBe(35000);
    expect(payslipAfter.netSalary).toBe(33000);
  });
});
