'use strict';

const mongoose = require('mongoose');

const savedResultSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true, index: true },
    resultId: { type: mongoose.Schema.Types.ObjectId, ref: 'ExamResult', required: true, index: true },
    notifyOnOut: { type: Boolean, default: false },
    lastSeenStatus: { type: String, default: '' },
  },
  { timestamps: true }
);

savedResultSchema.index({ userId: 1, resultId: 1 }, { unique: true });

module.exports = mongoose.model('SavedResult', savedResultSchema);
