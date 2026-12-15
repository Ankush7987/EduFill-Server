'use strict';

const mongoose = require('mongoose');

const userNotificationStateSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, trim: true },
    notificationsClearedBefore: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('UserNotificationState', userNotificationStateSchema);
