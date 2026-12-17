'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const { isAdmin, isUnverifiedPasswordAccount } = require('./firebaseAuth');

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
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies admin access via:
 * 1) Optional static ADMIN_PANEL_TOKEN / BLOG_ADMIN_TOKEN Bearer token, OR
 * 2) Firebase ID Token with custom claim / allowlisted email / Firestore Users(s).role === 'admin'.
 */
async function verifyAdminAccess(req, res, next) {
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

    if (isAdmin(decoded) || (email && ADMIN_EMAILS.has(email))) {
      req.auth = decoded;
      req.adminUser = decoded;
      return next();
    }

    const db = req.app.locals.firestore || admin.firestore();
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
    req.adminUser = decoded;
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, message: 'Invalid or expired admin session.' });
  }
}

module.exports = { verifyAdminAccess };
