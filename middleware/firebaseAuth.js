'use strict';

const admin = require('firebase-admin');

const splitList = (value) => new Set(
  String(value || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
);

const isProduction = () => process.env.NODE_ENV === 'production';

const configuredAdmins = () => splitList(process.env.ADMIN_EMAILS);
const configuredAgents = () => splitList(process.env.LIVE_AGENT_EMAILS);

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
  return decoded.admin === true || hasClaim(decoded, ['admin']) || configuredAdmins().has(email);
}

function isAgent(decoded = {}) {
  const email = String(decoded.email || '').toLowerCase();
  return isAdmin(decoded) || decoded.agent === true || hasClaim(decoded, ['agent', 'expert', 'staff']) || configuredAgents().has(email);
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

function allowInsecureDevelopment(req, res, next) {
  if (isProduction() || process.env.ALLOW_INSECURE_DEV_AUTH !== 'true') {
    return firebaseAuth(req, res, next);
  }

  req.auth = {
    uid: String(req.headers['x-user-id'] || req.body?.userId || req.query?.userId || 'dev-user'),
    email: String(req.headers['x-user-email'] || req.body?.email || 'dev@example.test'),
    admin: req.headers['x-dev-role'] === 'admin',
    agent: req.headers['x-dev-role'] === 'agent',
  };
  req.student = req.auth;
  return next();
}

module.exports = {
  firebaseAuth,
  requireUserAuth,
  optionalUserAuth,
  allowInsecureDevelopment,
  requireAdmin,
  requireAgent,
  requireInternalKey,
  isAdmin,
  isAgent,
};
