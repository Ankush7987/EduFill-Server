'use strict';

const mongoose = require('mongoose');

const TOOL_IDS = ['photo-date', 'resizer', 'pdf-maker', 'pdf-merger'];

const toolsSubscriptionConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'default',
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    planName: {
      type: String,
      default: 'Edufills Smart Tools Pro',
      trim: true,
      maxlength: 120,
    },
    tagline: {
      type: String,
      default: 'Unlimited HD downloads across all 4 Smart Exam Form Tools',
      trim: true,
      maxlength: 200,
    },
    monthlyPricePaise: {
      type: Number,
      default: 4900, // Rs 49 / month default, editable by Admin
      min: 100,
      max: 5000000,
    },
    durationDays: {
      type: Number,
      default: 30,
      min: 1,
      max: 365,
    },
    freeTrialDownloads: {
      type: Number,
      default: 0, // 0 = users run all steps, see blurred preview, and subscribe at download
      min: 0,
      max: 100,
    },
    blurLockedPreviews: {
      type: Boolean,
      default: true,
    },
    lockedTools: {
      type: [String],
      default: () => [...TOOL_IDS],
    },
    updatedByUid: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
  },
  { timestamps: true }
);

module.exports =
  (mongoose.models && mongoose.models.ToolsSubscriptionConfig) ||
  mongoose.model('ToolsSubscriptionConfig', toolsSubscriptionConfigSchema);
module.exports.TOOL_IDS = TOOL_IDS;
