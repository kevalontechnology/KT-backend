const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Employee = require("../models/Employee");
const Document = require("../models/Document");
const User = require("../models/User");
const { getEmployeeList } = require("../controllers/employeeController");
const { getAllUsers } = require("../controllers/userControllers");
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
  it("returns company-wide directory counts for HR and admin without crossing company scope", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const otherCompanyId = new mongoose.Types.ObjectId();
    const hrBranchId = new mongoose.Types.ObjectId();
    const otherBranchId = new mongoose.Types.ObjectId();
    const [hrUser, employeeUser, otherCompanyUser] = await User.create([
      {
        name: "Directory HR",
        email: "directory-hr@example.com",
        phoneNumber: "9876543210",
        password: "StrongPass123",
        role: "hr",
        companyId,
        branchId: hrBranchId,
        isApproved: true,
      },
      {
        name: "Directory Employee",
        email: "directory-employee@example.com",
        phoneNumber: "9876543211",
        password: "StrongPass123",
        role: "employee",
        companyId,
        isApproved: true,
      },
      {
        name: "Other Company Employee",
        email: "other-company-employee@example.com",
        phoneNumber: "9876543212",
        password: "StrongPass123",
        role: "employee",
        companyId: otherCompanyId,
        isApproved: true,
      },
    ]);
    const employees = await Employee.create([
      {
        companyId,
        branchId: hrBranchId,
        name: "Directory HR",
        email: hrUser.email,
        employeeStatus: "Active",
        status: "ACTIVE",
        userID: hrUser._id,
        synchronizationKey: hrUser._id,
      },
      {
        companyId,
        branchId: otherBranchId,
        name: "Directory Employee",
        email: employeeUser.email,
        employeeStatus: "Active",
        status: "ACTIVE",
        userID: employeeUser._id,
        synchronizationKey: employeeUser._id,
      },
      {
        companyId: otherCompanyId,
        name: "Other Company Employee",
        email: otherCompanyUser.email,
        employeeStatus: "Active",
        status: "ACTIVE",
        userID: otherCompanyUser._id,
        synchronizationKey: otherCompanyUser._id,
      },
    ]);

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

    for (const role of ["hr", "admin"]) {
      const user = {
        _id: hrUser._id,
        role,
        companyId,
        branchId: hrBranchId,
      };
      const usersResponse = createResponse();
      await getAllUsers({ user, query: {} }, usersResponse);

      const employeesResponse = createResponse();
      await getEmployeeList({
        user,
        query: { page: "1", limit: "10" },
      }, employeesResponse);

      expect(usersResponse.statusCode).toBe(200);
      expect(usersResponse.body.totalUsers).toBe(2);
      expect(usersResponse.body.users.map((entry) => String(entry._id))).not.toContain(
        String(otherCompanyUser._id),
      );
      expect(employeesResponse.statusCode).toBe(200);
      expect(employeesResponse.body.pagination.total).toBe(2);
      expect(employeesResponse.body.employees.map((entry) => String(entry._id))).toEqual(
        expect.arrayContaining(
          employees.slice(0, 2).map((entry) => String(entry._id)),
        ),
      );

      const crossCompanyUsersResponse = createResponse();
      await getAllUsers({
        user,
        query: { companyId: String(otherCompanyId) },
      }, crossCompanyUsersResponse);
      const crossCompanyEmployeesResponse = createResponse();
      await getEmployeeList({
        user,
        query: { companyId: String(otherCompanyId), page: "1", limit: "10" },
      }, crossCompanyEmployeesResponse);

      expect(crossCompanyUsersResponse.statusCode).toBe(403);
      expect(crossCompanyEmployeesResponse.statusCode).toBe(403);
    }
  });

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
        synchronizationKey: activeUser._id,
      },
      {
        companyId,
        name: "Terminated Employee",
        email: "terminated-directory-employee@example.com",
        employeeStatus: "Terminated",
        status: "TERMINATED",
        synchronizationKey: new mongoose.Types.ObjectId(),
      },
      {
        companyId,
        name: "Disabled Employee",
        email: "disabled-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
        synchronizationKey: new mongoose.Types.ObjectId(),
      },
      {
        companyId,
        name: "Inactive Linked User Employee",
        email: "inactive-linked-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
        userId: inactiveUser._id,
        synchronizationKey: inactiveUser._id,
      },
      {
        companyId,
        name: "Explicitly Inactive Employee",
        email: "explicitly-inactive-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
        synchronizationKey: new mongoose.Types.ObjectId(),
      },
      {
        companyId,
        name: "Archived Status Employee",
        email: "archived-status-directory-employee@example.com",
        employeeStatus: "Active",
        status: "ACTIVE",
        synchronizationKey: new mongoose.Types.ObjectId(),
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

  it("reports team-lead eligibility from the canonical employee profile", async () => {
    const companyId = new mongoose.Types.ObjectId();
    const user = await User.create({
      name: "Directory Team Lead",
      email: "directory-team-lead@example.com",
      phoneNumber: "9876543299",
      password: "StrongPass123",
      role: "employee",
      companyId,
      isActive: true,
    });
    await Employee.create({
      companyId,
      name: user.name,
      email: user.email,
      userID: user._id,
      synchronizationKey: user._id,
      employeeStatus: "Active",
      status: "ACTIVE",
      isTeamLead: true,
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
      user: { _id: new mongoose.Types.ObjectId(), role: "hr", companyId },
      query: {},
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.employees).toHaveLength(1);
    expect(res.body.employees[0].role).toBe("team lead");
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
        synchronizationKey: employeeUser._id,
      }),
      Employee.create({
        firstName: "Other",
        lastName: "Owner",
        email: otherUser.email,
        userID: otherUser._id,
        synchronizationKey: otherUser._id,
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
