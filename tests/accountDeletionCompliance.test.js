'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';

const deletedRefs = {
  firestoreDeleted: [],
  firestoreCreated: [],
  authDeleted: [],
  mongoDeleted: [],
  mongoUpdated: [],
};

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  auth() {
    return {
      async verifyIdToken(token) {
        if (token === 'stu-tok') {
          return {
            uid: 'uid-stu-delete-1',
            email: 'student@example.com',
            email_verified: true,
            firebase: { sign_in_provider: 'password' },
          };
        }
        throw new Error('Unauthorized');
      },
      async deleteUser(uid) {
        deletedRefs.authDeleted.push(uid);
      },
    };
  },
  firestore() {
    return {
      collection(col) {
        return {
          doc(id) {
            return {
              async delete() {
                deletedRefs.firestoreDeleted.push(`${col}/${id}`);
              },
              async set(data) {
                deletedRefs.firestoreCreated.push({ path: `${col}/${id}`, data });
              },
            };
          },
        };
      },
    };
  },
};

const backendDir = path.resolve(__dirname, '..');
require.cache[require.resolve('firebase-admin')] = { exports: firebaseAdminMock };
require.cache[path.join(backendDir, 'models', 'RegisteredPhone.js')] = {
  exports: {
    async deleteMany(q) {
      deletedRefs.mongoDeleted.push({ model: 'RegisteredPhone', q });
    },
  },
};
require.cache[path.join(backendDir, 'models', 'SavedExam.js')] = {
  exports: {
    async deleteMany(q) {
      deletedRefs.mongoDeleted.push({ model: 'SavedExam', q });
    },
  },
};
require.cache[path.join(backendDir, 'models', 'SavedResult.js')] = {
  exports: {
    async deleteMany(q) {
      deletedRefs.mongoDeleted.push({ model: 'SavedResult', q });
    },
  },
};
require.cache[path.join(backendDir, 'models', 'UserActivityDay.js')] = {
  exports: {
    async deleteMany(q) {
      deletedRefs.mongoDeleted.push({ model: 'UserActivityDay', q });
    },
  },
};
require.cache[path.join(backendDir, 'models', 'LiveRequest.js')] = {
  exports: {
    async updateMany(q, update) {
      deletedRefs.mongoUpdated.push({ model: 'LiveRequest', q, update });
    },
  },
};
require.cache[path.join(backendDir, 'models', 'Payment.js')] = {
  exports: {
    async updateMany(q, update) {
      deletedRefs.mongoUpdated.push({ model: 'Payment', q, update });
    },
  },
};

const profileRoutes = require('../routes/profileRoutes');

function invokeApp(app, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[String(k).toLowerCase()] = v;
    }
    const req = {
      url,
      originalUrl: url,
      method,
      ip: '127.0.0.1',
      headers: normalizedHeaders,
      body: body || {},
      socket: { remoteAddress: '127.0.0.1' },
      connection: { remoteAddress: '127.0.0.1' },
      get(h) { return this.headers[String(h).toLowerCase()]; },
      header(h) { return this.headers[String(h).toLowerCase()]; },
    };
    const resHeaders = {};
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      locals: {},
      headersSent: false,
      setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
      getHeader(k) { return resHeaders[String(k).toLowerCase()]; },
      removeHeader(k) { delete resHeaders[String(k).toLowerCase()]; },
      status(code) { this.statusCode = code; return this; },
      json(payload) {
        this.headersSent = true;
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      send(payload) {
        this.headersSent = true;
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      end(payload) {
        this.headersSent = true;
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
    });
    app.handle(req, res, (err) => {
      if (err) reject(err);
      else if (!res.headersSent) resolve({ status: res.statusCode, body: null });
    });
  });
}

async function run() {
  const app = express();
  app.use('/api/profile', profileRoutes);

  // 1. Public web deletion request rejects invalid email
  const badPublicRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/profile/deletion-request',
    body: { email: 'not-an-email' },
  });
  assert.equal(badPublicRes.status, 400);

  // 2. Public web deletion request works without auth and logs ticket
  const goodPublicRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/profile/deletion-request',
    body: { email: 'student@example.com', phone: '9876543210', reason: 'Graduated' },
  });
  assert.equal(goodPublicRes.status, 200);
  assert.equal(goodPublicRes.body.success, true);
  assert.ok(goodPublicRes.body.requestId.startsWith('DEL-'));
  assert.equal(deletedRefs.firestoreCreated.length, 1);
  console.log('PASS | Public web deletion request works without login');

  // 3. Unauthenticated DELETE /api/profile/account is blocked (401)
  const unauthDel = await invokeApp(app, { method: 'DELETE', url: '/api/profile/account' });
  assert.equal(unauthDel.status, 401);

  // 4. Authenticated DELETE /api/profile/account deletes Firebase Auth, Firestore docs, phone, saved data, and anonymizes requests
  const authDel = await invokeApp(app, {
    method: 'DELETE',
    url: '/api/profile/account',
    headers: { Authorization: 'Bearer stu-tok' },
  });
  assert.equal(authDel.status, 200);
  assert.equal(authDel.body.success, true);
  assert.ok(deletedRefs.authDeleted.includes('uid-stu-delete-1'));
  assert.ok(deletedRefs.firestoreDeleted.includes('Users/uid-stu-delete-1'));
  assert.ok(deletedRefs.firestoreDeleted.includes('users/uid-stu-delete-1'));
  assert.ok(deletedRefs.firestoreDeleted.includes('push_tokens/uid-stu-delete-1'));
  assert.equal(deletedRefs.mongoDeleted.length, 4);
  assert.equal(deletedRefs.mongoUpdated.length, 2);
  console.log('PASS | Authenticated in-app account deletion cleans Firebase, Firestore & MongoDB');

  // 5. Production Razorpay live key check requires RAZORPAY_WEBHOOK_SECRET
  delete require.cache[require.resolve('../services/razorpayService')];
  const prevNodeEnv = process.env.NODE_ENV;
  const prevKey = process.env.RAZORPAY_KEY_ID;
  const prevSec = process.env.RAZORPAY_KEY_SECRET;
  const prevWh = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.RAZORPAY_KEY_ID = 'rzp_live_testonly123';
  process.env.RAZORPAY_KEY_SECRET = 'secret_testonly123';
  process.env.RAZORPAY_WEBHOOK_SECRET = '';
  const rzpService = require('../services/razorpayService');
  await assert.rejects(
    () => rzpService.createOrder({ amountPaise: 50000, receipt: 'rcpt_prod_check' }),
    /RAZORPAY_WEBHOOK_SECRET/
  );
  process.env.NODE_ENV = prevNodeEnv;
  process.env.RAZORPAY_KEY_ID = prevKey || '';
  process.env.RAZORPAY_KEY_SECRET = prevSec || '';
  process.env.RAZORPAY_WEBHOOK_SECRET = prevWh || '';
  console.log('PASS | Production live Razorpay key requires webhook secret');
}

run()
  .then(() => {
    console.log('ALL PLAY COMPLIANCE BACKEND TESTS PASSED');
    process.exit(0);
  })
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
