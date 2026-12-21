'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { normalizeIndianMobile, validateIndianMobile } = require('../utils/phoneValidator');

// 1. Pure validator unit checks
assert.equal(normalizeIndianMobile('9876543210'), '9876543210');
assert.equal(normalizeIndianMobile('+91 98260 12345'), '9826012345');
assert.equal(normalizeIndianMobile('09826012345'), '9826012345');
assert.equal(normalizeIndianMobile('9876543210123'), '');

assert.equal(validateIndianMobile('9999999999').valid, false);
assert.equal(validateIndianMobile('8888888888').valid, false);
assert.equal(validateIndianMobile('9888888888').valid, false);
assert.equal(validateIndianMobile('9876543210').valid, false);
assert.equal(validateIndianMobile('1234567890').valid, false);
assert.equal(validateIndianMobile('5123456789').valid, false);
assert.equal(validateIndianMobile('98260').valid, false);
assert.equal(validateIndianMobile('9826012345').valid, true);
assert.equal(validateIndianMobile('+91 7415098765').valid, true);

// 2. Route integration checks (/validate-phone & /claim-phone)
const registeredPhones = [];
const firestoreCollections = {
  Users: new Map([
    ['legacy-uid-1', { uid: 'legacy-uid-1', phone: '9826099887', email: 'legacy@gmail.com' }],
  ]),
  users: new Map(),
};

const tokens = {
  'token-u1': { uid: 'uid-1', email: 'student1@gmail.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } },
  'token-u2': { uid: 'uid-2', email: 'student2@gmail.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } },
  'token-u3-unverified': { uid: 'uid-3', email: 'student3@gmail.com', email_verified: false, firebase: { sign_in_provider: 'password' } },
  'token-legacy': { uid: 'legacy-uid-1', email: 'legacy@gmail.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } },
  'token-tempmail': { uid: 'uid-temp', email: 'bad@mailinator.com', email_verified: false, firebase: { sign_in_provider: 'password' } },
};

const fakeAdmin = {
  apps: [{}],
  auth: () => ({
    verifyIdToken: async (tok) => {
      if (!tokens[tok]) throw new Error('bad token');
      return tokens[tok];
    },
  }),
  firestore: () => ({
    collection: (col) => ({
      where: (field, op, vals) => ({
        limit: () => ({
          get: async () => {
            const list = [];
            const store = firestoreCollections[col] || new Map();
            for (const [id, data] of store.entries()) {
              if (op === 'in' && Array.isArray(vals) && vals.includes(data[field])) {
                list.push({ id, data: () => data });
              }
            }
            return { empty: list.length === 0, docs: list };
          },
        }),
      }),
    }),
  }),
};

const fakeRegisteredPhone = {
  findOne: (query) => ({
    lean: async () => registeredPhones.find((d) => d.phone === query.phone) || null,
  }),
  deleteOne: async (query) => {
    const idx = registeredPhones.findIndex((d) => d._id === query._id);
    if (idx !== -1) registeredPhones.splice(idx, 1);
  },
  findOneAndUpdate: async (filter, update) => {
    const payload = update.$set;
    const conflict = registeredPhones.find((d) => d.phone === payload.phone && d.uid !== filter.uid);
    if (conflict) {
      const err = new Error('dup');
      err.code = 11000;
      throw err;
    }
    const idx = registeredPhones.findIndex((d) => d.uid === filter.uid);
    if (idx === -1) {
      const doc = { _id: `id_${registeredPhones.length + 1}`, ...payload };
      registeredPhones.push(doc);
      return doc;
    }
    registeredPhones[idx] = { ...registeredPhones[idx], ...payload };
    return registeredPhones[idx];
  },
};

require.cache[require.resolve('firebase-admin')] = { exports: fakeAdmin };
require.cache[require.resolve('mongoose')] = { exports: { connection: { readyState: 1 } } };
require.cache[require.resolve('../models/RegisteredPhone')] = { exports: fakeRegisteredPhone };

const authCheckRoutes = require('../routes/authCheckRoutes');

function reqJson(app, path, body, token) {
  return new Promise((resolve, reject) => {
    const req = {
      url: path,
      originalUrl: path,
      method: 'POST',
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
      send(payload) {
        resolve({ status: this.statusCode, data: typeof payload === 'string' ? JSON.parse(payload) : payload });
        return this;
      },
      end(payload) {
        if (payload) {
          resolve({ status: this.statusCode, data: typeof payload === 'string' ? JSON.parse(payload) : payload });
        }
      },
    };
    app.handle(req, res, reject);
  });
}

(async () => {
  const app = express();
  app.use('/api/auth', authCheckRoutes);

  // Reject dummy/fake phone
  let r = await reqJson(app, '/api/auth/validate-phone', { phone: '9999999999' });
  assert.equal(r.status, 400);
  assert.equal(r.data.valid, false);

  // Reject legacy Firestore phone for another user
  r = await reqJson(app, '/api/auth/validate-phone', { phone: '9826099887' });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'PHONE_ALREADY_IN_USE');

  // Allow legacy owner with their own token
  r = await reqJson(app, '/api/auth/validate-phone', { phone: '9826099887' }, 'token-legacy');
  assert.equal(r.status, 200);
  assert.equal(r.data.valid, true);

  // Claim phone for uid-1
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826012345' }, 'token-u1');
  assert.equal(r.status, 200);
  assert.equal(r.data.normalizedPhone, '9826012345');

  // Reject duplicate phone for uid-2 on both validate & claim
  r = await reqJson(app, '/api/auth/validate-phone', { phone: '9826012345' }, 'token-u2');
  assert.equal(r.status, 409);
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826012345' }, 'token-u2');
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'PHONE_ALREADY_IN_USE');

  // Same user updating to their own same number succeeds
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826012345' }, 'token-u1');
  assert.equal(r.status, 200);

  // uid-1 changes to a fresh number -> frees old number 9826012345 cleanly
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826054321' }, 'token-u1');
  assert.equal(r.status, 200);

  // Now uid-2 can claim the released number 9826012345
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826012345' }, 'token-u2');
  assert.equal(r.status, 200);

  // Temp-mail user blocked from claiming
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826077777' }, 'token-tempmail');
  assert.equal(r.status, 403);

  // Unverified password signup gets temporary hold; expired unverified hold can be reclaimed by real user
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826066666' }, 'token-u3-unverified');
  assert.equal(r.status, 200);
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826066666' }, 'token-u2');
  assert.equal(r.status, 409);
  const heldDoc = registeredPhones.find((d) => d.phone === '9826066666');
  heldDoc.pendingUntil = new Date(Date.now() - 1000);
  r = await reqJson(app, '/api/auth/claim-phone', { phone: '9826066666' }, 'token-u2');
  assert.equal(r.status, 200);

  console.log('ALL PHONE VALIDATION TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
