const mongoose = require("mongoose");

const outsideGeofencePermissionSchema = new mongoose.Schema(
  {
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
    attendanceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Attendance",
      required: true,
      index: true,
    },
    attendanceSessionId: {
      type: String,
      default: null,
    },
    permissionDate: {
      type: String,
      required: true,
    },
    startAt: {
      type: Date,
      required: true,
    },
    endAt: {
      type: Date,
      required: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: ["PENDING", "APPROVED", "REJECTED", "CANCELLED", "REVOKED", "EXPIRED"],
      default: "PENDING",
      index: true,
    },
    source: {
      type: String,
      enum: ["WEB", "MOBILE"],
      required: true,
    },
    requestedAt: {
      type: Date,
      default: Date.now,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    approverRemarks: {
      type: String,
      trim: true,
      default: "",
      maxlength: 1000,
    },
    remarks: {
      type: String,
      trim: true,
      default: "",
      maxlength: 1000,
    },
    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    cancellationReason: {
      type: String,
      trim: true,
      default: "",
      maxlength: 1000,
    },
    revokedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revocationReason: {
      type: String,
      trim: true,
      default: "",
      maxlength: 1000,
    },
  },
  { timestamps: true }
);

outsideGeofencePermissionSchema.index({
  employeeId: 1,
  companyId: 1,
  status: 1,
  startAt: 1,
  endAt: 1,
});

module.exports =
  mongoose.models.OutsideGeofencePermission ||
  mongoose.model("OutsideGeofencePermission", outsideGeofencePermissionSchema);
