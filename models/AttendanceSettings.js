const mongoose = require("mongoose");

const attendanceSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      default: "global",
      unique: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    officeStartTime: { type: String, required: true },
    presentUntilTime: { type: String, required: true },
    lateFromTime: { type: String, required: true },
    halfDayFromTime: { type: String, required: true },
    absentFromTime: { type: String, required: true },
    officeEndTime: { type: String, required: true },
    presentHours: { type: Number, required: true },
    halfDayHours: { type: Number, required: true },
    breakLimit: { type: Number, required: true },
    autoApproveMobileCheckIns: {
      type: Boolean,
      default: true,
    },
    autoApproveWebCheckIns: {
      type: Boolean,
      default: false,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

module.exports =
  mongoose.models.AttendanceSettings ||
  mongoose.model("AttendanceSettings", attendanceSettingsSchema);
