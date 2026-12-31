const mongoose = require("mongoose");
const dns = require("dns");

dns.setDefaultResultOrder("ipv4first");

require("dotenv").config();

const Attendance = require("../models/Attendance");

const getReport = (records) => {
  const byCompany = new Map();
  for (const record of records) {
    const companyId = record.companyId ? String(record.companyId) : "NO_COMPANY_FIELD";
    const month = String(record.date || "").slice(0, 7) || "UNKNOWN";
    const key = `${companyId}|${month}`;
    byCompany.set(key, (byCompany.get(key) || 0) + 1);
  }
  return [...byCompany.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => {
      const [companyId, month] = key.split("|");
      return { companyId, month, count };
    });
};

const isTrustworthyApproval = (record) => {
  if (record.approvalStatus !== "approved") return false;
  if (record.isApproved === true && record.approvedCheckInTime) return false;
  if (record.rejectionReason || record.rejectedAt || record.revokedAt || record.cancelledAt) return false;

  const approvedAt = record.approvedAt ? new Date(record.approvedAt) : null;
  const approvedCheckIn = record.approvedCheckInTime
    ? new Date(record.approvedCheckInTime)
    : record.checkInTime
      ? new Date(record.checkInTime)
      : null;

  return Boolean(
    approvedCheckIn &&
    !Number.isNaN(approvedCheckIn.getTime()) &&
    (!approvedAt || !Number.isNaN(approvedAt.getTime()))
  );
};

const reconcileAttendanceApprovals = async ({ apply = false } = {}) => {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error("MONGODB_URI not found in .env");

  await mongoose.connect(mongoUri, { family: 4 });

  const candidates = await Attendance.find({
    approvalStatus: "approved",
    isApproved: { $ne: true },
  }).lean();

  const trustworthy = candidates.filter(isTrustworthyApproval);
  const before = {
    inconsistent: candidates.length,
    repairable: trustworthy.length,
  };

  let updated = 0;
  if (apply) {
    for (const record of trustworthy) {
      const result = await Attendance.updateOne(
        {
          _id: record._id,
          approvalStatus: "approved",
          isApproved: { $ne: true },
          $or: [
            { rejectionReason: { $in: [null, ""] } },
            { rejectionReason: { $exists: false } },
          ],
          rejectedAt: { $exists: false },
          revokedAt: { $exists: false },
          cancelledAt: { $exists: false },
        },
        {
          $set: {
            isApproved: true,
            approvedCheckInTime: record.approvedCheckInTime || record.checkInTime,
          },
        }
      );
      if (result.modifiedCount === 1) updated++;
    }
  }

  const after = await Attendance.countDocuments({
    approvalStatus: "approved",
    isApproved: { $ne: true },
  });

  console.log(JSON.stringify({
    mode: apply ? "APPLY" : "DRY_RUN",
    before,
    after: { inconsistent: after },
    updated,
    grouped: getReport(trustworthy),
  }, null, 2));

  await mongoose.disconnect();
  return { before, after, updated, grouped: getReport(trustworthy) };
};

if (require.main === module) {
  reconcileAttendanceApprovals({ apply: process.argv.includes("--apply") })
    .catch(async (error) => {
      console.error(error.message);
      await mongoose.disconnect().catch(() => {});
      process.exitCode = 1;
    });
}

module.exports = {
  reconcileAttendanceApprovals,
  isTrustworthyApproval,
  getReport,
};
