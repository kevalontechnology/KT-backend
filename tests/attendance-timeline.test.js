const {
  buildAttendanceTimeline,
  getRecordedCheckInTime,
  getActualCheckInTime,
  getLiveWorkMinutes,
  resolveEffectiveAttendance,
} = require("../utils/attendanceTimeline");

describe("attendance timeline", () => {
  test("uses the approved check-in and creates work and break bar segments", () => {
    const timeline = buildAttendanceTimeline({
      date: "2026-10-16",
      checkInTime: null,
      approvedCheckInTime: new Date("2026-10-16T04:30:00.000Z"),
      checkOutTime: new Date("2026-10-16T12:30:00.000Z"),
      breaks: [
        {
          startTime: new Date("2026-10-16T07:00:00.000Z"),
          endTime: new Date("2026-10-16T07:30:00.000Z"),
        },
      ],
      status: "present",
    });

    expect(timeline.effectiveCheckInTime).toEqual(
      new Date("2026-10-16T04:30:00.000Z"),
    );
    expect(timeline.timelineSegments).toEqual([
      {
        type: "blue",
        label: "Working Time",
        fromMinutes: 600,
        toMinutes: 750,
      },
      {
        type: "yellow",
        label: "Break Time",
        fromMinutes: 750,
        toMinutes: 780,
      },
      {
        type: "blue",
        label: "Working Time",
        fromMinutes: 780,
        toMinutes: 1080,
      },
      {
        type: "grey",
        label: "Checked Out / Non-working",
        fromMinutes: 1080,
        toMinutes: 1140,
      },
    ]);
    expect(timeline.timelineEvents.map(({ type }) => type)).toEqual([
      "check-in",
      "break-start",
      "break-end",
      "check-out",
    ]);
  });

  test("returns adjustment and checkout log events when no check-in exists", () => {
    const timeline = buildAttendanceTimeline({
      date: "2026-10-16",
      checkInTime: null,
      approvedCheckInTime: null,
      checkOutTime: new Date("2026-10-16T12:30:00.000Z"),
      breaks: [],
      adjustmentReason: "Check-in was not recorded",
      updatedAt: new Date("2026-10-16T13:00:00.000Z"),
      status: "present",
    });

    expect(timeline.timelineSegments).toEqual([
      {
        type: "grey",
        label: "No check-in recorded",
        fromMinutes: 600,
        toMinutes: 1140,
      },
    ]);
    expect(timeline.timelineEvents).toEqual([
      expect.objectContaining({ type: "check-out" }),
      expect.objectContaining({
        type: "adjustment",
        label: "Attendance adjusted",
        description: "Check-in was not recorded",
      }),
    ]);
  });

  test("does not treat a legacy office-start default as a check-in", () => {
    const legacyOfficeStart = new Date("2026-10-16T04:30:00.000Z");
    const attendance = {
      date: "2026-10-16",
      officeStartTime: "10:00",
      checkInAt: null,
      checkInTime: legacyOfficeStart,
      approvedCheckInTime: null,
      approvalStatus: "approved",
      checkOutTime: null,
      breaks: [],
    };
    const timeline = buildAttendanceTimeline(attendance);

    expect(getRecordedCheckInTime(attendance)).toBeNull();
    expect(getActualCheckInTime(attendance)).toBeNull();
    expect(timeline.effectiveCheckInTime).toBeNull();
    expect(timeline.timelineEvents).toEqual([]);
    expect(getLiveWorkMinutes(attendance, new Date("2026-10-16T12:00:00.000Z"))).toBe(0);

    const actualTenAmPunch = {
      ...attendance,
      approvedCheckInTime: legacyOfficeStart,
    };
    expect(getActualCheckInTime(actualTenAmPunch)).toEqual(legacyOfficeStart);
  });

  test("preserves a real 10 AM punch and subtracts completed and active breaks", () => {
    const checkInAt = new Date("2026-10-16T04:30:00.000Z");
    const attendance = {
      checkInAt,
      checkInTime: checkInAt,
      approvalStatus: "approved",
      approvedCheckInTime: checkInAt,
      totalBreakTime: 0,
      breaks: [
        {
          startTime: new Date("2026-10-16T05:30:00.000Z"),
          endTime: new Date("2026-10-16T05:45:00.000Z"),
        },
        {
          startTime: new Date("2026-10-16T06:00:00.000Z"),
          endTime: null,
        },
      ],
    };

    expect(getActualCheckInTime(attendance)).toEqual(checkInAt);
    expect(getLiveWorkMinutes(attendance, new Date("2026-10-16T06:30:00.000Z"))).toBe(75);
  });

  test("stops active work duration at checkout", () => {
    const checkInAt = new Date("2026-10-16T04:30:00.000Z");
    expect(getLiveWorkMinutes({
      checkInAt,
      approvalStatus: "approved",
      checkOutTime: new Date("2026-10-16T05:30:00.000Z"),
      breaks: [{
        startTime: new Date("2026-10-16T05:00:00.000Z"),
        endTime: new Date("2026-10-16T05:15:00.000Z"),
      }],
    }, new Date("2026-10-16T08:30:00.000Z"))).toBe(45);
  });

  test("resolves approved administrative corrections ahead of stale punch values", () => {
    const rawPunch = new Date("2027-01-01T04:05:57.000Z");
    const correctedCheckIn = new Date("2027-01-01T12:05:57.000Z");
    const checkOut = new Date("2027-01-01T13:35:00.000Z");
    const attendance = {
      date: "2027-01-01",
      checkInAt: rawPunch,
      checkInTime: rawPunch,
      approvedCheckInTime: correctedCheckIn,
      checkOutTime: checkOut,
      approvalStatus: "approved",
      isApproved: true,
      isAdjusted: true,
      adjustmentRevision: 1,
      adjustmentReason: "Approved correction",
      totalBreakTime: 50,
      breaks: [
        {
          startTime: new Date("2027-01-01T08:40:00.000Z"),
          endTime: new Date("2027-01-01T09:02:00.000Z"),
          duration: 22,
        },
        {
          startTime: new Date("2027-01-01T11:00:00.000Z"),
          endTime: new Date("2027-01-01T11:28:00.000Z"),
          duration: 28,
        },
      ],
      status: "half-day",
      updatedAt: new Date("2027-01-02T00:00:00.000Z"),
    };

    expect(getRecordedCheckInTime(attendance)).toEqual(correctedCheckIn);
    expect(getActualCheckInTime(attendance)).toEqual(correctedCheckIn);
    expect(resolveEffectiveAttendance(attendance)).toEqual({
      isAdjusted: true,
      effectiveCheckInAt: correctedCheckIn,
      effectiveCheckOutAt: checkOut,
      effectiveStatus: "half-day",
      effectiveWorkMinutes: 89,
      effectiveBreakMinutes: 0,
      updatedAt: attendance.updatedAt,
    });
    expect(attendance.checkInAt).toEqual(rawPunch);
  });

  test("subtracts only breaks overlapping the effective check-in and checkout window", () => {
    const checkIn = new Date("2027-01-01T04:30:00.000Z");
    const checkOut = new Date("2027-01-01T06:30:00.000Z");
    const attendance = {
      checkInAt: checkIn,
      approvedCheckInTime: checkIn,
      checkOutTime: checkOut,
      approvalStatus: "approved",
      isApproved: true,
      totalBreakTime: 50,
      breaks: [
        {
          startTime: new Date("2027-01-01T03:30:00.000Z"),
          endTime: new Date("2027-01-01T03:50:00.000Z"),
          duration: 20,
        },
        {
          startTime: new Date("2027-01-01T05:00:00.000Z"),
          endTime: new Date("2027-01-01T05:15:00.000Z"),
          duration: 15,
        },
        {
          startTime: new Date("2027-01-01T05:45:00.000Z"),
          endTime: new Date("2027-01-01T06:00:00.000Z"),
          duration: 15,
        },
      ],
    };

    expect(resolveEffectiveAttendance(attendance)).toMatchObject({
      effectiveWorkMinutes: 90,
      effectiveBreakMinutes: 30,
    });
  });

  test("does not apply proposed correction values for rejected attendance", () => {
    const rawPunch = new Date("2027-01-01T04:05:57.000Z");
    const rejectedCorrection = new Date("2027-01-01T12:05:57.000Z");
    const attendance = {
      checkInAt: rawPunch,
      approvedCheckInTime: rejectedCorrection,
      approvalStatus: "rejected",
      isApproved: false,
      isAdjusted: true,
      adjustmentReason: "Rejected correction",
      checkOutTime: null,
      breaks: [],
    };

    expect(getActualCheckInTime(attendance)).toBeNull();
    expect(resolveEffectiveAttendance(attendance)).toMatchObject({
      isAdjusted: false,
      effectiveCheckInAt: null,
    });
  });
});
