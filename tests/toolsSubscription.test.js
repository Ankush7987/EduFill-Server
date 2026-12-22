'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';

let configDoc = {
  key: 'default',
  enabled: true,
  planName: 'Edufills Smart Tools Pro',
  tagline: 'Unlimited HD downloads across all 4 Smart Exam Form Tools',
  monthlyPricePaise: 4900,
  durationDays: 30,
  freeTrialDownloads: 0,
  blurLockedPreviews: true,
  lockedTools: ['photo-date', 'resizer', 'pdf-maker', 'pdf-merger'],
};

const subscriptionsStore = new Map();
const paymentsStore = [];
const firestoreMirrors = [];

function makeChain(val) {
  const wrapper = {
    select() { return wrapper; },
    sort() { return wrapper; },
    limit() { return wrapper; },
    async lean() {
      return val ? JSON.parse(JSON.stringify(val)) : val;
    },
    then(res, rej) {
      return wrapper.lean().then(res, rej);
    },
  };
  return wrapper;
}

const ToolsSubscriptionConfigMock = {
  TOOL_IDS: ['photo-date', 'resizer', 'pdf-maker', 'pdf-merger'],
  findOne() {
    return makeChain(configDoc);
  },
  async create(doc) {
    configDoc = { ...doc };
    return { ...configDoc };
  },
  async findOneAndUpdate(_q, update = {}) {
    if (update.$set) {
      configDoc = { ...configDoc, ...update.$set };
    }
    return { ...configDoc };
  },
};

const ToolsSubscriptionMock = {
  findOne({ uid }) {
    return makeChain(subscriptionsStore.get(uid) || null);
  },
  find() {
    return makeChain(Array.from(subscriptionsStore.values()));
  },
  async findOneAndUpdate({ uid }, update = {}, opts = {}) {
    let doc = subscriptionsStore.get(uid);
    if (!doc) {
      if (!opts.upsert) return null;
      doc = {
        uid,
        status: 'none',
        freeDownloadsUsed: 0,
        totalDownloadsCount: 0,
        auditLog: [],
        ...(update.$setOnInsert || {}),
      };
    }
    if (update.$set) {
      doc = { ...doc, ...update.$set };
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = Number(doc[k] || 0) + Number(v || 0);
      }
    }
    if (update.$push?.auditLog) {
      doc.auditLog = [...(doc.auditLog || []), update.$push.auditLog];
    }
    doc.updatedAt = new Date();
    subscriptionsStore.set(uid, doc);
    return JSON.parse(JSON.stringify(doc));
  },
};

const PaymentMock = {
  async create(doc) {
    const saved = { _id: `paydoc_${paymentsStore.length + 1}`, ...doc };
    paymentsStore.push(saved);
    return saved;
  },
  findOne(query = {}) {
    const found = paymentsStore.find((p) => {
      if (query.razorpayOrderId && p.razorpayOrderId !== query.razorpayOrderId) return false;
      return true;
    });
    return makeChain(found || null);
  },
  find(query = {}) {
    const list = paymentsStore.filter((p) => {
      if (query.bookingCollection && p.bookingCollection !== query.bookingCollection) return false;
      if (query.status && p.status !== query.status) return false;
      return true;
    });
    return makeChain(list);
  },
  async updateOne(q, update = {}) {
    const found = paymentsStore.find((p) => p._id === q._id);
    if (found && update.$set) Object.assign(found, update.$set);
    return { modifiedCount: found ? 1 : 0 };
  },
  async findOneAndUpdate(q, update = {}) {
    const found = paymentsStore.find(
      (p) =>
        p._id === q._id &&
        (!q.status?.$in || q.status.$in.includes(p.status))
    );
    if (!found) return null;
    if (update.$set) Object.assign(found, update.$set);
    return JSON.parse(JSON.stringify(found));
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  auth() {
    return {
      async verifyIdToken(token) {
        if (token === 'stu-tok') {
          return {
            uid: 'uid-stu-tools-1',
            email: 'student.tools@gmail.com',
            name: 'Ankit Sharma',
            email_verified: true,
            firebase: { sign_in_provider: 'password' },
          };
        }
        if (token === 'admin-tok') {
          return {
            uid: 'uid-admin-1',
            email: 'admin@edufill.com',
            email_verified: true,
            admin: true,
            firebase: { sign_in_provider: 'password' },
          };
        }
        throw new Error('Unauthorized');
      },
      async getUserByEmail(email) {
        if (email === 'vip@gmail.com') {
          return { uid: 'uid-vip-99', email: 'vip@gmail.com', displayName: 'VIP Student' };
        }
        return null;
      },
    };
  },
  firestore() {
    return {
      collection(col) {
        return {
          doc(id) {
            return {
              async set(payload) {
                firestoreMirrors.push({ col, id, payload });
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
require.cache[path.join(backendDir, 'models', 'ToolsSubscriptionConfig.js')] = {
  exports: ToolsSubscriptionConfigMock,
};
require.cache[path.join(backendDir, 'models', 'ToolsSubscription.js')] = {
  exports: ToolsSubscriptionMock,
};
require.cache[path.join(backendDir, 'models', 'Payment.js')] = { exports: PaymentMock };
require.cache[path.join(backendDir, 'services', 'razorpayService.js')] = {
  exports: {
    getRazorpayMode: () => 'test',
    async createOrder({ amountPaise, currency }) {
      return {
        order: { id: 'order_ToolsTest001', amount: amountPaise, currency: currency || 'INR' },
        keyId: 'rzp_test_tools_001',
      };
    },
    verifyPaymentSignature({ orderId, paymentId, signature }) {
      const expected = crypto
        .createHmac('sha256', 'tools_secret_123')
        .update(`${orderId}|${paymentId}`)
        .digest('hex');
      return signature === expected;
    },
  },
};

const toolsSubscriptionRoutes = require('../routes/toolsSubscriptionRoutes');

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
      query: {},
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
  app.use('/api/tools-subscription', toolsSubscriptionRoutes);

  // 1. Unsubscribed student gets blurred previews & download locked on all 4 tools
  const s1 = await invokeApp(app, {
    url: '/api/tools-subscription/status',
    headers: { Authorization: 'Bearer stu-tok' },
  });
  assert.equal(s1.status, 200);
  assert.equal(s1.body.subscription.isSubscribed, false);
  for (const tool of ['photo-date', 'resizer', 'pdf-maker', 'pdf-merger']) {
    assert.equal(s1.body.perToolAccess[tool].shouldBlurPreview, true);
    assert.equal(s1.body.perToolAccess[tool].canDownload, false);
  }
  console.log('PASS | 1. Unsubscribed preview blurred & download gated across all 4 tools');

  // 2. Attempting download before subscribing fails with 403 SUBSCRIPTION_REQUIRED
  const blockedDl = await invokeApp(app, {
    method: 'POST',
    url: '/api/tools-subscription/record-download',
    headers: { Authorization: 'Bearer stu-tok' },
    body: { toolId: 'photo-date' },
  });
  assert.equal(blockedDl.status, 403);
  assert.equal(blockedDl.body.code, 'SUBSCRIPTION_REQUIRED');

  // 3. Create Razorpay subscription order + verify signature -> unlocks all 4 tools unlimited
  const ordRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/tools-subscription/create-order',
    headers: { Authorization: 'Bearer stu-tok' },
    body: { amount: 1 }, // ignored by server
  });
  assert.equal(ordRes.status, 201);
  assert.equal(ordRes.body.amount, 4900);

  const payId = 'pay_ToolsLive777';
  const sig = crypto
    .createHmac('sha256', 'tools_secret_123')
    .update(`${ordRes.body.orderId}|${payId}`)
    .digest('hex');

  const verRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/tools-subscription/verify',
    headers: { Authorization: 'Bearer stu-tok' },
    body: {
      razorpay_order_id: ordRes.body.orderId,
      razorpay_payment_id: payId,
      razorpay_signature: sig,
    },
  });
  assert.equal(verRes.status, 200);
  assert.equal(verRes.body.subscription.isSubscribed, true);
  assert.equal(verRes.body.perToolAccess['pdf-maker'].shouldBlurPreview, false);
  assert.equal(verRes.body.perToolAccess['pdf-merger'].canDownload, true);
  assert.ok(firestoreMirrors.some((m) => m.id === 'uid-stu-tools-1' && m.payload.toolsProActive === true));
  console.log('PASS | 2. Razorpay subscription verify unlocks all 4 tools & unblurs outputs');

  // 4. Subscribed user gets unlimited downloads
  for (const tool of ['photo-date', 'resizer', 'pdf-maker', 'pdf-merger']) {
    const dl = await invokeApp(app, {
      method: 'POST',
      url: '/api/tools-subscription/record-download',
      headers: { Authorization: 'Bearer stu-tok' },
      body: { toolId: tool },
    });
    assert.equal(dl.status, 200);
  }
  assert.equal(subscriptionsStore.get('uid-stu-tools-1').totalDownloadsCount, 4);
  console.log('PASS | 3. Subscribed student gets unlimited downloads across all 4 tools');

  // 5. Admin authorization enforced & Admin controls (config update, grant, revoke, overview)
  const stuAdminBlocked = await invokeApp(app, {
    method: 'PUT',
    url: '/api/tools-subscription/admin/config',
    headers: { Authorization: 'Bearer stu-tok' },
    body: { enabled: false, monthlyPricePaise: 9900, durationDays: 30, freeTrialDownloads: 1 },
  });
  assert.equal(stuAdminBlocked.status, 403);

  const adminCfg = await invokeApp(app, {
    method: 'PUT',
    url: '/api/tools-subscription/admin/config',
    headers: { Authorization: 'Bearer admin-tok' },
    body: {
      enabled: true,
      planName: 'Edufills Pro Pass',
      monthlyPricePaise: 9900,
      durationDays: 30,
      freeTrialDownloads: 1,
      blurLockedPreviews: true,
      lockedTools: ['photo-date', 'resizer', 'pdf-maker', 'pdf-merger'],
    },
  });
  assert.equal(adminCfg.status, 200);
  assert.equal(adminCfg.body.config.monthlyPricePaise, 9900);

  const grantRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/tools-subscription/admin/grant',
    headers: { Authorization: 'Bearer admin-tok' },
    body: { emailOrUid: 'vip@gmail.com', days: 45, note: 'Camp VIP' },
  });
  assert.equal(grantRes.status, 200);
  assert.equal(subscriptionsStore.get('uid-vip-99').status, 'active');

  const revokeRes = await invokeApp(app, {
    method: 'PATCH',
    url: '/api/tools-subscription/admin/uid-vip-99/status',
    headers: { Authorization: 'Bearer admin-tok' },
    body: { action: 'revoke' },
  });
  assert.equal(revokeRes.status, 200);
  assert.equal(subscriptionsStore.get('uid-vip-99').status, 'revoked');

  const ovRes = await invokeApp(app, {
    url: '/api/tools-subscription/admin/overview',
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(ovRes.status, 200);
  assert.equal(ovRes.body.stats.activeCount, 1);
  assert.equal(ovRes.body.stats.revokedCount, 1);
  assert.equal(ovRes.body.stats.totalRevenuePaise, 4900);
  console.log('PASS | 4. Admin panel config, manual grant, revoke, and revenue overview verified');
}

run()
  .then(() => {
    console.log('ALL SMART TOOLS SUBSCRIPTION TESTS PASSED');
    process.exit(0);
  })
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
