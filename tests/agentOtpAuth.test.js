'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { hashSecret } = require('../utils/passwordHash');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-agent-otp-jwt-secret';

const employees = new Map();
const otpChallenges = [];
const liveAgents = [];
const sentEmails = [];

let empSeq = 1;

const fakeAdmin = {
  apps: [{}],
  firestore: {
    FieldValue: {
      serverTimestamp: () => 'SERVER_TS',
      delete: () => '__DELETE__',
    },
  },
  auth: () => ({
    verifyIdToken: async (tok) => {
      if (tok === 'admin-tok') {
        return { uid: 'admin-1', email: 'admin@edufill.com', email_verified: true, admin: true };
      }
      if (tok === 'legacy-agent-no-mfa') {
        return { uid: 'agent_emp_legacy', agent: true, staff: true, role: 'agent', employeeId: 'emp_legacy' };
      }
      if (tok === 'mfa-verified-agent') {
        return {
          uid: 'agent_emp_legacy',
          email: 'legacy.agent@gmail.com',
          email_verified: true,
          agent: true,
          staff: true,
          role: 'agent',
          employeeId: 'emp_legacy',
          mfaVerified: true,
        };
      }
      throw new Error('bad token');
    },
    createCustomToken: async (uid, claims) => `custom_${uid}_${claims.employeeId}`,
  }),
};
// Ensure admin.firestore() works as a function AND admin.firestore.FieldValue exists
const firestoreDb = {
  collection: (col) => ({
    get: async () => {
      if (col !== 'Employees') return { docs: [] };
      const docs = [];
      for (const [id, data] of employees.entries()) {
        docs.push({ id, data: () => ({ ...data }) });
      }
      return { docs };
    },
    add: async (payload) => {
      const id = `emp_${empSeq++}`;
      employees.set(id, { ...payload });
      return { id };
    },
    doc: (id) => ({
      get: async () => {
        if (col !== 'Employees' || !employees.has(id)) return { exists: false };
        return { exists: true, id, data: () => ({ ...employees.get(id) }) };
      },
      set: async (patch) => {
        const cur = employees.get(id) || {};
        const next = { ...cur };
        for (const [k, v] of Object.entries(patch)) {
          if (v === '__DELETE__') delete next[k];
          else next[k] = v;
        }
        employees.set(id, next);
      },
    }),
  }),
};
fakeAdmin.firestore = Object.assign(() => firestoreDb, {
  FieldValue: {
    serverTimestamp: () => 'SERVER_TS',
    delete: () => '__DELETE__',
  },
});

const fakeOtpModel = {
  create: async (doc) => {
    const row = { _id: `otp_${otpChallenges.length + 1}`, ...doc };
    otpChallenges.push(row);
    return row;
  },
  findOne: async (query) => otpChallenges.find((o) => o.challengeId === query.challengeId) || null,
  deleteOne: async (query) => {
    const idx = otpChallenges.findIndex((o) => o.challengeId === query.challengeId);
    if (idx !== -1) otpChallenges.splice(idx, 1);
  },
  updateOne: async (filter, update) => {
    const row = otpChallenges.find(
      (o) =>
        (filter._id && o._id === filter._id) ||
        (filter.challengeId && o.challengeId === filter.challengeId)
    );
    if (row && update.$set) Object.assign(row, update.$set);
  },
  findOneAndUpdate: async (filter, update) => {
    const row = otpChallenges.find(
      (o) =>
        (!filter._id || o._id === filter._id) &&
        (filter.consumed === undefined || o.consumed === filter.consumed)
    );
    if (!row) return null;
    if (update.$set) Object.assign(row, update.$set);
    return { ...row };
  },
};

const fakeLiveAgent = {
  findOne: async (query) => {
    const branches = query?.$or || [query];
    return (
      liveAgents.find((a) =>
        branches.some(
          (b) =>
            (b.employeeId && a.employeeId === b.employeeId) ||
            (b.firebaseUid && a.firebaseUid === b.firebaseUid) ||
            (b.email && a.email === b.email)
        )
      ) || null
    );
  },
  findOneAndUpdate: async (filter, update) => {
    let idx = liveAgents.findIndex((a) => a.employeeId === filter.employeeId);
    if (idx === -1) {
      const doc = { _id: `la_${liveAgents.length + 1}`, ...update.$set };
      liveAgents.push(doc);
      return doc;
    }
    liveAgents[idx] = { ...liveAgents[idx], ...update.$set };
    return liveAgents[idx];
  },
  updateOne: async () => ({}),
};

const fakeChain = (val) => ({
  select: () => fakeChain(val),
  sort: () => fakeChain(val),
  limit: () => fakeChain(val),
  lean: async () => val,
});

const realMongoose = require('mongoose');
require.cache[require.resolve('firebase-admin')] = { exports: fakeAdmin };
require.cache[require.resolve('mongoose')] = {
  exports: Object.assign(Object.create(realMongoose), {
    Schema: realMongoose.Schema,
    model: realMongoose.model.bind(realMongoose),
    models: realMongoose.models,
    connection: { readyState: 1 },
  }),
};
require.cache[require.resolve('../models/AgentLoginOtp')] = { exports: fakeOtpModel };
require.cache[require.resolve('../models/LiveAgent')] = { exports: fakeLiveAgent };
require.cache[require.resolve('../models/LiveRequest')] = {
  exports: {
    STATUS: {
      SEARCHING: 'Searching',
      OFFERED: 'Offered',
      ACCEPTED: 'Accepted',
      IN_PROGRESS: 'In Progress',
      COMPLETED: 'Completed',
      CANCELLED: 'Cancelled',
    },
    find: () => fakeChain([]),
  },
};
require.cache[require.resolve('../models/LiveOffer')] = { exports: { find: () => fakeChain([]) } };
require.cache[require.resolve('../models/PaymentConfig')] = { exports: { findOne: () => fakeChain(null) } };
require.cache[require.resolve('../models/Exam')] = { exports: { findOne: () => fakeChain(null) } };
require.cache[require.resolve('../models/CustomPaymentRequest')] = { exports: { findOne: () => fakeChain(null) } };
const {
  formatErrorDetail,
  getEmailTransportDiagnostics,
  sendTransactionalEmail,
} = require('../utils/mailer');
assert.equal(formatErrorDetail(new AggregateError([Object.assign(new Error(''), { code: 'ETIMEDOUT' })], '')), 'ETIMEDOUT');

require.cache[require.resolve('../utils/mailer')] = {
  exports: {
    isEmailTransportConfigured: () => true,
    getEmailTransportDiagnostics: () => ({ configured: true, providers: ['brevo'], senderHint: 'no***@edufills.com' }),
    formatErrorDetail,
    sendTransactionalEmail: async (payload) => {
      sentEmails.push(payload);
      return { id: `mail_${sentEmails.length}` };
    },
  },
};

const liveConnectRoutes = require('../routes/liveConnectRoutes');

function dispatch(app, method, path, body, token) {
  return new Promise((resolve, reject) => {
    const req = {
      url: path,
      originalUrl: `/api/live${path}`,
      method,
      ip: '127.0.0.1',
      body: body || {},
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      socket: { remoteAddress: '127.0.0.1' },
      connection: { remoteAddress: '127.0.0.1' },
      get(h) { return this.headers[String(h).toLowerCase()]; },
      header(h) { return this.headers[String(h).toLowerCase()]; },
    };
    const headers = {};
    const res = {
      statusCode: 200,
      locals: {},
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      getHeader(k) { return headers[k.toLowerCase()]; },
      removeHeader(k) { delete headers[k.toLowerCase()]; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, data: payload }); return this; },
      send(payload) { resolve({ status: this.statusCode, data: payload }); return this; },
      end() {},
    };
    app.handle(req, res, reject);
  });
}

(async () => {
  const app = express();
  app.use('/', liveConnectRoutes);

  // Seed legacy employee WITHOUT email
  employees.set('emp_legacy', {
    name: 'Legacy Agent',
    pinHash: await hashSecret('4321'),
    institute: 'Online Expert (Website)',
    role: 'Form Filling (NEET/JEE)',
    active: true,
  });

  // 1. Admin create without email is rejected
  let r = await dispatch(
    app,
    'POST',
    '/admin/employees',
    { name: 'Riya Sharma', pin: '1234', institute: 'Online Expert (Website)' },
    'admin-tok'
  );
  assert.equal(r.status, 400);

  // 2. Admin create WITH valid email succeeds
  r = await dispatch(
    app,
    'POST',
    '/admin/employees',
    { name: 'Riya Sharma', email: 'riya.expert@gmail.com', pin: '1234', institute: 'Online Expert (Website)' },
    'admin-tok'
  );
  assert.equal(r.status, 200);
  assert.equal(r.data.employee.email, 'riya.expert@gmail.com');

  // 3. Legacy agent without email in Admin Panel gets AGENT_EMAIL_REQUIRED message
  r = await dispatch(app, 'POST', '/agent/login', { name: 'Legacy Agent', pin: '4321' });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'AGENT_EMAIL_REQUIRED');
  assert.equal(r.data.customToken, undefined);

  // 4. Admin adds email to legacy agent via PATCH
  r = await dispatch(
    app,
    'PATCH',
    '/admin/employees/emp_legacy',
    { email: 'legacy.agent@gmail.com' },
    'admin-tok'
  );
  assert.equal(r.status, 200);
  assert.equal(r.data.employee.email, 'legacy.agent@gmail.com');

  // 5. Mismatched email on Agent Panel login fails
  r = await dispatch(app, 'POST', '/agent/login', {
    name: 'Riya Sharma',
    email: 'wrong@gmail.com',
    pin: '1234',
  });
  assert.equal(r.status, 401);

  // 6. Correct Name + Email + PIN sends OTP & returns challengeId (NO customToken yet)
  r = await dispatch(app, 'POST', '/agent/login', {
    name: 'Riya Sharma',
    email: 'riya.expert@gmail.com',
    pin: '1234',
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.otpRequired, true);
  assert.equal(r.data.customToken, undefined);
  assert.ok(r.data.challengeId);
  assert.equal(sentEmails.length, 1);
  const otpMatch = sentEmails[0].text.match(/(\d{6})/);
  assert.ok(otpMatch);
  const realOtp = otpMatch[1];

  // 7. Wrong OTP fails
  const wrongOtp = realOtp === '111111' ? '222222' : '111111';
  r = await dispatch(app, 'POST', '/agent/verify-otp', {
    challengeId: r.data.challengeId,
    otp: wrongOtp,
  });
  assert.equal(r.status, 401);

  // 8. Resend cooldown enforced
  const challengeId = otpChallenges[0].challengeId;
  r = await dispatch(app, 'POST', '/agent/resend-otp', { challengeId });
  assert.equal(r.status, 429);

  // 9. Valid OTP unlocks Firebase Custom Token + Agent Session
  r = await dispatch(app, 'POST', '/agent/verify-otp', {
    challengeId,
    otp: realOtp,
  });
  assert.equal(r.status, 200);
  assert.ok(r.data.customToken);
  assert.equal(r.data.agent.name, 'Riya Sharma');

  // 10. Replay of same OTP fails
  r = await dispatch(app, 'POST', '/agent/verify-otp', {
    challengeId,
    otp: realOtp,
  });
  assert.equal(r.status, 400);

  // 11. Pre-2FA agent session without mfaVerified claim is rejected on /agent/me
  r = await dispatch(app, 'GET', '/agent/me', {}, 'legacy-agent-no-mfa');
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'AGENT_OTP_REQUIRED');

  // 12. Post-2FA mfaVerified session restores cleanly on /agent/me
  r = await dispatch(app, 'GET', '/agent/me', {}, 'mfa-verified-agent');
  assert.equal(r.status, 200);
  assert.equal(r.data.agent.email, 'legacy.agent@gmail.com');

  // 13. Duplicate deactivated employee with same name does not shadow active employee
  employees.set('emp_old_dup', {
    name: 'Active Duplicate',
    email: 'old@gmail.com',
    pinHash: await hashSecret('9999'),
    active: false,
  });
  employees.set('emp_new_dup', {
    name: 'Active Duplicate',
    email: 'new.active@gmail.com',
    pinHash: await hashSecret('1122'),
    active: true,
  });
  r = await dispatch(app, 'POST', '/agent/login', {
    name: 'Active Duplicate',
    email: 'new.active@gmail.com',
    pin: '1122',
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.otpRequired, true);

  // 14. Admin email diagnostics & test-email endpoints enforce admin auth and work when authorized
  r = await dispatch(app, 'GET', '/admin/email-status', {});
  assert.equal(r.status, 401);
  r = await dispatch(app, 'GET', '/admin/email-status', {}, 'admin-tok');
  assert.equal(r.status, 200);
  assert.equal(r.data.configured, true);

  r = await dispatch(app, 'POST', '/admin/test-email', { to: 'admin@edufill.com' }, 'admin-tok');
  assert.equal(r.status, 200);

  // 15. Verify real mailer.js provider diagnostics, webhook HTML guard, and provider fallback
  const origFetch = globalThis.fetch;
  const origEnv = { ...process.env };
  try {
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.BREVO_API_KEY = 'xkeysib-test-key';
    process.env.BREVO_SENDER_EMAIL = 'security@edufills.com';
    const diag = getEmailTransportDiagnostics();
    assert.equal(diag.configured, true);
    assert.deepEqual(diag.providers, ['resend', 'brevo']);
    assert.equal(diag.senderHint, 'se******@edufills.com');

    globalThis.fetch = async (url) => {
      if (String(url).includes('resend.com')) {
        return new Response(JSON.stringify({ message: 'You can only send testing emails to your own email address' }), { status: 403 });
      }
      if (String(url).includes('brevo.com')) {
        return new Response(JSON.stringify({ messageId: 'brevo_msg_1' }), { status: 201 });
      }
      return new Response('<html>Login Required</html>', { status: 200 });
    };
    const fallbackRes = await sendTransactionalEmail({
      to: 'agent@gmail.com',
      subject: 'OTP',
      text: '123456',
      html: '<p>123456</p>',
    });
    assert.equal(fallbackRes.provider, 'brevo');

    delete process.env.RESEND_API_KEY;
    delete process.env.BREVO_API_KEY;
    process.env.MAIL_WEBHOOK_URL = 'https://script.google.com/macros/s/test/exec';
    await assert.rejects(
      () => sendTransactionalEmail({ to: 'agent@gmail.com', subject: 'OTP', text: '123456' }),
      /HTML page instead of JSON/i
    );
  } finally {
    globalThis.fetch = origFetch;
    for (const k of ['RESEND_API_KEY', 'BREVO_API_KEY', 'BREVO_SENDER_EMAIL', 'MAIL_WEBHOOK_URL']) {
      if (origEnv[k] === undefined) delete process.env[k];
      else process.env[k] = origEnv[k];
    }
  }

  console.log('ALL AGENT 2FA OTP TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
