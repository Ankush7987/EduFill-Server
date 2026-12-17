'use strict';

const mongoose = require('mongoose');

const examFeeScheduleSchema = new mongoose.Schema(
  {
    examId: { type: String, required: true, trim: true, maxlength: 120 },
    slug: { type: String, default: '', trim: true, maxlength: 220 },
    title: { type: String, required: true, trim: true, maxlength: 240 },
    fillupChargePaise: { type: Number, default: 5000, min: 0, max: 5000000 },
    categoryFeesPaise: {
      type: Map,
      of: Number,
      default: () => new Map(),
    },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const paymentConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'default',
    },
    // Configurable employee payout per completed/paid form in paise (default Rs 50 = 5000 paise)
    payoutPerFormPaise: {
      type: Number,
      default: 5000,
      min: 0,
      max: 1000000,
    },
    defaultFillupChargePaise: {
      type: Number,
      default: 5000,
      min: 0,
      max: 5000000,
    },
    defaultFormFeePaise: {
      type: Number,
      default: 18000,
      min: 0,
      max: 5000000,
    },
    serviceFeesPaise: {
      type: Map,
      of: Number,
      default: () => new Map(),
    },
    examPricingConfigs: {
      type: [examFeeScheduleSchema],
      default: [],
    },
    updatedByUid: {
      type: String,
      default: '',
      trim: true,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('PaymentConfig', paymentConfigSchema);
