const mongoose =
  require("mongoose");

const bcrypt =
  require("bcryptjs");

const userSchema = 
  new mongoose.Schema(
    {
      name: {
        type: String,
        required: true,
        trim: true,
      }, 

      email: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        trim: true,
      },

      phoneNumber: {
        type: String,
        default: null,
        unique: true,
        sparse: true,
        trim: true,
        set: (value) => {
          if (value === undefined || value === null || value === "") {
            return null;
          }

          return String(value).trim();
        },
      },

      phoneNumberNormalized: {
        type: String,
        default: undefined,
        select: false,
      },

      profileImage: {
        type: String,
        default: null,
        trim: true,
      },

      dob: {
        type: String,
        default: null,
        trim: true,
      },

      address: {
        type: String,
        default: null,
        trim: true,
      },

      department: {
        type: String,
        default: null,
        trim: true,
      },

      designation: {
        type: String,
        default: null,
        trim: true,
      },

      gender: {
        type: String,
        default: null,
        trim: true,
      },

      bloodGroup: {
        type: String,
        default: null,
        trim: true,
      },

      bankName: {
        type: String,
        default: null,
        trim: true,
      },

      bankBranch: {
        type: String,
        default: null,
        trim: true,
      },

      accountHolderName: {
        type: String,
        default: null,
        trim: true,
      },

      bankAccountNumber: {
        type: String,
        default: null,
        trim: true,
        set: (value) => {
          if (value === undefined || value === null || value === "") {
            return null;
          }

          return String(value).trim();
        },
      },

      ifscCode: {
        type: String,
        default: null,
        trim: true,
        uppercase: true,
        set: (value) => {
          if (value === undefined || value === null || value === "") {
            return null;
          }

          return String(value).trim().toUpperCase();
        },
      },

      upiId: {
        type: String,
        default: null,
        trim: true,
        set: (value) => {
          if (value === undefined || value === null || value === "") {
            return null;
          }

          return String(value).trim();
        },
      },

      isBankDetailGiven: {
        type: Boolean,
        default: false,
        get: function(v) {
          if (v) return true;
          const doc = this._doc || this;
          return Boolean(doc.bankDetailGiven ||  doc.bankAccountNumber || doc.ifscCode || doc.upiId || doc.bankName);
        },
        set: (val) => String(val) === "true" || val === true || val === 1 || String(val) === "1",
      },

      bankDetailGiven: {
        type: Boolean,
        default: false,
        get: function(v) {
          if (v) return true;
          const doc = this._doc || this;
          return Boolean(doc.isBankDetailGiven || doc.bankDetailsGiven || doc.bankAccountNumber || doc.ifscCode || doc.upiId || doc.bankName);
        },
        set: (val) => String(val) === "true" || val === true || val === 1 || String(val) === "1",
      },

      bankDetailsGiven: {
        type: Boolean,
        default: false,
        get: function(v) {
          if (v) return true;
          const doc = this._doc || this;
          return Boolean(doc.isBankDetailGiven || doc.bankDetailGiven || doc.bankAccountNumber || doc.ifscCode || doc.upiId || doc.bankName);
        },
        set: (val) => String(val) === "true" || val === true || val === 1 || String(val) === "1",
      },

      termsAndConditions: {
        type: Boolean,
        default: false,
        set: (val) => String(val) === "true" || val === true || val === 1 || String(val) === "1",
      },

      termsAccepted: {
        type: Boolean,
        default: false,
        set: (val) => String(val) === "true" || val === true || val === 1 || String(val) === "1",
      },

      password: {
        type: String,
        select: false,
        required: function () {
          return !this.passwordHash;
        },
      },

      passwordHash: {
        type: String,
        select: false,
        default: null,
      },

      uniqueID: {
        type: String,
        default: null,
        trim: true,
        sparse: true,
      },

      // ================= ROLE =================
      role: {
        type: String,
        enum: [
          "super admin",
          "superadmin",
          "admin",
          "hr",
          "employee",
          "intern",
          "team lead", 
          "Accountant",
          "CA",
          "accountant",
          "ca",
        ], 
      },

      permanentEmployeeDeletePermission: {
        type: Boolean,
        default: false,
        select: true,
      },

      // ================= APPROVAL =================
      isApproved: {
        type: Boolean,
        default: false,
      },

      approved: {
        type: Boolean,
        default: undefined,
      },

      // ================= COMPANY & BRANCH =================
      companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Company",
        default: null,
        index: true,
      },

      branchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Branch",
        default: null,
        index: true,
      },

      financialYearId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "FinancialYear",
        default: null,
      },

      // ================= FIRST LOGIN =================
      isFirstLogin: {
        type: Boolean,
        default: false,
      },

      mustChangePassword: {
        type: Boolean,
        default: false,
      },

      // ================= ACCOUNT STATUS =================
      isActive: {
        type: Boolean,
        default: false,
      },

      status: {
        type: String,
        default: null,
        trim: true,
      },

      isDeactivated: {
        type: Boolean,
        default: false,
        index: true,
      },

      isDeleted: {
        type: Boolean,
        default: false,
        index: true,
      },

      isHiddenFromOperations: {
        type: Boolean,
        default: false,
        index: true,
      },

      hiddenFromOperationsAt: {
        type: Date,
        default: null,
      },

      hiddenFromOperationsBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },

      deletedAt: {
        type: Date,
        default: null,
      },

      deletedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },

      deactivatedAt: {
        type: Date,
        default: null,
      },

      deactivatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },

      reactivatedAt: {
        type: Date,
        default: null,
      },

      reactivatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },

      // ================= JWT =================
      refreshToken: {
        type: String,
        default: null,
      },
      refreshTokens: [
        {
          tokenHash: { type: String, trim: true },
          userAgent: { type: String, default: "" },
          ip: { type: String, default: "" },
          createdAt: { type: Date, default: Date.now },
          expiresAt: { type: Date },
          revoked: { type: Boolean, default: false },
        },
      ],

      // ================= OTP =================
      forgotPasswordOTP: {
        type: String,
        default: null,
      },

      otpExpireTime: {
        type: Date,
        default: null,
      },

      otpVerified: {
        type: Boolean,
        default: false,
      },

      // ================= DEVICE TRACKING =================
      deviceId: {
        type: String,
        default: null,
      },

      lastLogin: {
        type: Date,
        default: null,
      },

      // ================= FCM PUSH NOTIFICATIONS =================
      notificationTokens: [
        {
          token: {
            type: String,
            required: true,
            trim: true,
          },
          deviceType: {
            type: String,
            default: "android",
          },
          createdAt: {
            type: Date,
            default: Date.now,
          },
          updatedAt: {
            type: Date,
            default: Date.now,
          },
        },
      ],

      // ================= PASSWORD RESET TOKEN =================
      passwordResetTokenHash: {
        type: String,
        default: null,
        select: false,
      },

      resetPasswordToken: {
        type: String,
        default: null,
        select: false,
      },

      passwordResetExpires: {
        type: Date,
        default: null,
        select: false,
      },

      resetPasswordExpires: {
        type: Date,
        default: null,
        select: false,
      },

      // ================= LAST LOGIN =================
      lastLoginAt: {
        type: Date,
        default: null,
      },

      lastLoginSource: {
        type: String,
        enum: ["web", "android_app", "ios_app", "unknown"],
        default: "unknown",
      },
    },
    {
      timestamps: true,
    }
  ); 

// Virtual for upiID / upi / upiId interchangeability
userSchema.virtual("upiID").get(function () {
  return this.upiId;
}).set(function (val) {
  this.upiId = val;
});

userSchema.virtual("upi").get(function () {
  return this.upiId;
}).set(function (val) {
  this.upiId = val;
});

// Virtual for employeeID interchangeability
userSchema.virtual("employeeID").get(function () {
  return this.uniqueID;
}).set(function (val) {
  this.uniqueID = val;
});

// Virtual for terms acceptance interchangeability
userSchema.virtual("isTermsAccepted").get(function () {
  return Boolean(this.termsAndConditions || this.termsAccepted);
}).set(function (val) {
  const bVal = String(val) === "true" || val === true || val === 1 || String(val) === "1";
  this.termsAndConditions = bVal;
  this.termsAccepted = bVal;
});

userSchema.virtual("termsAndConditionsAccepted").get(function () {
  return Boolean(this.termsAndConditions || this.termsAccepted);
}).set(function (val) {
  const bVal = String(val) === "true" || val === true || val === 1 || String(val) === "1";
  this.termsAndConditions = bVal;
  this.termsAccepted = bVal;
});

// Virtual for bankDetails Given interchangeability
userSchema.virtual("isBankDetailsGiven").get(function () {
  return Boolean(
    this.isBankDetailGiven ||
    this.bankDetailGiven ||
    this.bankAccountNumber ||
    this.ifscCode ||
    this.upiId ||
    this.bankName
  );
}).set(function (val) {
  const bVal = String(val) === "true" || val === true || val === 1 || String(val) === "1";
  this.isBankDetailGiven = bVal;
  this.bankDetailGiven = bVal;
});

// Virtual for bankDetails object
userSchema.virtual("bankDetails").get(function () {
  const isBankGiven = Boolean(
    this.isBankDetailGiven ||
    this.bankDetailGiven ||
    this.bankAccountNumber ||
    this.ifscCode ||
    this.upiId ||
    this.bankName
  );
  return {
    bankName: this.bankName || null,
    bankAccountNumber: this.bankAccountNumber || null,
    accountNumber: this.bankAccountNumber || null,
    ifscCode: this.ifscCode || null,
    IFSC: this.ifscCode || null,
    upiId: this.upiId || null,
    upiID: this.upiId || null,
    upi: this.upiId || null,
    bankBranch: this.bankBranch || null,
    accountHolderName: this.accountHolderName || null,
    isBankDetailGiven: isBankGiven,
    bankDetailGiven: isBankGiven,
    isBankDetailsGiven: isBankGiven,
  };
}).set(function (details) {
  if (details && typeof details === "object") {
    if (details.bankName !== undefined) this.bankName = details.bankName;
    if (details.bankAccountNumber !== undefined) this.bankAccountNumber = details.bankAccountNumber;
    if (details.accountNumber !== undefined && !this.bankAccountNumber) this.bankAccountNumber = details.accountNumber;
    if (details.ifscCode !== undefined) this.ifscCode = details.ifscCode;
    if (details.IFSC !== undefined && !this.ifscCode) this.ifscCode = details.IFSC;
    if (details.upiId !== undefined) this.upiId = details.upiId;
    if (details.upiID !== undefined && !this.upiId) this.upiId = details.upiID;
    if (details.upi !== undefined && !this.upiId) this.upiId = details.upi;
    if (details.bankBranch !== undefined) this.bankBranch = details.bankBranch;
    if (details.accountHolderName !== undefined) this.accountHolderName = details.accountHolderName;
    const bGiven = details.isBankDetailGiven ?? details.bankDetailGiven ?? details.bankDetailsGiven ?? details.isBankDetailsGiven;
    if (bGiven !== undefined) {
      const bBool = String(bGiven) === "true" || bGiven === true || bGiven === 1 || String(bGiven) === "1";
      this.isBankDetailGiven = bBool;
      this.bankDetailGiven = bBool;
    }
  }
});

const transformUserObject = function (doc, ret) {
  delete ret.password;
  delete ret.passwordHash;
  delete ret.plainPassword;
  delete ret.refreshTokens;
  delete ret.phoneNumberNormalized;
  const imgUrl = ret.profileImage || ret.profilePhoto || ret.avatar || null;
  ret.profileImage = imgUrl;
  ret.profilePhoto = imgUrl;
  ret.upiId = ret.upiId || null;
  ret.upiID = ret.upiId || null;
  ret.upi = ret.upiId || null;

  const empId = ret.uniqueID || ret.employeeID || null;
  ret.uniqueID = empId;
  ret.employeeID = empId;

  const isTerms = Boolean(ret.termsAndConditions || ret.termsAccepted || ret.isTermsAccepted || ret.termsAndConditionsAccepted);
  ret.termsAndConditions = isTerms;
  ret.termsAccepted = isTerms;
  ret.isTermsAccepted = isTerms;
  ret.termsAndConditionsAccepted = isTerms;

  const isBankGiven = Boolean(
    ret.isBankDetailGiven ||
    ret.bankDetailGiven ||
    ret.isBankDetailsGiven ||
    ret.bankAccountNumber ||
    ret.ifscCode ||
    ret.upiId ||
    ret.bankName
  );
  ret.isBankDetailGiven = isBankGiven;
  ret.bankDetailGiven = isBankGiven;
  ret.isBankDetailsGiven = isBankGiven;

  ret.bankDetails = {
    bankName: ret.bankName || null,
    bankAccountNumber: ret.bankAccountNumber || null,
    accountNumber: ret.bankAccountNumber || null,
    ifscCode: ret.ifscCode || null,
    IFSC: ret.ifscCode || null,
    upiId: ret.upiId || null,
    upiID: ret.upiId || null,
    upi: ret.upiId || null,
    bankBranch: ret.bankBranch || null,
    accountHolderName: ret.accountHolderName || null,
    isBankDetailGiven: isBankGiven,
    bankDetailGiven: isBankGiven,
    isBankDetailsGiven: isBankGiven,
  };

  
  const cObj = ret.companyId && typeof ret.companyId === 'object' ? ret.companyId : null;
  const bObj = ret.branchId && typeof ret.branchId === 'object' ? ret.branchId : null;
  const fObj = ret.financialYearId && typeof ret.financialYearId === 'object' ? ret.financialYearId : null;

  if (cObj) {
    ret.companyId = cObj._id || cObj.id;
    ret.companyName = ret.companyName || cObj.companyName || cObj.name || null;
  } else {
    ret.companyName = ret.companyName || null;
  }

  if (bObj) {
    ret.branchId = bObj._id || bObj.id;
    ret.branchName = ret.branchName || bObj.branchName || bObj.name || null;
  } else {
    ret.branchName = ret.branchName || null;
  }

  if (fObj) {
    ret.financialYearId = fObj._id || fObj.id;
    ret.yearLabel = ret.yearLabel || ret.financialYearLabel || fObj.yearLabel || fObj.financialYearLabel || fObj.label || fObj.name || fObj.year || null;
  } else {
    ret.yearLabel = ret.yearLabel || ret.financialYearLabel || null;
  }
  ret.financialYearName = ret.yearLabel;
  ret.financialYearLabel = ret.yearLabel;

  return ret;
};

// Ensure sensitive password fields are never serialized in API responses
userSchema.set("toJSON", { transform: transformUserObject });
userSchema.set("toObject", { transform: transformUserObject });
userSchema.index(
  { phoneNumberNormalized: 1 },
  { unique: true, sparse: true, name: "phoneNumberNormalized_1" },
);

const excludeHiddenUsers = function () {
  if (this.getOptions().includeHidden === true) return;
  this.where({ isHiddenFromOperations: { $ne: true } });
};

userSchema.pre(["find", "findOne", "countDocuments", "distinct"], excludeHiddenUsers);
userSchema.pre("aggregate", function () {
  if (this.options.includeHidden === true) return;

  const pipeline = this.pipeline();
  const firstStage = pipeline[0] || {};
  const mustRemainFirst = [
    "$geoNear",
    "$search",
    "$searchMeta",
    "$vectorSearch",
    "$changeStream",
    "$collStats",
    "$documents",
  ].some((stage) => Object.prototype.hasOwnProperty.call(firstStage, stage));
  pipeline.splice(mustRemainFirst ? 1 : 0, 0, {
    $match: { isHiddenFromOperations: { $ne: true } },
  });
});

// ================= PRE SAVE =================
userSchema.pre("validate", function (next) {
  if (this.isNew || this.isModified("phoneNumber")) {
    const normalizedPhone = String(this.phoneNumber || "").replace(/\D/g, "");
    this.phoneNumberNormalized = normalizedPhone || undefined;
  }
  next();
});

userSchema.pre(
  "save",
  async function (next) {
    try {
      if (this.isModified("isApproved")) {
        if (this.isApproved) {
          this.isActive = true;
        } else {
          this.isActive = false;
        }
      }
      this.approved = this.isApproved === true;

      if (this.termsAndConditions !== undefined || this.termsAccepted !== undefined) {
        const termsVal = Boolean(this.termsAndConditions || this.termsAccepted);
        this.termsAndConditions = termsVal;
        this.termsAccepted = termsVal;
      }

      const hasBankData = Boolean(
        this.isBankDetailGiven ||
        this.bankDetailGiven ||
        this.bankAccountNumber ||
        this.ifscCode ||
        this.upiId ||
        this.bankName
      );
      this.isBankDetailGiven = hasBankData;
      this.bankDetailGiven = hasBankData;

      if (this.isModified("password") && this.password) {
        if (!/^\$2[aby]\$/.test(this.password)) {
          const salt = await bcrypt.genSalt(10);
          const hashedPassword = await bcrypt.hash(this.password, salt);
          this.password = hashedPassword;
          this.passwordHash = hashedPassword;
        } else {
          this.passwordHash = this.password;
        }
        return next();
      }

      if (this.isModified("passwordHash") && !this.isModified("password")) {
        this.password = this.passwordHash;
        return next();
      }

      return next();
    } catch (error) {
      return next(error);
    }
  }
);

// ================= PASSWORD MATCH =================
userSchema.methods.comparePassword =
  async function (
    enteredPassword
  ) {
    if (!enteredPassword && enteredPassword !== "") return false;
    const raw = String(enteredPassword);
    const trimmed = raw.trim();
    if (!raw && !trimmed) return false;

    const inputCandidates = Array.from(new Set([raw, trimmed])).filter(Boolean);

    const hashCandidates = [
      this.passwordHash,
      this.password,
    ].filter(
      (value) =>
        value !== null &&
        value !== undefined &&
        value !== ""
    );

    for (const candidate of hashCandidates) {
      if (typeof candidate === "string") {
        if (/^\$2[aby]\$/.test(candidate)) {
          try {
            const normalizedHash = candidate.startsWith("$2y$")
              ? candidate.replace("$2y$", "$2b$")
              : candidate;
            for (const input of inputCandidates) {
              const isHashMatch = await bcrypt.compare(input, normalizedHash);
              if (isHashMatch) {
                return true;
              }
            }
          } catch (error) {
            // Ignore invalid hash values and continue.
          }
        } else {
          for (const input of inputCandidates) {
            if (candidate === input || candidate.trim() === input) {
              // Self-healing migration for legacy unhashed passwords:
              try {
                const salt = await bcrypt.genSalt(10);
                const hashedPassword = await bcrypt.hash(input, salt);
                this.password = hashedPassword;
                this.passwordHash = hashedPassword;
                this.plainPassword = undefined;
                await this.save();
              } catch (err) {}
              return true;
            }
          }
        }
      }
    }

    return false;
  };

// ================= CASCADE DELETE HOOKS =================
userSchema.pre("findOneAndDelete", async function () {
  try {
    const options = this.getOptions();
    if (options && options.skipCascade) return;

    const query = this.getQuery();
    const docToDelete = await this.model.findOne(query).setOptions({ includeHidden: true });
    if (docToDelete) {
      const { cascadeDeleteUser } = require("../utils/userCascadeDelete");
      await cascadeDeleteUser(docToDelete);
    }
  } catch (err) {
    console.error("User pre findOneAndDelete cascade error:", err);
  }
});

userSchema.pre("deleteOne", { document: false, query: true }, async function () {
  try {
    const options = this.getOptions();
    if (options && options.skipCascade) return;

    const query = this.getQuery();
    const docToDelete = await this.model.findOne(query).setOptions({ includeHidden: true });
    if (docToDelete) {
      const { cascadeDeleteUser } = require("../utils/userCascadeDelete");
      await cascadeDeleteUser(docToDelete);
    }
  } catch (err) {
    console.error("User pre deleteOne query cascade error:", err);
  }
});

userSchema.pre("deleteOne", { document: true, query: false }, async function () {
  try {
    const { cascadeDeleteUser } = require("../utils/userCascadeDelete");
    await cascadeDeleteUser(this);
  } catch (err) {
    console.error("User pre deleteOne doc cascade error:", err);
  }
});

module.exports =
  mongoose.model(
    "User",
    userSchema
  );
