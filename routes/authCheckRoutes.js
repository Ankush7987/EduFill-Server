'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { validateEmailWithDns } = require('../utils/emailValidator');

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

module.exports = router;
