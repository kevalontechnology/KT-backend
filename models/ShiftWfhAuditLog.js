const mongoose = require("mongoose");

const auditSchema = new mongoose.Schema({
  action: { type: String, required: true, index: true },
  entityType: { type: String, required: true },
  entityId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  timestamp: { type: Date, default: Date.now, index: true },
  reason: { type: String, default: null },
  beforeData: { type: mongoose.Schema.Types.Mixed, default: null },
  afterData: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: false });

auditSchema.index({ entityType: 1, entityId: 1, timestamp: -1 });

module.exports = mongoose.model("ShiftWfhAuditLog", auditSchema);
