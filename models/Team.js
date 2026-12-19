const mongoose = require("mongoose");

const teamSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      default: "", 
    },

    // Team Lead
    teamLeadId: {
      type: String, 
      trim: true,
      default: "",
    },
    teamLead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    teamLeadUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    teamLeadEmployee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
      index: true,
    },

    // Employees
    employees: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
      },
    ],
    interns: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    developers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    designers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    testers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    teamMembers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    projectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Project",
      default: null,
      index: true,
    },
    projectManager: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

  },
  {
    timestamps: true,
    strictPopulate: false,
  }
);

teamSchema.index({ employees: 1 });

module.exports = mongoose.model("Team", teamSchema); 