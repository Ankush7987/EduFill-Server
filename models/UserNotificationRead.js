'use strict';

const mongoose = require('mongoose');

const userNotificationReadSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true, index: true },
    notificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AppNotification',
      required: true,
    },
    readAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

userNotificationReadSchema.index({ userId: 1, notificationId: 1 }, { unique: true });

module.exports = mongoose.model('UserNotificationRead', userNotificationReadSchema);
