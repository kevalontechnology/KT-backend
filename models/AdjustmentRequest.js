const mongoose = require('mongoose');

const adjustmentRequestSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User', 
    required: true
  },
  userType: {
    type: String,
    enum: ['employee', 'intern', 'team lead', 'admin'],
    default: 'employee' // Set default value to avoid validation errors
  },
  date: {
    type: Date,
    required: true
  }, 
  checkInTime: Date,
  checkOutTime: Date,
  approvedCheckInTime: Date,
  totalBreakTime: {
    type: Number,
    default: 0
  },
  totalWorkTime: {
    type: Number,
    default: 0
  },
  reason: {
    type: String,
    trim: true,
    default: ''
  },
  status: {
    type: String,
    enum: ['present', 'absent', 'half-day', 'late'],
    default: 'absent'
  },
  approvalStatus: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending'
  },
  revision: {
    type: Number,
    default: 0,
    min: 0
  },
  adjustedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  adjustedAt: {
    type: Date,
    default: null
  },
  breakStart: {
    type: String,
    default: ''
  },
  breakEnd: {
    type: String,
    default: ''
  },
  sessions: [{
    checkin: String,
    breakStart: String,
    breakEnd: String,
    checkout: String
  }],
  // ... any other fields
}, {
  timestamps: true
});

module.exports = mongoose.model('AdjustmentRequest', adjustmentRequestSchema);