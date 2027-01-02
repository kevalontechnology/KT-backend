const mongoose = require("mongoose");

const breakSchema = new mongoose.Schema(
  {
    startTime: {
      type: Date,
      required: true,
    },
 
    endTime: {
      type: Date, 
      default: null,
    },
 
    duration: {
      type: Number,
      default: 0, // Minutes
    },

    isOverdue: {
      type: Boolean,
      default: false,
    },

    overdueMinutes: {
      type: Number,
      default: 0,
    },

    startLocation: {
      latitude: Number,
      longitude: Number,
      distanceFromOffice: Number,
    },

    endLocation: {
      latitude: Number,
      longitude: Number,
      distanceFromOffice: Number,
    },
  },
  { _id: false }
);

const geofenceReadingSchema = new mongoose.Schema(
  {
    capturedAt: { type: Date, required: true },
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    accuracy: { type: Number, required: true },
    distance: { type: Number, required: true },
  },
  { _id: false }
);

const geofenceSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: [
        "INSIDE",
        "OUTSIDE_PENDING",
        "VERIFYING",
        "LOCATION_UNAVAILABLE",
        "CHECKED_OUT",
      ],
      default: "INSIDE",
    },
    outsideSince: Date,
    checkoutDeadline: Date,
    consecutiveOutsideCount: {
      type: Number,
      default: 0,
    },
    lastLatitude: Number,
    lastLongitude: Number,
    lastDistance: Number,
    lastAccuracy: Number,
    lastLocationAt: Date,
    lastLocationReceivedAt: Date,
    lastInsideAt: Date,
    lastOutsideAt: Date,
    verificationId: String,
    offlineEventId: String,
    offlineEvidenceHash: String,
    offlineReadings: {
      type: [geofenceReadingSchema],
      default: undefined,
    },
    autoCheckoutStatus: {
      type: String,
      enum: ["IDLE", "PENDING", "VERIFYING", "COMPLETED", "CANCELLED", "SUPPRESSED"],
      default: "IDLE",
    },
    autoCheckoutReason: {
      type: String,
      default: null,
    },
  },
  { _id: false }
);
 
const attendanceSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    userType: {
      type: String,
      enum: [
        "employee",
        "intern",
        "team lead",
        "hr",
        "admin",
        "accountant",
        "ca",
      ],
      required: true,
    }, 

    date: {
      type: String,
      required: true,
    },

    checkInAt: {
      type: Date,
      default: null,
    },
    checkInTime: Date,
    checkInTimeFullDisplay: {
      type: String,
      default: null,
    },

    checkInLocation: {
      latitude: Number,
      longitude: Number,
      distanceFromOffice: Number,
    },

    checkOutTime: Date,
    checkOutTimeFullDisplay: {
      type: String,
      default: null,
    },

    checkOutLocation: {
      latitude: Number,
      longitude: Number,
      accuracy: Number,
      distanceFromOffice: Number,
    },

    checkoutLocation: {
      latitude: Number,
      longitude: Number,
      accuracy: Number,
      distanceFromOffice: Number,
    },

    checkoutType: {
      type: String,
      enum: ["MANUAL", "OUTSIDE_GEOFENCE", "AUTO_EOD"],
      default: null,
    },

    isAutoCheckout: {
      type: Boolean,
      default: false,
    },

    checkoutRemarks: {
      type: String,
      default: "",
      trim: true,
    },

    breaks: [breakSchema],

    totalBreakTime: {
      type: Number,
      default: 0, // Minutes
    },

    isBreakOverdue: {
      type: Boolean,
      default: false,
    },

    overdueBreakMinutes: {
      type: Number,
      default: 0,
    },

    totalWorkTime: {
      type: Number,
      default: 0, // Hours
    },
    totalWorkTimeDisplay: {
      type: String,
      default: "0h 0m",
    },

    isLate: {
      type: Boolean,
      default: false,
    },

    status: {
      type: String,
      enum: [
        "present",
        "late",
        "half_day",
        "half-day",
        "absent",
        "leave",
      ],
      default: "present",
    },

    rejectionReason: {
  type: String,
  default: null,
  trim: true,
},

    adjustmentReason: {
      type: String,
      default: null,
      trim: true,
    },
    isAdjusted: {
      type: Boolean,
      default: false,
    },
    adjustmentRevision: {
      type: Number,
      default: 0,
      min: 0,
    },
    adjustedAt: {
      type: Date,
      default: null,
    },
    adjustedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
      lowercase: true,
      trim: true,
    },

    isApproved: {
      type: Boolean,
      default: false,
    },

    autoApproved: {
      type: Boolean,
      default: false,
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    approvedAt: Date,

    approvedCheckInTime: Date,

    autoApprovalDiagnostics: {
      requestId: { type: String, default: null },
      punchTimeUtc: { type: Date, default: null },
      evaluatedIstTime: { type: String, default: null },
      effectiveCutoff: { type: String, default: null },
      effectiveTimezone: { type: String, default: null },
      mobileVerified: { type: Boolean, default: false },
      effectiveSetting: { type: Boolean, default: false },
      approvalStatus: { type: String, default: null },
      reasonCode: { type: String, default: null },
    },

    // Optional Shift/WFH integration fields (backward compatible)
    workDate: { type: String, default: null, index: true },
    shiftId: { type: mongoose.Schema.Types.ObjectId, ref: "Shift", default: null },
    wfhRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "WFHRequest", default: null },
    workLocation: { type: mongoose.Schema.Types.Mixed, default: null },

    sessionId: {
      type: String,
      default: null,
    },

    halfDayType: {
      type: String,
      enum: ["first-half", "second-half", null],
      default: null,
    },

      officeStartTime: String,

      presentUntilTime: String,

      lateFromTime: String,

      autoApproveMobileCheckIns: { type: Boolean, default: null },

      autoApproveWebCheckIns: { type: Boolean, default: null },

      halfDayFromTime: String,

      halfDayCutoffTime: String,

      absentFromTime: String,

      lateCutoffTime: String,

      absentCutoffTime: String,

      officeEndTime: String,

      presentHours: Number,

      halfDayHours: Number,

      breakLimit: Number,

    isActiveSession: {
      type: Boolean,
      default: false,
    },

    autoCheckedOut: {
      type: Boolean,
      default: false,
    },

    autoCheckedOutBy: {
      type: String,
      default: null,
    },

    outsideGeofenceAt: {
      type: Date,
      default: null,
    },

    outsideGeofenceCountdown: {
      type: Number,
      default: 0,
    },
    outsideGeofenceReadingCount: {
      type: Number,
      default: 0,
    },
    geofence: {
      type: geofenceSchema,
      default: () => ({}),
    },
    geofencePermissionLockToken: {
      type: String,
      default: null,
      select: false,
    },
    geofencePermissionLockUntil: {
      type: Date,
      default: null,
      select: false,
    },
  },
  {
    timestamps: true,
  }
);

// One attendance per user per day
attendanceSchema.index(
  { userId: 1, date: 1 },
  { unique: true }
);

attendanceSchema.index(
  {
    checkOutTime: 1,
    approvalStatus: 1,
    "geofence.status": 1,
    "geofence.checkoutDeadline": 1,
  },
  { name: "pending_geofence_checkout" }
);

attendanceSchema.pre("save", function normalizeApprovalState(next) {
  if (this.approvalStatus === "approved") {
    this.isApproved = true;
    if (this.isModified("approvalStatus") && this.autoApproved !== true) {
      this.autoApproved = false;
    }
  } else if (this.approvalStatus === "rejected") {
    this.isApproved = false;
    this.autoApproved = false;
  } else if (this.approvalStatus === "pending") {
    this.isApproved = false;
    this.autoApproved = false;
  }

  next();
});

const normalizeApprovalUpdate = function(next) {
  const update = this.getUpdate() || {};
  const set = update.$set || update;
  if (set.approvalStatus === "approved") {
    set.isApproved = true;
  } else if (set.approvalStatus === "rejected") {
    set.isApproved = false;
    set.autoApproved = false;
  } else if (set.approvalStatus === "pending") {
    set.isApproved = false;
    set.autoApproved = false;
  }
  if (update.$set) this.setUpdate(update);
  next();
};

attendanceSchema.pre("updateOne", normalizeApprovalUpdate);
attendanceSchema.pre("findOneAndUpdate", normalizeApprovalUpdate);

module.exports = mongoose.model(
  "Attendance",
  attendanceSchema
);