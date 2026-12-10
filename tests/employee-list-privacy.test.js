const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Employee = require("../models/Employee");
const Document = require("../models/Document");
const User = require("../models/User");
const { getEmployeeList } = require("../controllers/employeeController");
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
  it("omits salary and sensitive personal fields and returns pagination metadata", async () => {
    await Employee.create({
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

    await getEmployeeList({ query: { page: "1", limit: "10" } }, res);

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
