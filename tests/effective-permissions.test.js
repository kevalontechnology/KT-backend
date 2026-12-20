const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Company = require("../models/Company");
const Role = require("../models/Role");
const User = require("../models/User");
const authRoutes = require("../routes/auth.routes");
const { generateAccessToken } = require("../utils/jwt");

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    Company.deleteMany({}),
    Role.deleteMany({}),
    User.deleteMany({}),
  ]);
});

describe("GET /api/auth/effective-permissions", () => {
  test("returns configured permissions and keeps unconfirmed grants disabled", async () => {
    const company = await Company.create({ name: "Permissions Test" });
    const user = await User.create({
      name: "Permissions Admin",
      email: "effective-permissions-admin@example.com",
      phoneNumber: "9000000301",
      password: "Password123",
      role: "admin",
      companyId: company._id,
      isApproved: true,
      isActive: true,
    });
    await Role.create({
      companyId: company._id,
      name: "Admin",
      permissions: [{ module: "Accounting", level: "view" }],
    });
    const app = express();
    app.use("/api/auth", authRoutes);
    const token = generateAccessToken({ userId: user._id.toString(), role: "admin" });

    const response = await request(app)
      .get("/api/auth/effective-permissions")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      companyId: company._id.toString(),
      role: "admin",
      roleConfigured: true,
      permissions: [{ module: "Accounting", level: "view" }],
      sensitiveGrants: { enabled: false, mappingStatus: "UNCONFIRMED" },
    });
  });

  test("does not resolve permissions for a company the caller cannot access", async () => {
    const company = await Company.create({ name: "Primary Company" });
    const otherCompany = await Company.create({ name: "Other Company" });
    const user = await User.create({
      name: "Scoped User",
      email: "effective-permissions-scoped@example.com",
      phoneNumber: "9000000302",
      password: "Password123",
      role: "employee",
      companyId: company._id,
      isApproved: true,
      isActive: true,
    });
    const app = express();
    app.use("/api/auth", authRoutes);
    const token = generateAccessToken({ userId: user._id.toString(), role: "employee" });

    const response = await request(app)
      .get(`/api/auth/effective-permissions?companyId=${otherCompany._id}`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.errorCode).toBe("FORBIDDEN");
  });
});
