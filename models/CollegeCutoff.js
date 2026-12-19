'use strict';

const mongoose = require('mongoose');
const {
  computeAverageAndTrend,
  buildCollegeCutoffKey,
  inferCollegeCourse,
} = require('../utils/collegeCutoffAnalytics');

const categoryCutoffSchema = new mongoose.Schema(
  {
    category: { type: String, required: true, trim: true },
    quota: { type: String, required: true, trim: true, default: 'All India' },
    openingRank: { type: Number, default: 0, min: 0 },
    closingRank: { type: Number, default: 0, min: 0 },
    closingMarks: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const yearlyCutoffSchema = new mongoose.Schema(
  {
    year: { type: Number, required: true, min: 2000, max: 2100 },
    categoryCutoffs: { type: [categoryCutoffSchema], default: [] },
  },
  { _id: false }
);

const collegeCutoffSchema = new mongoose.Schema(
  {
    collegeName: { type: String, required: true, trim: true, maxlength: 260 },
    state: { type: String, trim: true, default: '', maxlength: 120 },
    district: { type: String, trim: true, default: '', maxlength: 120 },
    city: { type: String, trim: true, default: '', maxlength: 120 },
    examName: { type: String, required: true, trim: true, default: 'NEET', maxlength: 40 },
    course: { type: String, trim: true, default: '', maxlength: 60 },
    officialWebsiteUrl: {
      type: String,
      required: true,
      trim: true,
      validate: {
        validator: (val) => /^https?:\/\/.+/i.test(String(val || '').trim()),
        message: 'officialWebsiteUrl must start with http:// or https://',
      },
    },
    yearlyCutoffs: { type: [yearlyCutoffSchema], default: [] },
    averageCutoff: {
      rank: { type: Number, default: 0 },
      marks: { type: Number, default: 0 },
    },
    trend: {
      type: String,
      enum: ['TOUGHER', 'EASIER', 'STABLE'],
      default: 'STABLE',
    },
    normalizedKey: { type: String, unique: true, index: true },
  },
  { timestamps: true }
);

collegeCutoffSchema.index({ examName: 1, course: 1, state: 1, district: 1, city: 1 });
collegeCutoffSchema.index({ examName: 1, 'averageCutoff.rank': 1, 'averageCutoff.marks': -1 });

collegeCutoffSchema.pre('validate', function preValidate() {
  this.normalizedKey = buildCollegeCutoffKey(this);
  this.course = inferCollegeCourse(this.collegeName, this.examName, this.course);
  const { averageCutoff, trend } = computeAverageAndTrend(this.yearlyCutoffs);
  this.averageCutoff = averageCutoff;
  this.trend = trend;
});

module.exports = mongoose.model('CollegeCutoff', collegeCutoffSchema);
