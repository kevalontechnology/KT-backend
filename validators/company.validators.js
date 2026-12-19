const { z } = require('zod');
const { extractPanFromGstin, gstinRegex, panRegex } = require('../utils/gst.utils');

// Pincode Regex
const pincodeRegex = /^[1-9][0-9]{5}$/;

const preprocessCompanyInput = (data) => {
  if (data && typeof data === 'object') {
    const copy = { ...data };
    if (!copy.name && copy.companyName) {
      copy.name = copy.companyName;
    }
    if (!copy.gstin && copy.gstNumber) {
      copy.gstin = copy.gstNumber;
    }
    if (!copy.pan && copy.panNumber) {
      copy.pan = copy.panNumber;
    }
    if (!copy.logoUrl && copy.companyLogo) {
      copy.logoUrl = copy.companyLogo;
    }
    if (copy.gstin && (!copy.pan || String(copy.pan).trim() === '')) {
      const extractedPan = extractPanFromGstin(copy.gstin);
      if (extractedPan) {
        copy.pan = extractedPan;
      }
    }
    return copy;
  }
  return data;
};

const createCompanySchema = z.preprocess(
  preprocessCompanyInput,
  z.object({
    name: z.string({ required_error: 'Company name is required' }).min(1, 'Company name cannot be empty'),
    gstin: z.string().toUpperCase().regex(gstinRegex, 'Invalid Indian GSTIN format').optional().or(z.literal('')),
    pan: z.string().toUpperCase().regex(panRegex, 'Invalid Indian PAN format').optional().or(z.literal('')),
    address: z.string().optional().or(z.literal('')),
    city: z.string().optional().or(z.literal('')),
    state: z.string().optional().or(z.literal('')),
    pincode: z.string().regex(pincodeRegex, 'Invalid Indian pincode').optional().or(z.literal('')),
    country: z.string().optional().or(z.literal('')),
    email: z.string().email('Invalid email address').optional().or(z.literal('')),
    phone: z.string().optional().or(z.literal('')),
    logoUrl: z.string().url('Invalid logo URL').optional().or(z.literal(''))
  }).passthrough()
);

const updateCompanySchema = z.preprocess(
  preprocessCompanyInput,
  z.object({
    name: z.string().min(1, 'Company name cannot be empty').optional(),
    gstin: z.string().toUpperCase().regex(gstinRegex, 'Invalid Indian GSTIN format').optional().or(z.literal('')),
    pan: z.string().toUpperCase().regex(panRegex, 'Invalid Indian PAN format').optional().or(z.literal('')),
    address: z.string().optional().or(z.literal('')),
    city: z.string().optional().or(z.literal('')),
    state: z.string().optional().or(z.literal('')),
    pincode: z.string().regex(pincodeRegex, 'Invalid Indian pincode').optional().or(z.literal('')),
    country: z.string().optional().or(z.literal('')),
    email: z.string().email('Invalid email address').optional().or(z.literal('')),
    phone: z.string().optional().or(z.literal('')),
    logoUrl: z.string().url('Invalid logo URL').optional().or(z.literal('')),
    workingHours: z.object({
      startTime: z.string().optional(),
      endTime: z.string().optional()
    }).optional(),
    weeklyOff: z.array(z.string()).optional()
  }).passthrough()
);

const createBranchSchema = z.object({
  companyId: z.string().min(1, 'Company ID cannot be empty').optional(),
  branchName: z.string({ required_error: 'Branch name is required' }).min(1, 'Branch name cannot be empty'),
  branchCode: z.string().trim().optional().or(z.literal('')),
  address: z.string().optional().or(z.literal('')),
  city: z.string().optional().or(z.literal('')),
  state: z.string().optional().or(z.literal('')),
  pincode: z.string().regex(pincodeRegex, 'Invalid Indian pincode').optional().or(z.literal('')),
  country: z.string().optional().or(z.literal('')),
  phone: z.string().optional().or(z.literal('')),
  email: z.string().email('Invalid email address').optional().or(z.literal('')),
  manager: z.string().optional().or(z.literal('')),
  officeRadiusMeters: z.number().int().min(70).max(100).nullable().optional(),
  isHeadOffice: z.boolean().optional(),
  status: z.enum(['active', 'inactive']).optional()
}).passthrough();

const updateBranchSchema = z.object({
  companyId: z.string().optional(),
  branchName: z.string().min(1, 'Branch name cannot be empty').optional(),
  branchCode: z.string().trim().optional().or(z.literal('')),
  address: z.string().optional().or(z.literal('')),
  city: z.string().optional().or(z.literal('')),
  state: z.string().optional().or(z.literal('')),
  pincode: z.string().regex(pincodeRegex, 'Invalid Indian pincode').optional().or(z.literal('')),
  country: z.string().optional().or(z.literal('')),
  phone: z.string().optional().or(z.literal('')),
  email: z.string().email('Invalid email address').optional().or(z.literal('')),
  manager: z.string().optional().or(z.literal('')),
  officeRadiusMeters: z.number().int().min(70).max(100).nullable().optional(),
  isHeadOffice: z.boolean().optional(),
  status: z.enum(['active', 'inactive']).optional()
}).passthrough();

const createFYSchema = z.object({
  companyId: z.string({ required_error: 'Company ID is required' }).min(1, 'Company ID cannot be empty'),
  branchId: z.string({ required_error: 'Branch ID is required' }).min(1, 'Branch ID cannot be empty'),
  startDate: z.string({ required_error: 'Start date is required' }).datetime({ message: 'Invalid start date datetime string' }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid start date format (YYYY-MM-DD)')),
  endDate: z.string({ required_error: 'End date is required' }).datetime({ message: 'Invalid end date datetime string' }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid end date format (YYYY-MM-DD)')),
  yearLabel: z.string({ required_error: 'Year label is required' }).trim().min(1, 'Year label cannot be empty'),
  isLocked: z.boolean().optional(),
  status: z.enum(['active', 'inactive']).optional()
}).strict();

const updateFYSchema = z.object({
  startDate: z.string().datetime({ message: 'Invalid start date datetime string' }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid start date format (YYYY-MM-DD)')).optional(),
  endDate: z.string().datetime({ message: 'Invalid end date datetime string' }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid end date format (YYYY-MM-DD)')).optional(),
  yearLabel: z.string().trim().min(1, 'Year label cannot be empty').optional(),
  status: z.enum(['active', 'inactive']).optional()
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: 'At least one field must be provided for update'
});

module.exports = {
  createCompanySchema,
  updateCompanySchema,
  createBranchSchema,
  updateBranchSchema,
  createFYSchema,
  updateFYSchema
};
