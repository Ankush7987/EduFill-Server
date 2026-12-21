'use strict';

const express = require('express');
const admin = require('firebase-admin');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { validateEmailWithDns, isDisposableEmailSync } = require('../utils/emailValidator');
const { validateIndianMobile, phoneLookupVariants } = require('../utils/phoneValidator');
const { optionalUserAuth } = require('../middleware/firebaseAuth');
const RegisteredPhone = require('../models/RegisteredPhone');

const router = express.Router();

const emailCheckLimiter = rateLimit({
  windowMs: 5 * 60_000,
  max: Number(process.env.EMAIL_CHECK_RATE_LIMIT || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    valid: false,
    success: false,
    message: 'Too many email validation attempts. Please wait a minute.',
  },
});

const phoneCheckLimiter = rateLimit({
  windowMs: 5 * 60_000,
  max: Number(process.env.PHONE_CHECK_RATE_LIMIT || 40),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    valid: false,
    success: false,
    message: 'Too many mobile number checks. Please wait a minute.',
  },
});

const PHONE_TAKEN_MESSAGE =
  'This mobile number is already registered with another account. Please use a different mobile number.';
const PENDING_HOLD_MS = 15 * 60_000;

async function findFirestorePhoneOwner(cleanPhone) {
  if (!admin.apps?.length) return null;
  try {
    const db = admin.firestore();
    const variants = phoneLookupVariants(cleanPhone);
    for (const colName of ['Users', 'users']) {
      const snap = await db
        .collection(colName)
        .where('phone', 'in', variants)
        .limit(3)
        .get();
      if (!snap.empty) {
        const firstDoc = snap.docs[0];
        return firstDoc.id || firstDoc.data()?.uid || null;
      }
    }
  } catch (_) {
    // Non-fatal fallback
  }
  return null;
}

async function findPhoneOwnerUid(cleanPhone) {
  const now = new Date();
  if (mongoose.connection.readyState === 1) {
    const reg = await RegisteredPhone.findOne({ phone: cleanPhone }).lean();
    if (reg) {
      const activeHold = reg.verified === true || (reg.pendingUntil && new Date(reg.pendingUntil) > now);
      if (activeHold) return reg.uid;
    }
  }
  return findFirestorePhoneOwner(cleanPhone);
}

router.post('/validate-email', emailCheckLimiter, async (req, res) => {
  try {
    const rawEmail = String(req.body?.email || '').trim();
    const result = await validateEmailWithDns(rawEmail);

    if (!result.valid) {
      return res.status(400).json({
        success: false,
        valid: false,
        code: result.code,
        message: result.message,
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      code: 'OK',
      normalizedEmail: result.normalizedEmail,
      domain: result.domain,
    });
  } catch {
    return res.status(500).json({
      success: false,
      valid: false,
      message: 'Unable to validate email right now.',
    });
  }
});

router.post('/validate-phone', phoneCheckLimiter, optionalUserAuth, async (req, res) => {
  try {
    const result = validateIndianMobile(req.body?.phone);
    if (!result.valid) {
      return res.status(400).json({
        success: false,
        valid: false,
        code: result.code,
        message: result.message,
      });
    }

    const callerUid = req.user?.uid ? String(req.user.uid) : '';
    const ownerUid = await findPhoneOwnerUid(result.normalizedPhone);
    if (ownerUid && ownerUid !== callerUid) {
      return res.status(409).json({
        success: false,
        valid: false,
        code: 'PHONE_ALREADY_IN_USE',
        message: PHONE_TAKEN_MESSAGE,
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      code: 'OK',
      normalizedPhone: result.normalizedPhone,
    });
  } catch {
    return res.status(500).json({
      success: false,
      valid: false,
      message: 'Unable to validate mobile number right now.',
    });
  }
});

router.post('/claim-phone', phoneCheckLimiter, async (req, res) => {
  try {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ success: false, valid: false, message: 'Authentication required.' });
    }
    if (!admin.apps?.length) {
      return res.status(503).json({ success: false, valid: false, message: 'Authentication service is unavailable.' });
    }

    let decoded;
    try {
      decoded = await admin.auth().verifyIdToken(token, true);
    } catch {
      return res.status(401).json({ success: false, valid: false, message: 'Invalid or expired session.' });
    }

    if (decoded.email && isDisposableEmailSync(decoded.email)) {
      return res.status(403).json({
        success: false,
        valid: false,
        code: 'DISPOSABLE_EMAIL_BLOCKED',
        message: 'Temporary or disposable email addresses are not allowed.',
      });
    }

    const result = validateIndianMobile(req.body?.phone);
    if (!result.valid) {
      return res.status(400).json({
        success: false,
        valid: false,
        code: result.code,
        message: result.message,
      });
    }

    const callerUid = String(decoded.uid);
    const cleanPhone = result.normalizedPhone;
    const isVerified = Boolean(decoded.email_verified) || String(decoded?.firebase?.sign_in_provider || '') !== 'password';

    const fsOwner = await findFirestorePhoneOwner(cleanPhone);
    if (fsOwner && fsOwner !== callerUid) {
      return res.status(409).json({
        success: false,
        valid: false,
        code: 'PHONE_ALREADY_IN_USE',
        message: PHONE_TAKEN_MESSAGE,
      });
    }

    if (mongoose.connection.readyState === 1) {
      const now = new Date();
      const existing = await RegisteredPhone.findOne({ phone: cleanPhone }).lean();
      if (existing && existing.uid !== callerUid) {
        const activeHold =
          existing.verified === true || (existing.pendingUntil && new Date(existing.pendingUntil) > now);
        if (activeHold) {
          return res.status(409).json({
            success: false,
            valid: false,
            code: 'PHONE_ALREADY_IN_USE',
            message: PHONE_TAKEN_MESSAGE,
          });
        }
        // Expired unverified hold from abandoned signup: clean it up before claiming
        await RegisteredPhone.deleteOne({ _id: existing._id });
      }

      const pendingUntil = isVerified ? null : new Date(Date.now() + PENDING_HOLD_MS);
      await RegisteredPhone.findOneAndUpdate(
        { uid: callerUid },
        {
          $set: {
            phone: cleanPhone,
            uid: callerUid,
            email: String(decoded.email || '').trim().toLowerCase(),
            verified: isVerified,
            pendingUntil,
          },
        },
        { upsert: true, new: true }
      );
    }

    return res.status(200).json({
      success: true,
      valid: true,
      code: 'OK',
      normalizedPhone: cleanPhone,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        valid: false,
        code: 'PHONE_ALREADY_IN_USE',
        message: PHONE_TAKEN_MESSAGE,
      });
    }
    return res.status(500).json({
      success: false,
      valid: false,
      message: 'Unable to save mobile number right now.',
    });
  }
});

module.exports = router;
module.exports._internals = {
  findFirestorePhoneOwner,
  findPhoneOwnerUid,
  PHONE_TAKEN_MESSAGE,
};
