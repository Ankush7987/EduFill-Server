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

function timingSafeMatch(a, b) {
  if (!a || !b) return false;
  const strA = String(a);
  const strB = String(b);
  const bufB = Buffer.from(strB);
  const paddedA = Buffer.alloc(bufB.length);
  Buffer.from(strA).copy(paddedA);
  const lenMatch = strA.length === strB.length;
  const valMatch = crypto.timingSafeEqual(paddedA, bufB);
  return lenMatch && valMatch;
}

/**
 * Core admin verifier:
 * 1) Optional static ADMIN_PANEL_TOKEN / BLOG_ADMIN_TOKEN Bearer token (constant-time match), OR
 * 2) Firebase ID Token (revocation-checked, email-verified) with admin claim / allowlist / Firestore role.
 */
async function verifyAdminCore(req, res, next) {
  const token = readBearerToken(req);
  if (!token) {
    return res.status(401).json({ success: false, message: 'Admin authentication token required.' });
  }

  const staticAdminToken = String(
    process.env.ADMIN_PANEL_TOKEN || process.env.BLOG_ADMIN_TOKEN || ''
  ).trim();

  if (staticAdminToken && timingSafeMatch(token, staticAdminToken)) {
    req.adminUser = { uid: 'static-admin-token', role: 'admin' };
    return next();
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

    if (isAdmin(decoded) || emailVerifiedAllowlisted) {
      req.auth = decoded;
      req.user = decoded;
      req.adminUser = decoded;
      return next();
    }

    const db = req.app?.locals?.firestore || admin.firestore();
    const [webUserDoc, appUserDoc] = await Promise.all([
      db.collection('Users').doc(decoded.uid).get().catch(() => null),
      db.collection('users').doc(decoded.uid).get().catch(() => null),
    ]);

    const isRoleAdmin =
      (webUserDoc?.exists && String(webUserDoc.data()?.role || '').toLowerCase() === 'admin') ||
      (appUserDoc?.exists && String(appUserDoc.data()?.role || '').toLowerCase() === 'admin');

    if (!isRoleAdmin) {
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
