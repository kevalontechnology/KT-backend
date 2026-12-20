const { connectDB, disconnectDB } = require("../config/db");
const AttendanceAmendment = require("../models/AttendanceAmendment");

const run = async () => {
  await connectDB();
  try {
    const duplicates = await AttendanceAmendment.aggregate([
      { $match: { status: "PENDING" } },
      {
        $group: {
          _id: "$attendanceId",
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 10 },
    ]);

    if (duplicates.length) {
      const attendanceIds = duplicates.map(({ _id }) => String(_id));
      throw new Error(
        `Duplicate pending attendance amendments prevent index creation: ${attendanceIds.join(", ")}`
      );
    }

    await AttendanceAmendment.createIndexes();
    console.log("Attendance amendment indexes created or already present.");
  } finally {
    await disconnectDB();
  }
};

run().catch((error) => {
  console.error(`Attendance amendment index migration failed: ${error.message}`);
  process.exitCode = 1;
});
