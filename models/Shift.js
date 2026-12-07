const mongoose = require("mongoose");

const shiftSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  code: { type: String, required: true, trim: true, uppercase: true },
  description: { type: String, default: "", trim: true },
  shiftType: { type: String, enum: ["fixed", "morning", "evening", "night", "rotating"], default: "fixed" },
  startTime: { type: String, required: true, match: /^\d{2}:\d{2}$/ },
  endTime: { type: String, required: true, match: /^\d{2}:\d{2}$/ },
  crossesMidnight: { type: Boolean, default: false },
  breakDuration: { type: Number, min: 0, default: 0 },
  workingHours: { type: Number, min: 0, required: true },
  minimumWorkingHours: { type: Number, min: 0, default: 0 },
  gracePeriod: { type: Number, min: 0, default: 0 },
  weeklyOffs: [{ type: String, trim: true }],
  timezone: { type: String, default: "Asia/Kolkata", trim: true },
  effectiveFrom: { type: Date, required: true, default: Date.now },
  status: { type: String, enum: ["active", "inactive"], default: "active" },
  version: { type: Number, default: 1, min: 1 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true });

shiftSchema.index({ code: 1, status: 1, effectiveFrom: -1 });
shiftSchema.index({ status: 1, effectiveFrom: -1 });

module.exports = mongoose.model("Shift", shiftSchema);
