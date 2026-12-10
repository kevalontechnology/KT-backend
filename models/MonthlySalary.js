const mongoose = require("mongoose");

const monthlySalarySchema = new mongoose.Schema(
  {
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      index: true,
      default: null,
    },

    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      index: true,
      default: null,
    },

    financialYearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FinancialYear",
      index: true,
      default: null,
    },

    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      index: true,
      default: null,
    },

    month: {
      type: Number,
      required: true,
      min: 1,
      max: 12,
      index: true,
    },

    year: {
      type: Number,
      required: true,
      index: true,
    },

    salaryMonth: {
      type: String,
      default: "",
    },

    salaryStructureId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SalaryStructure",
      default: null,
    },

    salaryStructureSnapshot: {
      type: Object,
      default: {},
    },

    structureType: {
      type: String,
      enum: ["SIMPLE_FIXED", "COMPONENT_BASED"],
      default: "COMPONENT_BASED",
    },

    fixedSalary: {
      type: Number,
      default: 0,
    },

    monthlySalary: {
      type: Number,
      default: 0,
    },

    extraAllowance: {
      type: Number,
      default: 0,
    },

    incentive: {
      type: Number,
      default: 0,
    },

    bonus: {
      type: Number,
      default: 0,
    },

    extraEarnings: {
      type: Number,
      default: 0,
    },

    unpaidLeaveDays: {
      type: Number,
      default: 0,
    },

    approvedLeaveDays: {
      type: Number,
      default: 0,
    },

    unauthorizedFullDayCount: {
      type: Number,
      default: 0,
    },

    unauthorizedHalfDayCount: {
      type: Number,
      default: 0,
    },

    unauthorizedFullDays: {
      type: Number,
      default: 0,
    },

    unauthorizedHalfDays: {
      type: Number,
      default: 0,
    },

    actualAbsenceDays: {
      type: Number,
      default: 0,
    },

    approvedLeaveDays: {
      type: Number,
      default: 0,
    },

    approvedLeaveDeduction: {
      type: Number,
      default: 0,
    },

    unauthorizedAbsenceDeduction: {
      type: Number,
      default: 0,
    },

    penaltyDate: {
      type: String,
      default: null,
    },

    leaveDeduction: {
      type: Number,
      default: 0,
    },

    proposedPenalty: {
      type: Number,
      default: 0,
    },

    appliedPenalty: {
      type: Number,
      default: 0,
    },

    unpaidLeaveDeduction: {
      type: Number,
      default: 0,
    },

    unapprovedLeaveDays: {
      type: Number,
      default: 0,
    },

    unapprovedLeavePenalty: {
      type: Number,
      default: 0,
    },

    isPenaltyApproved: {
      type: Boolean,
      default: false,
    },

    legallyApprovedPenalties: {
      type: Number,
      default: 0,
    },

    statutoryDeductions: {
      type: Number,
      default: 0,
    },

    approvedOtherDeductions: {
      type: Number,
      default: 0,
    },

    isPfApplicable: {
      type: Boolean,
      default: null,
    },

    isEsicApplicable: {
      type: Boolean,
      default: null,
    },

    isPtApplicable: {
      type: Boolean,
      default: null,
    },

    isTdsApplicable: {
      type: Boolean,
      default: null,
    },

    calculationMode: {
      type: String,
      enum: ["CALENDAR_DAYS", "THIRTY_DAYS", "WORKING_DAYS"],
      default: "CALENDAR_DAYS",
    },

    // Days available in the month before approved leave and LOP are deducted.
    totalDays: {
      type: Number,
      default: 30,
    },

    workingDays: {
      type: Number,
      default: 30,
    },

    calculationDivisor: {
      type: Number,
      default: 30,
    },

    sundaysCount: {
      type: Number,
      default: 0,
    },

    saturdayHolidaysCount: {
      type: Number,
      default: 0,
    },

    configuredHolidaysCount: {
      type: Number,
      default: 0,
    },

    earnedBaseSalary: {
      type: Number,
      default: 0,
    },

    penaltyEligibleIncidentCount: {
      type: Number,
      default: 0,
    },

    totalAppliedDeductions: {
      type: Number,
      default: 0,
    },

    presentDays: {
      type: Number,
      default: 30,
    },

    daysPayable: {
      type: Number,
      default: 30,
    },

    payableDays: {
      type: Number,
      default: 30,
    },

    leaveDays: {
      type: Number,
      default: 0,
    },

    lopDays: {
      type: Number,
      default: 0,
    },

    perDaySalary: {
      type: Number,
      default: 0,
    },

    lopDeduction: {
      type: Number,
      default: 0,
    },

    // 1. EARNINGS COMPONENTS
    basicSalary: {
      type: Number,
      default: 0,
    },

    hra: {
      type: Number,
      default: 0,
    },

    conveyanceAllowance: {
      type: Number,
      default: 0,
    },

    medicalAllowance: {
      type: Number,
      default: 0,
    },

    specialAllowance: {
      type: Number,
      default: 0,
    },

    allowance: {
      type: Number,
      default: 0,
    },

    dearnessAllowance: {
      type: Number,
      default: 0,
    },

    otherAllowances: {
      type: Number,
      default: 0,
    },

    fixedBonus: {
      type: Number,
      default: 0,
    },

    extraBonus: {
      type: Number,
      default: 0,
    },

    // Formula 1: GROSS SALARY
    grossSalary: {
      type: Number,
      required: true,
      default: 0,
    },

    // Formula 9: BASIC FOR PF
    basicForPf: {
      type: Number,
      default: 0,
    },

    // 2. DEDUCTIONS COMPONENTS
    pfDeduction: {
      type: Number,
      default: 0, // Formula 2: PF Employee 12%
    },

    esicDeduction: {
      type: Number,
      default: 0, // Formula 4: ESI Employee 0.75%
    },

    professionalTax: {
      type: Number,
      default: 0, // Formula 5: PT As per state rules
    },

    tds: {
      type: Number,
      default: 0,
    },

    tdsPercentage: {
      type: Number,
      default: 0,
    },

    tdsAmount: {
      type: Number,
      default: 0,
    },

    fixedDeduction: {
      type: Number,
      default: 0,
    },

    extraDeduction: {
      type: Number,
      default: 0,
    },

    otherDeductions: {
      type: Number, 
      default: 0,
    },

    customDeductions: {
      type: Number,
      default: 0,
    },

    customDeductionsList: [
      {
        deductionRecordId: { type: String, default: "" },
        deductionMasterId: { type: mongoose.Schema.Types.ObjectId, ref: "DeductionMaster", default: null },
        name: { type: String, default: "" },
        code: { type: String, default: "" },
        category: { type: String, default: "VOLUNTARY" },
        amount: { type: Number, default: 0 },
        isLegallyPermissible: { type: Boolean, default: true },
      },
    ],

    // Formula 6: TOTAL DEDUCTIONS
    totalDeduction: {
      type: Number,
      default: 0,
    },

    // Formula 7: NET SALARY
    netSalary: {
      type: Number,
      required: true,
      default: 0,
    },

    // Employer & Gratuity Details
    employerContributions: {
      pf: { type: Number, default: 0 }, // Formula 3: Employer PF 12%
      esic: { type: Number, default: 0 },
      gratuity: { type: Number, default: 0 }, // Formula 10: Gratuity
      other: { type: Number, default: 0 },
    },

    status: {
      type: String,
      default: "Generated",
      index: true,
    },

    generatedAt: {
      type: Date,
      default: Date.now,
    },

    generatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    approvedAt: {
      type: Date,
      default: null,
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    paidAt: {
      type: Date,
      default: null,
    },

    paidBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    paymentMode: {
      type: String,
      enum: ["BANK_TRANSFER", "CASH", "CHEQUE", "OTHER", "UPI"],
      default: "BANK_TRANSFER",
    },

    paymentType: {
      type: String,
      enum: ["GOOGLE_PAY", "PHONEPE", "PAYTM", "BHIM", "AMAZON_PAY", "OTHER"],
      default: null,
    },

    paidFromAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BankAccount",
      default: null,
    },

    remarks: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: true,
  }
);

monthlySalarySchema.pre("save", async function () {
  if (!this.userId && this.employeeId) this.userId = this.employeeId;
  if (!this.employeeId && this.userId) this.employeeId = this.userId;

  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  if (!this.salaryMonth && this.month && this.year) {
    this.salaryMonth = `${monthNames[this.month - 1] || ''} ${this.year}`.trim();
  }
});

monthlySalarySchema.post("save", async function (doc) {
  try {
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      const Payslip = require("./Payslip");
      if (typeof Payslip.syncPayslipFromMonthlySalary === "function") {
        await Payslip.syncPayslipFromMonthlySalary(doc);
      }
    }
  } catch (_) {}
});

monthlySalarySchema.index(
  { employeeId: 1, month: 1, year: 1 },
  { unique: true }
);
monthlySalarySchema.index({ userId: 1, year: -1, month: -1, createdAt: -1 });
monthlySalarySchema.index({ companyId: 1, year: -1, month: -1, createdAt: -1 });

module.exports = mongoose.model("MonthlySalary", monthlySalarySchema);
