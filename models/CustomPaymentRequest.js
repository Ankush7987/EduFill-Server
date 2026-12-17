'use strict';

const mongoose = require('mongoose');

const customPaymentRequestSchema = new mongoose.Schema(
  {
    requestId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 240,
    },
    exam: {
      type: String,
      default: '',
      trim: true,
      maxlength: 240,
    },
    examId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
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
    amountPaise: {
      type: Number,
      required: true,
      min: 100,
    },
    studentName: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    studentPhone: {
      type: String,
      default: '',
      trim: true,
      maxlength: 20,
    },
    studentEmail: {
      type: String,
      default: '',
      trim: true,
      maxlength: 160,
    },
    note: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
    status: {
      type: String,
      enum: ['pending', 'paid', 'cancelled'],
      default: 'pending',
      index: true,
    },
    paymentId: {
      type: String,
      default: '',
      trim: true,
    },
    razorpayOrderId: {
      type: String,
      default: '',
      trim: true,
    },
    razorpayPaymentId: {
      type: String,
      default: '',
      trim: true,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    createdByUid: {
      type: String,
      default: '',
      trim: true,
    },
    createdByEmail: {
      type: String,
      default: '',
      trim: true,
    },
  },
  { timestamps: true }
);

customPaymentRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('CustomPaymentRequest', customPaymentRequestSchema);
