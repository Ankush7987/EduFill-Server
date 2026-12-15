'use strict';

const mongoose = require('mongoose');

const NOTIFICATION_CATEGORIES = [
  'NEW_EXAM',
  'EXAM_UPDATE',
  'RESULT_OUT',
  'RESULT_UPDATE',
  'CUSTOM',
];

const TARGET_SCREENS = ['ExamDetail', 'ResultDetail', 'Home', 'Notifications'];
const AUDIENCE_TYPES = ['ALL', 'USER'];

const appNotificationSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 220 },
    body: { type: String, required: true, trim: true, maxlength: 1000 },
    category: {
      type: String,
      enum: NOTIFICATION_CATEGORIES,
      required: true,
      index: true,
    },
    targetScreen: {
      type: String,
      enum: TARGET_SCREENS,
      default: 'Home',
    },
    targetId: { type: String, default: '', trim: true, maxlength: 220 },
    actionType: { type: String, default: 'screen', trim: true, maxlength: 40 },
    actionTarget: { type: String, default: '', trim: true, maxlength: 1000 },
    eventKey: { type: String, default: '', trim: true, maxlength: 220, index: true },
    audienceType: {
      type: String,
      enum: AUDIENCE_TYPES,
      default: 'ALL',
      index: true,
    },
    targetUserId: { type: String, default: null, trim: true, index: true },
  },
  { timestamps: true }
);

appNotificationSchema.index({ audienceType: 1, targetUserId: 1, createdAt: -1 });
appNotificationSchema.index({ eventKey: 1, targetUserId: 1 });

module.exports = mongoose.model('AppNotification', appNotificationSchema);
module.exports.NOTIFICATION_CATEGORIES = NOTIFICATION_CATEGORIES;
module.exports.TARGET_SCREENS = TARGET_SCREENS;
module.exports.AUDIENCE_TYPES = AUDIENCE_TYPES;
