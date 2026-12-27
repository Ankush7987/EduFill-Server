'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const { isAdmin, isUnverifiedPasswordAccount } = require('./firebaseAuth');
const { adminAuthFailureLimiter, adminRouteLimiter } = require('./securityMiddleware');

const ADMIN_EMAILS = new Set([
  'admin@edufill.com',
  'officialankush84ya@gmail.com',
  'ankushchaurasiya8@gmail.com',
  ...String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
]);

function readBearerToken(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/**
 * Core admin verifier:
 * Verifies a revocation-checked, email-verified Firebase Admin ID Token
 * with verified admin custom claim or allowlisted admin email.
 * Static bearer tokens and client-writable Users/{uid}.role fields are rejected.
 */
async function verifyAdminCore(req, res, next) {
  const token = readBearerToken(req);
  if (!token) {
    return res.status(401).json({ success: false, message: 'Admin authentication token required.' });
  }

  if (!admin.apps?.length) {
    return res.status(503).json({ success: false, message: 'Authentication service is unavailable.' });
  }

  try {
    const decoded = await admin.auth().verifyIdToken(token, true);
    if (isUnverifiedPasswordAccount(decoded)) {
      return res.status(403).json({ success: false, message: 'Email verification is required for admin access.' });
    }
    const email = String(decoded.email || '').toLowerCase();
    const emailVerifiedAllowlisted = Boolean(
      email && decoded.email_verified === true && ADMIN_EMAILS.has(email)
    );

    if (!isAdmin(decoded) && !emailVerifiedAllowlisted) {
      return res.status(403).json({ success: false, message: 'Administrator privileges required.' });
    }

    req.auth = decoded;
    req.user = decoded;
    req.adminUser = decoded;
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, message: 'Invalid or expired admin session.' });
  }
}

/**
 * Wraps verifyAdminCore with brute-force failure throttling and admin rate limiting.
 */
function verifyAdminAccess(req, res, next) {
  return adminAuthFailureLimiter(req, res, (err1) => {
    if (err1) return next(err1);
    return adminRouteLimiter(req, res, (err2) => {
      if (err2) return next(err2);
      return verifyAdminCore(req, res, next);
    });
  });
}

module.exports = { verifyAdminAccess };
