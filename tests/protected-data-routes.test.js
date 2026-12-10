const express = require("express");
const request = require("supertest");

const attendanceRoutes = require("../routes/attendanceRoutes");
const holidayRoutes = require("../routes/holidayRoutes");
const taskRoutes = require("../routes/taskManagementRoutes");
const dailyReportRoutes = require("../routes/dailyReportRoutes");
const payrollRoutes = require("../routes/payrollRoutes");
const documentRoutes = require("../routes/documentRoutes");
const employeeRoutes = require("../routes/employee.routes");
const projectRoutes = require("../routes/projectRoutes");

const app = express();
app.use(express.json());
app.use("/api/attendance", attendanceRoutes);
app.use("/api/holiday", holidayRoutes);
app.use("/api/task", taskRoutes);
app.use("/api/dailyReport", dailyReportRoutes);
app.use("/api/payroll", payrollRoutes);
app.use("/api/document", documentRoutes);
app.use("/api/employee", employeeRoutes);
app.use("/api/projectManage", projectRoutes);

describe("sensitive routes require authentication", () => {
  test.each([
    ["GET", "/api/attendance/geofence-config"],
    ["GET", "/api/attendance/office-location"],
    ["GET", "/api/holiday/all"],
    ["GET", "/api/task/all"],
    ["GET", "/api/dailyReport"],
    ["POST", "/api/dailyReport"],
    ["GET", "/api/payroll/salary"],
    ["GET", "/api/payroll/payslips"],
    ["GET", "/api/document"],
    ["GET", "/api/employee/list"],
    ["GET", "/api/projectManage/project/employee"],
  ])("%s %s rejects a missing token before controller handling", async (method, path) => {
    const response = await request(app)[method.toLowerCase()](path).send({});

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
  });
});
