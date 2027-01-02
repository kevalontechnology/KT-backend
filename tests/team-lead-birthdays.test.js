jest.mock("../models/Employee", () => ({
  find: jest.fn(),
}));

jest.mock("../models/User", () => ({
  find: jest.fn(),
}));

jest.mock("../services/employeeDirectory.service", () => ({
  getActiveEmployeeFilter: jest.fn(() => ({ isActive: { $ne: false } })),
  excludeInactiveLinkedUsers: jest.fn(async (filter) => filter),
}));

jest.mock("../utils/employeeDirectoryScope", () => ({
  getTeamLeadEmployeeIds: jest.fn(),
  resolveEmployeeDirectoryScope: jest.fn(),
}));

jest.mock("../middleware/authMiddleware", () => ({
  protect: (_req, _res, next) => next(),
}));

jest.mock("../utils/assignmentNotifications", () => ({
  notifyNewAssignments: jest.fn(),
}));

const express = require("express");
const request = require("supertest");
const Employee = require("../models/Employee");
const User = require("../models/User");
const {
  getTeamLeadEmployeeIds,
  resolveEmployeeDirectoryScope,
} = require("../utils/employeeDirectoryScope");
const { getTeamBirthdays } = require("../controllers/teamLeadController");
const teamLeadRoutes = require("../routes/teamLeadRoutes");

const companyId = "64b000000000000000000001";
const teamLeadId = "64b000000000000000000002";
const memberEmployeeId = "64b000000000000000000003";
const memberUserId = "64b000000000000000000004";
const invalidDobEmployeeId = "64b000000000000000000005";

const setFindResults = (model, rows) => {
  const query = {
    select: jest.fn(),
    lean: jest.fn().mockResolvedValue(rows),
  };
  query.select.mockReturnValue(query);
  model.find.mockReturnValue(query);
};

const createResponse = () => ({
  statusCode: 200,
  body: null,
  status(statusCode) {
    this.statusCode = statusCode;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

describe("Team Lead birthdays API", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resolveEmployeeDirectoryScope.mockResolvedValue({
      filter: { companyId },
      unrestrictedCompanyIds: [],
      teamScopedCompanyIds: [companyId],
    });
    getTeamLeadEmployeeIds.mockResolvedValue([
      memberEmployeeId,
      invalidDobEmployeeId,
    ]);
    setFindResults(Employee, [
      {
        _id: memberEmployeeId,
        userID: memberUserId,
        name: "Team Member",
        dob: "1988-12-12",
        profileImage: "employee-image.png",
      },
      {
        _id: invalidDobEmployeeId,
        userID: "64b000000000000000000006",
        name: "Invalid Birthday",
        dob: "not-a-date",
      },
    ]);
    setFindResults(User, [
      {
        _id: memberUserId,
        name: "User Display Name",
        dob: "1990-01-15",
        profileImage: "user-image.png",
        bankAccountNumber: "must-not-be-selected",
      },
    ]);
  });

  test("returns scoped January birthdays with only the approved fields and pagination", async () => {
    const req = {
      user: { _id: teamLeadId, role: "team lead" },
      query: { month: "1", page: "1", limit: "10" },
    };
    const res = createResponse();

    await getTeamBirthdays(req, res);

    expect(res.statusCode).toBe(200);
    expect(resolveEmployeeDirectoryScope).toHaveBeenCalledWith(req.user, {
      companyId: undefined,
      branchId: undefined,
      allowedRoles: ["team lead", "admin"],
    });
    expect(getTeamLeadEmployeeIds).toHaveBeenCalledWith(req.user);
    const employeeFilter = Employee.find.mock.calls[0][0];
    expect(employeeFilter.$and).toEqual(
      expect.arrayContaining([
        { companyId },
        {
          companyId: { $in: [companyId] },
          _id: { $in: [memberEmployeeId, invalidDobEmployeeId] },
        },
      ]),
    );
    expect(res.body).toEqual({
      success: true,
      birthdays: [{
        employeeId: memberEmployeeId,
        userId: memberUserId,
        displayName: "Team Member",
        profileImage: "employee-image.png",
        birthdayDay: 15,
        birthdayMonth: 1,
      }],
      pagination: { page: 1, limit: 10, total: 1, pages: 1 },
    });
    expect(Object.keys(res.body.birthdays[0]).sort()).toEqual([
      "birthdayDay",
      "birthdayMonth",
      "displayName",
      "employeeId",
      "profileImage",
      "userId",
    ]);
    expect(Employee.find.mock.results[0].value.select).toHaveBeenCalledWith(
      "_id user userID userId name firstName middleName lastName dob profileImage profileImg",
    );
    expect(User.find.mock.results[0].value.select).toHaveBeenCalledWith(
      "_id name dob profileImage profileImg",
    );
  });

  test("falls back to a valid Employee DOB when the linked User DOB is invalid", async () => {
    setFindResults(Employee, [{
      _id: memberEmployeeId,
      userID: memberUserId,
      name: "Team Member",
      dob: "1990-01-15",
    }]);
    setFindResults(User, [{
      _id: memberUserId,
      dob: "not-a-date",
    }]);
    const res = createResponse();

    await getTeamBirthdays(
      {
        user: { _id: teamLeadId, role: "team lead" },
        query: { month: "1" },
      },
      res,
    );

    expect(res.body.birthdays).toEqual([
      expect.objectContaining({ birthdayDay: 15, birthdayMonth: 1 }),
    ]);
  });

  test("rejects invalid month and preserves route role access", async () => {
    const invalidMonthResponse = createResponse();
    await getTeamBirthdays(
      {
        user: { _id: teamLeadId, role: "team lead" },
        query: { month: "13" },
      },
      invalidMonthResponse,
    );
    expect(invalidMonthResponse.statusCode).toBe(400);

    const app = express();
    app.use((req, _res, next) => {
      req.user = {
        _id: teamLeadId,
        role: req.header("x-role") || "employee",
        companyId,
      };
      next();
    });
    app.use("/api/teamLead", teamLeadRoutes);

    const forbidden = await request(app)
      .get("/api/teamLead/birthdays?month=1")
      .set("x-role", "employee");
    expect(forbidden.status).toBe(403);

    const authorized = await request(app)
      .get("/api/teamLead/birthdays?month=1")
      .set("x-role", "team lead");
    expect(authorized.status).toBe(200);
  });
});
