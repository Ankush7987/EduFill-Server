'use strict';

const mongoose = require('mongoose');

const PAYMENT_STATUSES = ['created', 'paid', 'failed', 'refunded'];
const PAYMENT_SOURCES = ['online', 'counter-cash', 'counter-upi'];

const auditLogEntrySchema = new mongoose.Schema(
  {
    action: { type: String, required: true, trim: true, maxlength: 60 },
    actorUid: { type: String, default: '', trim: true, maxlength: 120 },
    actorRole: { type: String, default: 'system', trim: true, maxlength: 40 },
    reason: { type: String, default: '', trim: true, maxlength: 400 },
    source: { type: String, default: '', trim: true, maxlength: 40 },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    paymentId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
      maxlength: 120,
    },
    razorpayOrderId: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
      maxlength: 120,
    },
    razorpayPaymentId: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
      maxlength: 120,
    },
    razorpaySignatureVerified: {
      type: Boolean,
      default: false,
    },
    studentUid: {
      type: String,
      required: true,
      index: true,
      trim: true,
      maxlength: 128,
    },
    userId: {
      type: String,
      default: '',
      index: true,
      trim: true,
      maxlength: 128,
    },
    bookingId: {
      type: String,
      required: true,
      index: true,
      trim: true,
      maxlength: 160,
    },
    bookingCollection: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    serviceType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    examId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    exam: {
      type: String,
      default: '',
      trim: true,
      maxlength: 160,
    },
    category: {
      type: String,
      default: 'General',
      trim: true,
      maxlength: 60,
    },
    formFeePaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    fillupChargePaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    institute: {
      type: String,
      default: 'Online',
      index: true,
      trim: true,
      maxlength: 140,
    },
    assignedAgentId: {
      type: String,
      default: '',
      index: true,
      trim: true,
      maxlength: 120,
    },
    assignedAgentName: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    // Amount strictly stored in paise (integer, e.g. 23000 = Rs 230.00)
    amount: {
      type: Number,
      required: true,
      min: 100,
    },
    currency: {
      type: String,
      default: 'INR',
      uppercase: true,
      trim: true,
      maxlength: 10,
    },
    status: {
      type: String,
      enum: PAYMENT_STATUSES,
      default: 'created',
      index: true,
    },
    method: {
      type: String,
      default: '',
      trim: true,
      maxlength: 60,
    },
    source: {
      type: String,
      enum: PAYMENT_SOURCES,
      default: 'online',
      index: true,
    },
    failureReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 400,
    },
    paidAt: {
      type: Date,
      default: null,
      index: true,
    },
    failedAt: {
      type: Date,
      default: null,
    },
    refundedAt: {
      type: Date,
      default: null,
      index: true,
    },
    refundId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    refundAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    refundReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 400,
    },
    processedWebhookEvents: {
      type: [String],
      default: [],
    },
    auditLog: {
      type: [auditLogEntrySchema],
      default: [],
    },
  },
  { timestamps: true }
);

paymentSchema.index({ studentUid: 1, createdAt: -1 });
paymentSchema.index({ bookingId: 1, status: 1 });
paymentSchema.index({ status: 1, paidAt: -1, institute: 1 });
paymentSchema.index({ status: 1, source: 1, paidAt: -1 });

module.exports = mongoose.model('Payment', paymentSchema);
module.exports.PAYMENT_STATUSES = PAYMENT_STATUSES;
module.exports.PAYMENT_SOURCES = PAYMENT_SOURCES;
