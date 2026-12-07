const mongoose = require("mongoose");
const express = require("express");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../models/User");
const Shift = require("../models/Shift");
const ShiftAssignment = require("../models/ShiftAssignment");
const WFHPolicy = require("../models/WFHPolicy");
const WFHRequest = require("../models/WFHRequest");
const ShiftWfhException = require("../models/ShiftWfhException");
const Notification = require("../models/notification");
const shiftWfhRoutes = require("../routes/shiftWfhRoutes");
const { generateAccessToken } = require("../utils/jwt");
const { resolveAttendanceContext } = require("../services/shiftWfhIntegrationService");
const { runShiftWfhJobs } = require("../services/shiftWfhScheduler.service");

let mongoServer;
let app;
let admin;
let employee;
let adminToken;
let employeeToken;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  await mongoose.connect(mongoServer.getUri());
  app = express();
  app.use(express.json());
  app.use("/api", shiftWfhRoutes);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Shift.deleteMany({}),
    ShiftAssignment.deleteMany({}),
    WFHPolicy.deleteMany({}),
    WFHRequest.deleteMany({}),
    ShiftWfhException.deleteMany({}),
    Notification.deleteMany({}),
  ]);
  admin = await User.create({
    name: "Admin",
    email: "admin@example.com",
    phoneNumber: "9000000001",
    password: "Password123",
    role: "admin",
    isApproved: true,
  });
  employee = await User.create({
    name: "Employee",
    email: "employee@example.com",
    phoneNumber: "9000000002",
    password: "Password123",
    role: "employee",
    isApproved: true,
  });
  adminToken = generateAccessToken({ userId: admin._id.toString(), role: "admin" });
  employeeToken = generateAccessToken({ userId: employee._id.toString(), role: "employee" });
});

test("admin creates an overnight shift and duplicate code is rejected", async () => {
  const payload = {
    name: "Night Shift",
    code: "night-1",
    shiftType: "night",
    startTime: "22:00",
    endTime: "06:00",
    crossesMidnight: true,
    breakDuration: 60,
    workingHours: 8,
    minimumWorkingHours: 4,
  };
  const created = await request(app).post("/api/shifts").set("Authorization", `Bearer ${adminToken}`).send(payload);
  expect(created.status).toBe(201);
  expect(created.body.data.crossesMidnight).toBe(true);
  const duplicate = await request(app).post("/api/shifts").set("Authorization", `Bearer ${adminToken}`).send(payload);
  expect(duplicate.status).toBe(409);
});

test("invalid shift time is rejected", async () => {
  const result = await request(app).post("/api/shifts").set("Authorization", `Bearer ${adminToken}`).send({
    name: "Invalid",
    code: "INVALID",
    startTime: "25:00",
    endTime: "06:00",
    workingHours: 8,
  });
  expect(result.status).toBe(400);
});

test("employee creates WFH under an active policy and duplicate overlap is rejected", async () => {
  await request(app).post("/api/wfh/policies").set("Authorization", `Bearer ${adminToken}`).send({
    policyName: "Default WFH",
    allowedDurations: ["full-day", "first-half", "second-half"],
    maximumWFHDays: 10,
    attachmentRequired: false,
    effectiveFrom: new Date().toISOString(),
  });
  const payload = {
    startDate: "2026-12-10",
    endDate: "2026-12-10",
    duration: "full-day",
    reason: "Client coordination",
  };
  const created = await request(app).post("/api/wfh/requests").set("Authorization", `Bearer ${employeeToken}`).send(payload);
  expect(created.status).toBe(201);
  const duplicate = await request(app).post("/api/wfh/requests").set("Authorization", `Bearer ${employeeToken}`).send(payload);
  expect(duplicate.status).toBe(409);
});

test("employee cannot approve a WFH request", async () => {
  const policy = await WFHPolicy.create({
    policyName: "One step",
    allowedDurations: ["full-day"],
    approvalHierarchy: [{ stage: 1, role: "admin" }],
  });
  const wfh = await WFHRequest.create({
    employeeId: employee._id,
    startDate: new Date("2026-12-11"),
    endDate: new Date("2026-12-11"),
    duration: "full-day",
    reason: "Remote work",
    status: "pending",
    policyId: policy._id,
  });
  const result = await request(app).patch(`/api/wfh/requests/${wfh._id}/approve`).set("Authorization", `Bearer ${employeeToken}`).send({});
  expect(result.status).toBe(403);
});

test("overlapping shift assignments are rejected", async () => {
  const shift = await Shift.create({
    name: "General",
    code: "GENERAL",
    startTime: "09:00",
    endTime: "18:00",
    workingHours: 9,
  });
  const first = await request(app).post("/api/shift-assignments").set("Authorization", `Bearer ${adminToken}`).send({
    employeeId: employee._id,
    shiftId: shift._id,
    effectiveFrom: "2026-12-10T00:00:00.000Z",
    effectiveTo: "2026-12-31T00:00:00.000Z",
  });
  expect(first.status).toBe(201);
  const overlap = await request(app).post("/api/shift-assignments").set("Authorization", `Bearer ${adminToken}`).send({
    employeeId: employee._id,
    shiftId: shift._id,
    effectiveFrom: "2026-12-20T00:00:00.000Z",
  });
  expect(overlap.status).toBe(409);
});

test("approved WFH links effective shift and work location to attendance context", async () => {
  const shift = await Shift.create({
    name: "Night",
    code: "NIGHT-LINK",
    startTime: "22:00",
    endTime: "06:00",
    crossesMidnight: true,
    workingHours: 8,
  });
  await ShiftAssignment.create({
    employeeId: employee._id,
    shiftId: shift._id,
    effectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
    effectiveTo: null,
    status: "active",
  });
  const wfh = await WFHRequest.create({
    employeeId: employee._id,
    startDate: new Date("2026-12-10T00:00:00.000Z"),
    endDate: new Date("2026-12-10T23:59:59.999Z"),
    duration: "full-day",
    reason: "Remote delivery",
    status: "approved",
    workLocation: "Home",
  });
  const context = await resolveAttendanceContext(employee._id, "2026-12-10");
  expect(String(context.shiftId)).toBe(String(shift._id));
  expect(String(context.wfhRequest._id)).toBe(String(wfh._id));
  expect(context.wfhRequest.workLocation).toBe("Home");
});

test("employee can cancel own pending WFH with a reason", async () => {
  const wfh = await WFHRequest.create({
    employeeId: employee._id,
    startDate: new Date("2026-12-12T00:00:00.000Z"),
    endDate: new Date("2026-12-12T23:59:59.999Z"),
    duration: "full-day",
    reason: "Remote work",
    status: "pending",
  });
  const result = await request(app).patch(`/api/wfh/requests/${wfh._id}/cancel`).set("Authorization", `Bearer ${employeeToken}`).send({
    reason: "Office schedule changed",
  });
  expect(result.status).toBe(200);
  expect(result.body.data.status).toBe("cancelled");
  expect(result.body.data.cancellationReason).toBe("Office schedule changed");
});

test("expired assignment job is idempotent", async () => {
  const shift = await Shift.create({
    name: "Temporary",
    code: "TEMP",
    startTime: "09:00",
    endTime: "18:00",
    workingHours: 9,
  });
  await ShiftAssignment.create({
    employeeId: employee._id,
    shiftId: shift._id,
    effectiveFrom: new Date("2026-11-01T00:00:00.000Z"),
    effectiveTo: new Date("2026-11-30T00:00:00.000Z"),
    status: "active",
  });
  await runShiftWfhJobs();
  await runShiftWfhJobs();
  expect(await ShiftAssignment.countDocuments({ employeeId: employee._id, status: "expired" })).toBe(1);
  expect(await Notification.countDocuments({ userId: employee._id, type: "SHIFT_ASSIGNMENT_EXPIRED" })).toBe(1);
});
