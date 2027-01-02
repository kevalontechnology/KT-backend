const express = require("express");
const request = require("supertest");
const mongoose = require("mongoose");
const { authorizeRoles } = require("../middleware/roleMiddleware");

describe("authoritative employee role normalization", () => {
  test("HR Admin designation remains HR for an HR account", async () => {
    const app = express();
    app.get("/hr", (req, res, next) => {
      req.user = { _id: new mongoose.Types.ObjectId(), role: "hr", designation: "HR Admin" };
      next();
    }, authorizeRoles("hr"), (req, res) => res.status(200).json({ success: true }));

    const res = await request(app).get("/hr");
    expect(res.status).toBe(200);
  });

  test("designation HR Admin does not grant admin authorization", async () => {
    const app = express();
    app.get("/admin", (req, res, next) => {
      req.user = { _id: new mongoose.Types.ObjectId(), role: "employee", designation: "HR Admin" };
      next();
    }, authorizeRoles("admin"), (req, res) => res.status(200).json({ success: true }));

    const res = await request(app).get("/admin");
    expect(res.status).toBe(403);
  });
});
