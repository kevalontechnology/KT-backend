jest.mock("../services/email.service", () => ({
  sendEmail: jest.fn().mockResolvedValue(true),
  sendVerificationEmail: jest.fn().mockResolvedValue(true),
  sendTemporaryPasswordEmail: jest.fn().mockResolvedValue(true),
}));
jest.mock("nodemailer", () => ({
  createTransport: () => ({ sendMail: jest.fn().mockResolvedValue(true) }),
}));

const express = require("express");
const request = require("supertest");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const User = require("../models/User");
const Employee = require("../models/Employee");
const authRoutes = require("../routes/auth.routes");
const userRoutes = require("../routes/userRoutes");

const originalDisableRateLimit = process.env.DISABLE_RATE_LIMIT;
jest.setTimeout(60000);

describe("employee registration and admin approval integration", () => {
  let app;
  let mongoServer;
  let adminCompanyId;

  beforeAll(async () => {
    process.env.DISABLE_RATE_LIMIT = "true";
    mongoServer = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
    await mongoose.connect(mongoServer.getUri());
    await User.init();

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = {
        _id: new mongoose.Types.ObjectId(),
        role: "admin",
        companyId: adminCompanyId,
        name: "Registration Test Admin",
      };
      next();
    });
    app.use("/api/auth", authRoutes);
    app.use("/api/users", userRoutes);
    app.use((err, req, res, next) => {
      res.status(err.statusCode || 500).json({ success: false, message: err.message });
    });
  });

  beforeEach(async () => {
    adminCompanyId = new mongoose.Types.ObjectId();
    await Promise.all([User.deleteMany({}), Employee.deleteMany({})]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
    if (originalDisableRateLimit === undefined) {
      delete process.env.DISABLE_RATE_LIMIT;
    } else {
      process.env.DISABLE_RATE_LIMIT = originalDisableRateLimit;
    }
  });

  test.each([
    {
      path: "/api/auth/register",
      email: "auth-registration@example.com",
      payload: {
        name: "Auth Registration",
        email: "auth-registration@example.com",
        password: "Password123!",
        phoneNumber: "+919876543210",
        dob: "1995-06-15",
        bloodGroup: "O+",
        gender: "Female",
        address: "Ahmedabad",
        department: "Engineering",
        designation: "Developer",
        role: "Employee",
        isApproved: true,
        approved: true,
        isActive: true,
        status: "Active",
      },
    },
    {
      path: "/api/users/register",
      email: "users-registration@example.com",
      payload: {
        name: "Users Registration",
        email: "users-registration@example.com",
        phoneNumber: "+919876543211",
        dob: "1995-06-15",
        address: "Ahmedabad",
        department: "Engineering",
        bloodGroup: "O+",
      },
    },
  ])("$path persists a pending request, lists it, and activates it after approval", async ({ path, email, payload }) => {
    const registration = await request(app).post(path).send(payload);

    expect(registration.status).toBe(201);
    expect(registration.body.success).toBe(true);

    const savedUser = await User.findOne({ email });
    expect(savedUser).toBeTruthy();
    expect(savedUser.constructor.collection.collectionName).toBe("users");
    expect(savedUser.toObject()).toMatchObject({
      role: "employee",
      status: "pending",
      isApproved: false,
      approved: false,
      isActive: false,
    });

    const savedEmployee = await Employee.findOne({ userID: savedUser._id });
    expect(savedEmployee).toBeTruthy();
    expect(savedEmployee.constructor.collection.collectionName).toBe("employees");
    expect(savedEmployee.toObject()).toMatchObject({
      employeeStatus: "Pending",
      status: "PENDING",
      isApproved: false,
      approved: false,
      isActive: false,
    });

    const directory = await request(app)
      .get("/api/users/all?includeInactive=true")
      .expect(200);
    expect(directory.body.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _id: savedUser._id.toString(),
          email,
          status: "pending",
          isApproved: false,
          approved: false,
          isActive: false,
        }),
      ]),
    );

    const pendingRequests = await request(app)
      .get("/api/users/pending")
      .expect(200);
    expect(pendingRequests.body.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _id: savedUser._id.toString(),
          email,
          status: "pending",
          isApproved: false,
          approved: false,
          isActive: false,
        }),
      ]),
    );

    await request(app)
      .put("/api/users/approve")
      .send({ userId: savedUser._id.toString() })
      .expect(200);

    const approvedUser = await User.findById(savedUser._id);
    const approvedEmployee = await Employee.findOne({ userID: savedUser._id });
    expect(approvedUser.toObject()).toMatchObject({
      status: "Active",
      isApproved: true,
      approved: true,
      isActive: true,
    });
    expect(approvedEmployee.toObject()).toMatchObject({
      employeeStatus: "Active",
      status: "ACTIVE",
      isApproved: true,
      approved: true,
      isActive: true,
    });
  });

  test("reports hidden users as email conflicts because their unique email remains reserved", async () => {
    await User.create({
      name: "Hidden Contact",
      email: "hidden-contact@example.com",
      passwordHash: "test-password-hash",
      isHiddenFromOperations: true,
    });

    expect(await User.findOne({ email: "hidden-contact@example.com" })).toBeNull();

    const response = await request(app)
      .post("/api/auth/register")
      .send({
        name: "New Contact",
        email: "hidden-contact@example.com",
        password: "Password123!",
        phoneNumber: "+919876543219",
      })
      .expect(409);

    expect(response.body).toMatchObject({
      success: false,
      errorCode: "DUPLICATE_CONTACT",
      duplicateFields: ["email"],
      message: "Email address is already registered",
    });
  });

  test("uses the normalized phone unique index to resolve concurrent registrations", async () => {
    const buildPayload = (email) => ({
      name: "Concurrent Registration",
      email,
      password: "Password123!",
      phoneNumber: "+15551234567",
    });

    const registrations = await Promise.all([
      request(app)
        .post("/api/auth/register")
        .send(buildPayload("concurrent-one@example.com")),
      request(app)
        .post("/api/auth/register")
        .send(buildPayload("concurrent-two@example.com")),
    ]);

    expect(registrations.map(({ status }) => status).sort()).toEqual([201, 409]);
    const rejected = registrations.find(({ status }) => status === 409);
    expect(rejected.body).toMatchObject({
      success: false,
      errorCode: "DUPLICATE_CONTACT",
      duplicateFields: ["phoneNumber"],
      message: "Mobile number is already registered",
    });
    expect(await User.countDocuments({
      email: { $in: ["concurrent-one@example.com", "concurrent-two@example.com"] },
    })).toBe(1);
  });

  test("returns validation and database save failures as errors without creating a success response", async () => {
    const invalid = await request(app)
      .post("/api/auth/register")
      .send({ name: "Invalid Employee" })
      .expect(400);
    expect(invalid.body).toMatchObject({ success: false, message: "Validation failed" });
    expect(invalid.body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "email", message: "email is required" }),
        expect.objectContaining({ field: "password", message: "password is required" }),
      ]),
    );

    const invalidField = await request(app)
      .post("/api/auth/register")
      .send({
        name: "Invalid Field",
        email: "invalid-field@example.com",
        password: "Password123!",
        unexpectedField: true,
      })
      .expect(400);
    expect(invalidField.body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "unexpectedField",
          message: "Unrecognized field",
        }),
      ]),
    );

    const createUser = jest.spyOn(User, "create").mockRejectedValue(new Error("write unavailable"));
    const failedSave = await request(app)
      .post("/api/auth/register")
      .send({
        name: "Save Failure",
        email: "save-failure@example.com",
        password: "Password123!",
      })
      .expect(500);

    expect(failedSave.body).toMatchObject({
      success: false,
      message: "Registration could not be saved due to a database error.",
    });
    expect(failedSave.body.success).not.toBe(true);
    expect(createUser).toHaveBeenCalledTimes(1);
    expect(await User.countDocuments({ email: "save-failure@example.com" })).toBe(0);

    createUser.mockRestore();
    jest.spyOn(Employee, "create").mockRejectedValue(new Error("employee write unavailable"));
    const failedEmployeeSave = await request(app)
      .post("/api/auth/register")
      .send({
        name: "Employee Save Failure",
        email: "employee-save-failure@example.com",
        password: "Password123!",
      })
      .expect(500);

    expect(failedEmployeeSave.body).toMatchObject({
      success: false,
      message: "Registration could not be saved due to a database error.",
    });
    expect(await User.countDocuments({ email: "employee-save-failure@example.com" })).toBe(0);
    expect(await Employee.countDocuments({ email: "employee-save-failure@example.com" })).toBe(0);
  });

  test("rejects malformed public onboarding email without creating account records", async () => {
    const response = await request(app)
      .post("/api/users/register")
      .send({
        name: "Invalid Email Employee",
        email: "not-an-email",
        phoneNumber: "+919876543218",
        dob: "1995-06-15",
        address: "Ahmedabad",
        department: "Engineering",
        bloodGroup: "O+",
      })
      .expect(400);

    expect(response.body).toMatchObject({
      success: false,
      message: "Provide valid name, email, phone number, date of birth, address, department and blood group",
    });
    expect(await User.countDocuments({ email: "not-an-email" })).toBe(0);
    expect(await Employee.countDocuments({ email: "not-an-email" })).toBe(0);
  });
});
