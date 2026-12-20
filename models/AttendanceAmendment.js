const mongoose = require("mongoose");

const amendmentValuesSchema = new mongoose.Schema(
  {
    checkInTime: { type: Date, default: undefined },
    checkOutTime: { type: Date, default: undefined },
    totalBreakTime: { type: Number, default: undefined },
  },
  { _id: false }
);

const attendanceAmendmentSchema = new mongoose.Schema(
  {
    attendanceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Attendance",
      required: true,
      index: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    requesterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    assignedReviewerIds: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    }],
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    originalValues: {
      type: amendmentValuesSchema,
      required: true,
    },
    proposedValues: {
      type: amendmentValuesSchema,
      required: true,
    },
    originalAttendanceUpdatedAt: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: ["PENDING", "APPROVING", "APPROVED", "REJECTED", "CANCELLED", "CONFLICT"],
      default: "PENDING",
      index: true,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    reviewRemarks: {
      type: String,
      trim: true,
      default: "",
      maxlength: 1000,
    },
    executedAt: {
      type: Date,
      default: null,
    },
    conflictReason: {
      type: String,
      trim: true,
      default: "",
      maxlength: 500,
    },
  },
  { timestamps: true }
);

attendanceAmendmentSchema.index(
  { attendanceId: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "PENDING" },
  }
);
attendanceAmendmentSchema.index({ companyId: 1, status: 1, createdAt: 1 });
attendanceAmendmentSchema.index({ employeeId: 1, createdAt: -1 });

module.exports =
  mongoose.models.AttendanceAmendment ||
  mongoose.model("AttendanceAmendment", attendanceAmendmentSchema);
