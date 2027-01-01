const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Employee = require("../models/Employee");
const Document = require("../models/Document");
const User = require("../models/User");
const { getEmployeeList } = require("../controllers/employeeController");
const employeeService = require("../services/employee.service");
const documentController = require("../controllers/documentController");

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Employee.deleteMany({});
  await Document.deleteMany({});
  await User.deleteMany({});
});

describe("employee directory privacy", () => {
  it("excludes inactive employees and employees linked to inactive Users from both directories", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const [activeUser, inactiveUser] = await User.create([
      {
        name: "Active Directory User",
        email: "active-directory@example.com",
        phoneNumber: "9876543207",
        password: "StrongPass123",
        role: "employee",
        isActive: true,
        status: "Active",
      },
      {
        name: "Inactive Directory User",
        email: "inactive-directory@example.com",
        phoneNumber: "9876543208",
        password: "StrongPass123",
        role: "employee",
        isActive: false,
        status: "Blocked",
      },
    ]);
    const employees = await Employee.create([
      {
        companyId,
        name: "Active Employee",
        email: "active-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
        userID: activeUser._id,
      },
      {
        companyId,
        name: "Terminated Employee",
        email: "terminated-directory-employee@example.com",
        employeeStatus: "Terminated",
        status: "TERMINATED",
      },
      {
        companyId,
        name: "Disabled Employee",
        email: "disabled-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
      },
      {
        companyId,
        name: "Inactive Linked User Employee",
        email: "inactive-linked-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
        userId: inactiveUser._id,
      },
      {
        companyId,
        name: "Explicitly Inactive Employee",
        email: "explicitly-inactive-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
      },
      {
        companyId,
        name: "Archived Status Employee",
        email: "archived-status-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
      },
    ]);
    const [activeEmployee, , disabledEmployee, , explicitlyInactiveEmployee, archivedStatusEmployee] = employees;
    await Employee.collection.updateOne(
      { _id: disabledEmployee._id },
      { $set: { employmentStatus: "Disabled" } },
    );
    await Employee.collection.updateOne(
      { _id: explicitlyInactiveEmployee._id },
      { $set: { isActive: false } },
    );
    await Employee.collection.updateOne(
      { _id: archivedStatusEmployee._id },
      { $set: { status: "Archived" } },
    );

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
    await getEmployeeList({
      user: { _id: new mongoose.Types.ObjectId(), role: "admin", companyId },
      query: { page: "1", limit: "10" },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.employees.map((employee) => String(employee._id))).toEqual([
      String(activeEmployee._id),
    ]);
    expect(res.body.pagination.total).toBe(1);

    const financeDirectory = await employeeService.listEmployees(companyId, { page: 1, limit: 10 });
    expect(financeDirectory.items.map((employee) => employee.id)).toEqual([
      String(activeEmployee._id),
    ]);
    expect(financeDirectory.pagination.total).toBe(1);
  });

  it("omits salary and sensitive personal fields and returns pagination metadata", async () => {
    const companyId = new mongoose.Types.ObjectId();
    await Employee.create({
      companyId,
      name: "Kavya Mehta",
      firstName: "Kavya",
      lastName: "Mehta",
      email: "kavya@example.com",
      phoneNumber: "9876543203",
      dob: new Date("1995-01-01"),
      address: "Private address",
      emergencyContact: { name: "Contact", phone: "9876543204" },
      salaryStructure: { basicSalary: 50000, grossSalary: 65000 },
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

    await getEmployeeList({
      user: { _id: new mongoose.Types.ObjectId(), role: "admin", companyId },
      query: { page: "1", limit: "10" },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      pages: 1,
    });
    expect(res.body.employees).toHaveLength(1);
    for (const field of [
      "email",
      "phoneNumber",
      "dob",
      "gender",
      "bloodGroup",
      "address",
      "emergencyContact",
      "salaryStructure",
    ]) {
      expect(res.body.employees[0]).not.toHaveProperty(field);
    }
  });

  it("limits employee document reads and deletes to the linked employee record", async () => {
    const employeeUser = await User.create({
      name: "Document Owner",
      email: "document-owner@example.com",
      phoneNumber: "9876543205",
      password: "StrongPass123",
      role: "employee",
    });
    const otherUser = await User.create({
      name: "Other Owner",
      email: "other-owner@example.com",
      phoneNumber: "9876543206",
      password: "StrongPass123",
      role: "employee",
    });
    const [employee, otherEmployee] = await Promise.all([
      Employee.create({
        firstName: "Document",
        lastName: "Owner",
        email: employeeUser.email,
        userID: employeeUser._id,
      }),
      Employee.create({
        firstName: "Other",
        lastName: "Owner",
        email: otherUser.email,
        userID: otherUser._id,
      }),
    ]);
    const [ownDocument, foreignDocument] = await Document.create([
      {
        title: "Own file",
        documentType: "employee",
        referenceId: employee._id,
        fileName: "own.pdf",
        fileUrl: "https://example.com/own.pdf",
      },
      {
        title: "Foreign file",
        documentType: "employee",
        referenceId: otherEmployee._id,
        fileName: "foreign.pdf",
        fileUrl: "https://example.com/foreign.pdf",
      },
    ]);

    const listRes = {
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
    await documentController.getAllDocuments(
      { user: employeeUser, query: {} },
      listRes,
    );

    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.data.map((doc) => String(doc._id))).toEqual([
      String(ownDocument._id),
    ]);

    const deleteRes = {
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
    await documentController.deleteDocument(
      { user: employeeUser, params: { id: String(foreignDocument._id) } },
      deleteRes,
    );

    expect(deleteRes.statusCode).toBe(404);
    expect(await Document.exists({ _id: foreignDocument._id })).toBeTruthy();
  });
});
