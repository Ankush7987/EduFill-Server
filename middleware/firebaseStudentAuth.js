const { allowInsecureDevelopment } = require('./firebaseAuth');

function decodeJwtPayloadUnsafe(token = '') {
  try {
    const parts = String(token).split('.');
    if (parts.length < 2) return {};
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) || {};
  } catch (_) {
    return {};
  }
}

function fallbackStudent(req, token = '') {
  const decoded = decodeJwtPayloadUnsafe(token);
  return {
    uid:
      req.headers['x-user-id'] ||
      req.body?.userId ||
      req.body?.firebaseUserId ||
      req.query?.userId ||
      decoded.user_id ||
      decoded.sub ||
      'dev-student',
    email:
      req.headers['x-user-email'] ||
      req.body?.userEmail ||
      req.body?.email ||
      decoded.email ||
      '',
  };
}

function firebaseStudentAuth(req, res, next) {
  return allowInsecureDevelopment(req, res, next);
}

module.exports = firebaseStudentAuth;
