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
const projectManagementRoutes = require("../routes/projectManagementRoutes");
const projectMonitoringRoutes = require("../routes/projectMonitoringRoutes");
const teamRoutes = require("../routes/teamRoutes");

const app = express();
app.use(express.json());
app.use("/api/attendance", attendanceRoutes);
app.use("/api/holiday", holidayRoutes);
app.use("/api/task", taskRoutes);
app.use("/api/dailyReport", dailyReportRoutes);
app.use("/api/payroll", payrollRoutes);
app.use("/api/document", documentRoutes);
app.use("/api/employee", employeeRoutes);
app.use("/api/projectManage", projectManagementRoutes);
app.use("/api/project", projectRoutes);
app.use("/api/projectAnalytics", projectMonitoringRoutes);
app.use("/api/team", teamRoutes);

const employeeAccessApp = express();
employeeAccessApp.use((req, res, next) => {
  req.user = { _id: "employee-1", role: "employee" };
  next();
});
employeeAccessApp.use("/api/holiday", holidayRoutes);
employeeAccessApp.use("/api/team", teamRoutes);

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
    ["GET", "/api/projectManage/list"],
    ["GET", "/api/project/project/employee"],
    ["GET", "/api/projectAnalytics/dashboard"],
    ["GET", "/api/projectAnalytics/analytics"],
    ["POST", "/api/projectAnalytics/analytics"],
    ["GET", "/api/team/list"],
    ["POST", "/api/team/create"],
  ])("%s %s rejects a missing token before controller handling", async (method, path) => {
    const response = await request(app)[method.toLowerCase()](path).send({});

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
  });

  test("employee cannot mutate holidays or list the organization-wide team directory", async () => {
    const holidayResponse = await request(employeeAccessApp)
      .post("/api/holiday/create")
      .send({ holidayName: "Test", holidayDate: "2026-12-25" });
    const teamResponse = await request(employeeAccessApp).get("/api/team/list");

    expect(holidayResponse.status).toBe(403);
    expect(teamResponse.status).toBe(403);
  });
});
