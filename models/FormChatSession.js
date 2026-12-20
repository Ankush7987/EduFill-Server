'use strict';

const mongoose = require('mongoose');

const PROGRESS_STAGES = [
  'assigned',
  'filling_details',
  'docs_uploading',
  'otp_verification',
  'submitted',
];

const formChatMessageSchema = new mongoose.Schema(
  {
    msgId: { type: String, required: true },
    senderRole: { type: String, enum: ['student', 'agent', 'admin', 'system'], required: true },
    senderUid: { type: String, default: '' },
    senderName: { type: String, default: '', maxlength: 120 },
    kind: { type: String, enum: ['text', 'otp', 'image', 'stage'], default: 'text' },
    text: { type: String, default: '', maxlength: 1500 },
    otpEncrypted: {
      iv: { type: String, default: '' },
      tag: { type: String, default: '' },
      cipher: { type: String, default: '' },
    },
    otpLabel: { type: String, default: '', maxlength: 80 },
    otpMasked: { type: String, default: '', maxlength: 40 },
    otpExpiresAt: { type: Date, default: null },
    otpConsumedAt: { type: Date, default: null },
    imageDataUrl: { type: String, default: '' },
    imageCaption: { type: String, default: '', maxlength: 200 },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const formChatSessionSchema = new mongoose.Schema(
  {
    bookingId: { type: String, required: true, unique: true, index: true, trim: true },
    bookingCollection: { type: String, default: 'LiveRequest', trim: true },
    studentUid: { type: String, default: '', index: true },
    assignedAgentId: { type: String, default: '', index: true },
    examTitle: { type: String, default: '' },
    progressStage: {
      type: String,
      enum: PROGRESS_STAGES,
      default: 'assigned',
    },
    progressNote: {
      type: String,
      default: 'Expert assigned and reviewing your details & documents.',
      maxlength: 300,
    },
    progressUpdatedAt: { type: Date, default: Date.now },
    messages: {
      type: [formChatMessageSchema],
      default: [],
    },
  },
  { timestamps: true }
);

const FormChatSession = mongoose.model('FormChatSession', formChatSessionSchema);
FormChatSession.PROGRESS_STAGES = PROGRESS_STAGES;

module.exports = FormChatSession;
