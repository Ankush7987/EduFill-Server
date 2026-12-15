'use strict';

const mongoose = require('mongoose');

const notificationEventLogSchema = new mongoose.Schema(
  {
    eventKey: { type: String, required: true, unique: true, trim: true, maxlength: 240 },
    category: { type: String, required: true, trim: true, maxlength: 60 },
    targetId: { type: String, default: '', trim: true, maxlength: 120 },
    metadata: { type: Object, default: {} },
  },
  { timestamps: true }
);

module.exports = mongoose.model('NotificationEventLog', notificationEventLogSchema);
