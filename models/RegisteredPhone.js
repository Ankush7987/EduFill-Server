'use strict';

const mongoose = require('mongoose');

const registeredPhoneSchema = new mongoose.Schema(
  {
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    uid: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
    },
    verified: {
      type: Boolean,
      default: false,
    },
    pendingUntil: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

module.exports =
  mongoose.models.RegisteredPhone || mongoose.model('RegisteredPhone', registeredPhoneSchema);
