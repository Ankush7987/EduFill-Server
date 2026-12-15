'use strict';

const mongoose = require('mongoose');

const userActivityDaySchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true, index: true },
    dateKey: { type: String, required: true, trim: true }, // YYYY-MM-DD in Asia/Kolkata
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
    platform: { type: String, default: 'unknown', trim: true, maxlength: 40 },
  },
  { timestamps: true }
);

userActivityDaySchema.index({ userId: 1, dateKey: 1 }, { unique: true });

module.exports = mongoose.model('UserActivityDay', userActivityDaySchema);
