'use strict';

const mongoose = require('mongoose');

const subscriptionAuditSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, trim: true, maxlength: 60 },
    actorUid: { type: String, default: '', trim: true, maxlength: 128 },
    actorRole: { type: String, default: 'system', trim: true, maxlength: 40 },
    note: { type: String, default: '', trim: true, maxlength: 300 },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const toolsSubscriptionSchema = new mongoose.Schema(
  {
    uid: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
      maxlength: 128,
    },
    email: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
      maxlength: 160,
    },
    name: {
      type: String,
      default: '',
      trim: true,
      maxlength: 140,
    },
    phone: {
      type: String,
      default: '',
      trim: true,
      maxlength: 20,
    },
    status: {
      type: String,
      enum: ['none', 'active', 'expired', 'revoked'],
      default: 'none',
      index: true,
    },
    planName: {
      type: String,
      default: 'Edufills Smart Tools Pro',
      trim: true,
      maxlength: 120,
    },
    pricePaidPaise: {
      type: Number,
      default: 0,
      min: 0,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
      index: true,
    },
    lastPaymentId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    lastOrderId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    grantedBy: {
      type: String,
      enum: ['', 'razorpay', 'admin', 'trial'],
      default: '',
    },
    grantNote: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    freeDownloadsUsed: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalDownloadsCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastToolUsed: {
      type: String,
      default: '',
      trim: true,
      maxlength: 60,
    },
    lastDownloadAt: {
      type: Date,
      default: null,
    },
    auditLog: {
      type: [subscriptionAuditSchema],
      default: [],
    },
  },
  { timestamps: true }
);

module.exports =
  (mongoose.models && mongoose.models.ToolsSubscription) ||
  mongoose.model('ToolsSubscription', toolsSubscriptionSchema);
