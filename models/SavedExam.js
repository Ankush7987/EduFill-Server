'use strict';

const mongoose = require('mongoose');

const savedExamSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true, index: true },
    examId: { type: mongoose.Schema.Types.ObjectId, ref: 'Exam', required: true, index: true },
  },
  { timestamps: true }
);

savedExamSchema.index({ userId: 1, examId: 1 }, { unique: true });

module.exports = mongoose.model('SavedExam', savedExamSchema);
