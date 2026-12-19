const mongoose = require("mongoose");
 
const projectSchema = new mongoose.Schema(
  {
    projectName: {
      type: String,
      required: true,
      trim: true,
    },

    projectDescription: {
      type: String,
      default: "",  
    },
 
    clientName: {
      type: String,
      required: true,
      trim: true, 
    },

    clientEmail: {
      type: String,
      trim: true,
      lowercase: true,
    },

    projectBudget: {
      type: Number,
      default: 0,
    },

    startDate: {
      type: Date,
      default: null,
    },

    endDate: {
      type: Date,
      default: null,
    },

    priority: {
      type: String,
      enum: ["low", "medium", "high", "urgent"],
      default: "medium",
    },

    progress: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    status: {
      type: String,
      enum: [
        "pending",
        "in_progress",
        "testing",
        "review",
        "completed",
        "cancelled",
        "Draft",
        "Pending Approval",
        "Planning",
        "Active",
        "In Progress",
        "On Hold",
        "Under Review",
        "Completed",
        "Delivered",
        "Cancelled",
        "Delayed",
      ],
      default: "pending",
    },

    projectManager: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    teamLead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    teamMembers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    isDeleted: {
      type: Boolean,
      default: false,
    },

    // ==========================
    // TEAM LEAD
    // ==========================

    teamLeadUser: { 
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    teamLeadEmployee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
    },

    // ==========================
    // EMPLOYEES 
    // ==========================

    employees: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
      },
    ],

    // ==========================
    // INTERNS
    // ==========================

    interns: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],

    // ==========================
    // FILES
    // ==========================

    files: [
      {
        fileName: {
          type: String,
          default: "",
        },
        fileUrl: {
          type: String,
          default: "",
        },
      },
    ],
  },
  {
    timestamps: true,
  }
);

projectSchema.index({ employees: 1, createdAt: -1 });
projectSchema.index({ teamLeadUser: 1, createdAt: -1 });
projectSchema.index({ teamLeadEmployee: 1, createdAt: -1 });
projectSchema.index({ interns: 1, createdAt: -1 });
projectSchema.index({ isDeleted: 1, status: 1 });

module.exports = mongoose.model("Project", projectSchema);