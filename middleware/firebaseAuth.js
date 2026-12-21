'use strict';

const admin = require('firebase-admin');
const { isDisposableEmailSync } = require('../utils/emailValidator');

const splitList = (value) => new Set(
  String(value || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
);

const isProduction = () => process.env.NODE_ENV === 'production';

const DEFAULT_ADMIN_EMAILS = [
  'admin@edufill.com',
  'officialankush84ya@gmail.com',
  'ankushchaurasiya8@gmail.com',
];

const configuredAdmins = () =>
  new Set([...DEFAULT_ADMIN_EMAILS, ...Array.from(splitList(process.env.ADMIN_EMAILS))]);
const configuredAgents = () => splitList(process.env.LIVE_AGENT_EMAILS);

async function hydrateFirestoreRoles(decoded = {}) {
  if (
    process.env.NODE_ENV === 'test' ||
    !decoded?.uid ||
    !admin.apps?.length ||
    (isAdmin(decoded) && isAgent(decoded))
  ) {
    return decoded;
  }

  try {
    const db = admin.firestore();
    const uid = String(decoded.uid);
    const email = String(decoded.email || '').trim().toLowerCase();

    const [webUserDoc, appUserDoc] = await Promise.all([
      db.collection('Users').doc(uid).get().catch(() => null),
      db.collection('users').doc(uid).get().catch(() => null),
    ]);

    const roleValues = [
      webUserDoc?.exists ? webUserDoc.data()?.role : '',
      appUserDoc?.exists ? appUserDoc.data()?.role : '',
    ]
      .map((r) => String(r || '').trim().toLowerCase())
      .filter(Boolean);

    if (roleValues.includes('admin')) {
      decoded.admin = true;
      decoded.agent = true;
      return decoded;
    }

    if (roleValues.some((r) => ['agent', 'staff', 'expert'].includes(r))) {
      decoded.agent = true;
      return decoded;
    }

    if (email && decoded.email_verified === true && !isAgent(decoded)) {
      const empSnap = await db
        .collection('Employees')
        .where('email', '==', email)
        .limit(1)
        .get()
        .catch(() => null);
      if (empSnap && !empSnap.empty) {
        const emp = empSnap.docs[0].data() || {};
        if (emp.active !== false) {
          decoded.agent = true;
        }
      }
    }
  } catch (_) {
    // Non-fatal: token claims and env lists still govern auth
  }
  return decoded;
}

function isUnverifiedPasswordAccount(decoded = {}) {
  const provider = String(decoded?.firebase?.sign_in_provider || '').toLowerCase();
  return provider === 'password' && decoded.email_verified !== true;
}

function readBearerToken(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function hasClaim(decoded, roles) {
  const requested = new Set(roles);
  const values = [
    decoded.role,
    decoded.userRole,
    ...(Array.isArray(decoded.roles) ? decoded.roles : []),
  ].map((value) => String(value || '').toLowerCase());

  return values.some((value) => requested.has(value));
}

function isAdmin(decoded = {}) {
  const email = String(decoded.email || '').toLowerCase();
  const emailAllowed = Boolean(email && decoded.email_verified === true && configuredAdmins().has(email));
  return decoded.admin === true || hasClaim(decoded, ['admin']) || emailAllowed;
}

function isAgent(decoded = {}) {
  const email = String(decoded.email || '').toLowerCase();
  const emailAllowed = Boolean(email && decoded.email_verified === true && configuredAgents().has(email));
  return (
    isAdmin(decoded) ||
    decoded.agent === true ||
    decoded.staff === true ||
    hasClaim(decoded, ['agent', 'expert', 'staff']) ||
    emailAllowed
  );
}

async function firebaseAuth(req, res, next) {
  const token = readBearerToken(req);

  if (!token) {
    return res.status(401).json({ success: false, message: 'Firebase ID token required.' });
  }

  if (!admin.apps?.length) {
    return res.status(503).json({ success: false, message: 'Authentication service is unavailable.' });
  }

  try {
    const decoded = await admin.auth().verifyIdToken(token, true);
    if (isUnverifiedPasswordAccount(decoded)) {
      return res.status(403).json({
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email address before continuing.',
      });
    }
    if (decoded.email && isDisposableEmailSync(decoded.email)) {
      return res.status(403).json({
        success: false,
        code: 'DISPOSABLE_EMAIL_BLOCKED',
        message: 'Temporary or disposable email addresses are not allowed. Please sign up with a real email address.',
      });
    }
    await hydrateFirestoreRoles(decoded);
    req.auth = decoded;
    req.user = decoded;
    req.student = decoded;
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, message: 'Invalid or expired Firebase token.' });
  }
}

async function optionalUserAuth(req, res, next) {
  const token = readBearerToken(req);
  if (!token || !admin.apps?.length) {
    req.user = null;
    req.auth = null;
    return next();
  }

  try {
    const decoded = await admin.auth().verifyIdToken(token, true);
    if (isUnverifiedPasswordAccount(decoded)) {
      req.user = null;
      req.auth = null;
      req.student = null;
      return next();
    }
    await hydrateFirestoreRoles(decoded);
    req.auth = decoded;
    req.user = decoded;
    req.student = decoded;
  } catch (_) {
    req.user = null;
    req.auth = null;
  }
  return next();
}

const requireUserAuth = firebaseAuth;

function requireAdmin(req, res, next) {
  if (!req.auth) return res.status(401).json({ success: false, message: 'Authentication required.' });
  if (!isAdmin(req.auth)) return res.status(403).json({ success: false, message: 'Administrator access required.' });
  return next();
}

function requireAgent(req, res, next) {
  if (!req.auth) return res.status(401).json({ success: false, message: 'Authentication required.' });
  if (!isAgent(req.auth)) return res.status(403).json({ success: false, message: 'Agent access required.' });
  if (!isAdmin(req.auth) && String(req.auth.uid || '').startsWith('agent_') && req.auth.mfaVerified !== true) {
    return res.status(403).json({
      success: false,
      code: 'AGENT_OTP_REQUIRED',
      message: 'Email OTP verification required. Please log in again with your Email OTP.',
    });
  }
  return next();
}

function requireInternalKey(req, res, next) {
  const expected = String(process.env.INTERNAL_API_KEY || '');
  const received = String(req.headers['x-internal-api-key'] || '');

  if (!expected) {
    return res.status(503).json({ success: false, message: 'Internal bridge is not configured.' });
  }

  if (received.length !== expected.length || !received || !require('crypto').timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
    return res.status(401).json({ success: false, message: 'Internal API key required.' });
  }

  return next();
}

module.exports = {
  firebaseAuth,
  requireUserAuth,
  optionalUserAuth,
  requireAdmin,
  requireAgent,
  requireInternalKey,
  isAdmin,
  isAgent,
  isUnverifiedPasswordAccount,
};
