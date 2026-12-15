'use strict';

const mongoose = require('mongoose');

const EXAM_CATEGORIES = ['Entrance', 'Sarkari', 'Board', 'University', 'State'];
const DISPLAY_STATUSES = ['Open', 'Closing Soon', 'Upcoming', 'Admit Card', 'Closed'];

const importantDateSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true, maxlength: 120 },
    date: { type: String, trim: true, maxlength: 120 },
  },
  { _id: false }
);

const feeBreakdownSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true, maxlength: 120 },
    amount: { type: String, trim: true, maxlength: 120 },
  },
  { _id: false }
);

const examSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    examName: { type: String, default: '', trim: true },
    department: { type: String, required: true, trim: true },
    conductingBody: { type: String, default: '', trim: true },
    board: { type: String, default: '', trim: true },
    category: { type: String, default: 'Sarkari', trim: true },

    displayStatus: {
      type: String,
      enum: DISPLAY_STATUSES,
      default: 'Open',
      index: true,
    },
    stageStatus: {
      type: String,
      enum: ['', ...DISPLAY_STATUSES],
      default: '',
    },
    status: {
      type: String,
      enum: ['Active', 'Expired'],
      default: 'Active',
    },

    // Descriptions & Overview
    shortInfo: { type: String, default: '' },
    shortDescription: { type: String, default: '' },
    overview: { type: String, default: '' },
    description: { type: String, default: '' },
    notificationNumber: { type: String, default: '' },

    // Dates
    postDate: { type: Date, default: null },
    notificationDate: { type: String, default: '' },
    startDate: { type: Date, default: null },
    applicationStartDate: { type: String, default: '' },
    lastDate: { type: Date, default: null },
    payFeeLastDate: { type: Date, default: null },
    feeLastDate: { type: String, default: '' },
    correctionWindow: { type: String, default: '', trim: true },
    admitCardDate: { type: String, default: '', trim: true },
    examDate: { type: String, default: '', trim: true },
    importantDates: { type: [importantDateSchema], default: [] },

    // Eligibility & Age
    qualification: { type: String, default: '' },
    eligibility: { type: String, default: '' },
    minMarksOrStream: { type: String, default: '', trim: true },
    ageLimit: { type: String, default: '' },
    ageRelaxation: { type: String, default: '', trim: true },

    // Fees
    fees: { type: String, default: '', trim: true },
    applicationFee: { type: String, default: '' },
    feeBreakdown: { type: [feeBreakdownSchema], default: [] },
    paymentMode: { type: String, default: '' },

    // Vacancy, Pattern, Syllabus & Docs (Mixed allows reading legacy string or structured array cleanly)
    vacancy: { type: String, default: '', trim: true },
    totalVacancies: { type: String, default: '' },
    seats: { type: String, default: '', trim: true },
    selectionProcess: { type: mongoose.Schema.Types.Mixed, default: [] },
    examPattern: { type: mongoose.Schema.Types.Mixed, default: [] },
    syllabusHighlights: { type: [String], default: [] },
    documentsRequired: { type: [String], default: [] },
    keyInstructions: { type: [String], default: [] },
    howToApply: { type: String, default: '' },
    importantInstructions: { type: String, default: '' },

    // Official Links
    officialUrl: { type: String, default: '', trim: true },
    officialLink: { type: String, default: '' },
    applyOnlineLink: { type: String, default: '' },
    notificationLink: { type: String, default: '' },
    syllabusLink: { type: String, default: '' },
    officialWebsite: { type: String, default: '' },
    officialSourceDomain: { type: String, default: '', trim: true, lowercase: true },

    // SEO Fields
    seoTitle: { type: String, default: '' },
    metaDescription: { type: String, default: '' },
    keywords: { type: String, default: '' },
    slug: {
      type: String,
      trim: true,
      lowercase: true,
      unique: true,
      sparse: true,
    },
    ogImage: { type: String, default: '' },
    canonicalUrl: { type: String, default: '' },
    robots: { type: String, default: 'index, follow' },
    structuredData: { type: Object, default: {} },

    isFeatured: { type: Boolean, default: false, index: true },
    isPublished: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

examSchema.index({ isPublished: 1, status: 1, isFeatured: -1, lastDate: -1 });
examSchema.index({ status: 1, lastDate: -1 });
examSchema.index({ category: 1, status: 1 });
examSchema.index({
  title: 'text',
  conductingBody: 'text',
  department: 'text',
  keywords: 'text',
  shortInfo: 'text',
});

// Keep existing TTL index (3 days after lastDate) untouched
examSchema.index({ lastDate: 1 }, { expireAfterSeconds: 259200 });

module.exports = mongoose.model('Exam', examSchema);
module.exports.EXAM_CATEGORIES = EXAM_CATEGORIES;
module.exports.DISPLAY_STATUSES = DISPLAY_STATUSES;
