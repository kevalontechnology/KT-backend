jest.mock("../middleware/authenticate", () => (req, res, next) => {
  req.user = { _id: "test-user", role: req.get("x-test-role") };
  next();
});

jest.mock("../middleware/authMiddleware", () => ({
  protect: (req, res, next) => {
    req.user = { _id: "test-user", role: req.get("x-test-role") };
    next();
  },
}));

jest.mock("../controllers/userControllers", () => {
  const handler = (_req, res) => res.status(200).json({ success: true });
  return new Proxy({}, { get: () => handler });
});

jest.mock("../controllers/employeeController", () => {
  const handler = (_req, res) => res.status(200).json({ success: true });
  return {
    assignTeamLead: handler,
    removeTeamLead: handler,
    addEmployee: handler,
    getEmployeeList: handler,
    getAllEmployeeHistory: handler,
    getAllEmployeeDocuments: handler,
    getEmployeeDocuments: handler,
    getEmployeeProfile: handler,
    updateEmployeeLifecycle: handler,
    updateEmployee: handler,
    editEmployee: handler,
    deactivateEmployee: handler,
    reactivateEmployee: handler,
    deleteEmployee: handler,
    softDeleteEmployeeRequest: handler,
    removeEmployee: handler,
    hardDeleteEmployee: handler,
    hideEmployeeRequestByUserId: handler,
  };
});

jest.mock("../controllers/employee.controller", () => {
  const handler = (_req, res) => res.status(200).json({ success: true });
  return {
    deletionImpact: handler,
    permanentDelete: handler,
    resolveForDeletion: handler,
    create: handler,
    list: handler,
    get: handler,
    update: handler,
  };
});

const express = require("express");
const request = require("supertest");
const employeeRoutes = require("../routes/employee.routes");
const userRoutes = require("../routes/userRoutes");

const app = express();
app.use("/api/employee", employeeRoutes);
app.use("/api/users", userRoutes);

describe("employee directory role access", () => {
  test.each(["admin", "hr", "team lead"])("allows %s", async (role) => {
    const response = await request(app)
      .get("/api/employee/list?includeInactive=true")
      .set("x-test-role", role);

    expect(response.status).toBe(200);
  });

  test("rejects employee role", async () => {
    const response = await request(app)
      .get("/api/employee/list?includeInactive=true")
      .set("x-test-role", "employee");

    expect(response.status).toBe(403);
  });

  test.each(["admin", "hr"])("allows %s to list users", async (role) => {
    const response = await request(app)
      .get("/api/users/all")
      .set("x-test-role", role);

    expect(response.status).toBe(200);
  });

  test("rejects employee role from the user directory", async () => {
    const response = await request(app)
      .get("/api/users/all")
      .set("x-test-role", "employee");

    expect(response.status).toBe(403);
  });
});
