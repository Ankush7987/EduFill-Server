'use strict';

const mongoose = require('mongoose');

const RESULT_CATEGORIES = ['Board', 'Entrance', 'Sarkari', 'University', 'State'];
const RESULT_STATUSES = ['Expected', 'Out Now', 'Server Slow', 'Link Updated'];

const officialLinkSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 80 },
    url: { type: String, required: true, trim: true, maxlength: 1200 },
    isPrimary: { type: Boolean, default: false },
    isWorking: { type: Boolean, default: true },
  },
  { _id: false }
);

const examResultSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 220 },
    slug: { type: String, required: true, unique: true, index: true, trim: true, lowercase: true },
    board: { type: String, required: true, trim: true, maxlength: 140 },
    category: { type: String, enum: RESULT_CATEGORIES, required: true, index: true },
    status: { type: String, enum: RESULT_STATUSES, default: 'Expected', index: true },

    resultDate: { type: Date, default: null },
    tentativeDateText: { type: String, default: '', trim: true, maxlength: 120 },

    officialSourceDomain: { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
    officialLinks: { type: [officialLinkSchema], default: [] },

    requiredCredentials: { type: [String], default: [] },
    stepsToCheck: { type: [String], default: [] },
    shortNote: { type: String, default: '', trim: true, maxlength: 1000 },

    isPinned: { type: Boolean, default: false },
    isPublished: { type: Boolean, default: false },
    isArchived: { type: Boolean, default: false },
    lastStatusChangedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

examResultSchema.index({ isPublished: 1, isArchived: 1, isPinned: -1, resultDate: -1, updatedAt: -1 });
examResultSchema.index({ title: 'text', board: 'text' });

module.exports = mongoose.model('ExamResult', examResultSchema);
module.exports.RESULT_CATEGORIES = RESULT_CATEGORIES;
module.exports.RESULT_STATUSES = RESULT_STATUSES;
