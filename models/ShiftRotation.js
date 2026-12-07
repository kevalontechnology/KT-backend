const mongoose = require("mongoose");

const shiftRotationSchema = new mongoose.Schema({
  rotationName: { type: String, required: true, trim: true },
  rotationPattern: { type: String, enum: ["daily", "weekly", "morning-evening-night", "custom"], default: "weekly" },
  shiftSequence: [{ type: mongoose.Schema.Types.ObjectId, ref: "Shift", required: true }],
  cycleStartDate: { type: Date, required: true },
  cycleDuration: { type: Number, min: 1, default: 7 },
  frequency: { type: String, enum: ["daily", "weekly", "custom"], default: "weekly" },
  weeklyOffs: [{ type: String, trim: true }],
  employeeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  effectiveFrom: { type: Date, required: true },
  effectiveTo: { type: Date, default: null },
  status: { type: String, enum: ["active", "inactive"], default: "active" },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

shiftRotationSchema.index({ status: 1, effectiveFrom: 1, effectiveTo: 1 });

module.exports = mongoose.model("ShiftRotation", shiftRotationSchema);
