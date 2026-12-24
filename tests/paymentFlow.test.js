'use strict';

/**
 * Phase 4 Automated Verification Suite for Edufills Razorpay Payment System
 * Tests real Express middleware, raw webhook body parser, HMAC signatures,
 * RBAC enforcement, IDOR isolation, idempotency, counter payments, and refunds
 * without modifying any production MongoDB or Firestore data.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');

// Strict TEST MODE env setup (test fixture values only; never real secrets)
process.env.NODE_ENV = 'test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture_key_001';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_fixture_secret_001';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_test_fixture_webhook_001';

// In-memory mock stores (cleared per scenario)
const paymentStore = [];
let configDoc = { key: 'default', payoutPerFormPaise: 5000 };
const bookingsMap = new Map();
const bookingSyncLog = [];
const razorpayApiCalls = [];
let rzpOrderCounter = 100;
let rzpRefundCounter = 100;

function matchesQuery(doc, query = {}) {
  for (const [key, val] of Object.entries(query)) {
    if (key === '$or' && Array.isArray(val)) {
      if (!val.some((branch) => matchesQuery(doc, branch))) return false;
      continue;
    }
    const docVal = doc[key];
    if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
      if ('$in' in val) {
        if (!val.$in.includes(docVal)) return false;
      }
      if ('$ne' in val) {
        if (Array.isArray(docVal)) {
          if (docVal.includes(val.$ne)) return false;
        } else if (docVal === val.$ne) {
          return false;
        }
      }
      continue;
    }
    if (String(docVal ?? '') !== String(val ?? '')) return false;
  }
  return true;
}

function makeQueryWrapper(resultOrArray, isSingle) {
  const state = { sortSpec: null, limitNum: null };
  const wrapper = {
    select() {
      return wrapper;
    },
    sort(spec) {
      state.sortSpec = spec;
      return wrapper;
    },
    limit(n) {
      state.limitNum = n;
      return wrapper;
    },
    lean() {
      return Promise.resolve(wrapper._eval());
    },
    _eval() {
      if (isSingle) {
        return resultOrArray ? structuredClone(resultOrArray) : null;
      }
      let arr = [...resultOrArray];
      if (state.sortSpec && state.sortSpec.createdAt === -1) {
        arr.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      }
      if (state.limitNum) {
        arr = arr.slice(0, state.limitNum);
      }
      return arr.map((item) => structuredClone(item));
    },
    then(onFulfilled, onRejected) {
      return Promise.resolve(wrapper._eval()).then(onFulfilled, onRejected);
    },
  };
  return wrapper;
}

function applyUpdateOps(doc, update = {}) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      doc[k] = v;
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      doc[k].push(v);
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      if (!doc[k].includes(v)) doc[k].push(v);
    }
  }
  doc.updatedAt = new Date();
}

const PaymentMock = {
  findOne(query = {}) {
    const found = paymentStore.find((d) => matchesQuery(d, query)) || null;
    return makeQueryWrapper(found, true);
  },
  findById(id) {
    const found = paymentStore.find((d) => String(d._id) === String(id)) || null;
    return makeQueryWrapper(found, true);
  },
  find(query = {}) {
    const matches = paymentStore.filter((d) => matchesQuery(d, query));
    return makeQueryWrapper(matches, false);
  },
  async create(payload) {
    const now = new Date();
    const doc = {
      _id: crypto.randomBytes(12).toString('hex'),
      paymentId: payload.paymentId,
      razorpayOrderId: payload.razorpayOrderId,
      razorpayPaymentId: payload.razorpayPaymentId,
      razorpaySignatureVerified: Boolean(payload.razorpaySignatureVerified),
      studentUid: payload.studentUid,
      bookingId: payload.bookingId,
      bookingCollection: payload.bookingCollection || '',
      serviceType: payload.serviceType || '',
      exam: payload.exam || '',
      examId: payload.examId || '',
      category: payload.category || 'General',
      formFeePaise: Number(payload.formFeePaise || 0),
      fillupChargePaise: Number(payload.fillupChargePaise || 0),
      institute: payload.institute || 'Online',
      assignedAgentId: payload.assignedAgentId || '',
      assignedAgentName: payload.assignedAgentName || '',
      amount: Number(payload.amount),
      currency: payload.currency || 'INR',
      status: payload.status || 'created',
      method: payload.method || '',
      source: payload.source || 'online',
      failureReason: payload.failureReason || '',
      paidAt: payload.paidAt || null,
      failedAt: payload.failedAt || null,
      refundedAt: payload.refundedAt || null,
      refundId: payload.refundId || '',
      refundAmount: payload.refundAmount || 0,
      refundReason: payload.refundReason || '',
      processedWebhookEvents: Array.isArray(payload.processedWebhookEvents)
        ? [...payload.processedWebhookEvents]
        : [],
      auditLog: Array.isArray(payload.auditLog) ? [...payload.auditLog] : [],
      createdAt: payload.createdAt || now,
      updatedAt: now,
    };
    paymentStore.push(doc);
    return structuredClone(doc);
  },
  async findOneAndUpdate(query = {}, update = {}) {
    const found = paymentStore.find((d) => matchesQuery(d, query));
    if (!found) return null;
    applyUpdateOps(found, update);
    return structuredClone(found);
  },
};

const PaymentConfigMock = {
  findOne() {
    return makeQueryWrapper(configDoc, true);
  },
  async findOneAndUpdate(_query, update) {
    applyUpdateOps(configDoc, update);
    return structuredClone(configDoc);
  },
};

const bookingLookupMock = {
  normalizeBookingCollection(rawCollection = '') {
    return String(rawCollection || '').trim();
  },
  getCanonicalServiceType(_col, explicit = '') {
    return String(explicit || 'Form Filling').trim();
  },
  async findBookingRecord({ bookingId }) {
    return bookingsMap.get(String(bookingId)) || null;
  },
  async syncBookingPaymentState(payload) {
    bookingSyncLog.push(payload);
    const booking = bookingsMap.get(String(payload.bookingId));
    if (booking) {
      booking.paymentStatus = payload.paymentStatus;
    }
    return true;
  },
};

// Mock Firebase Admin Auth token verifier for distinct roles
const TOKEN_USERS = {
  'token-student-a': {
    uid: 'uid-student-a',
    email: 'student.a@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'token-student-b': {
    uid: 'uid-student-b',
    email: 'student.b@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'token-staff-1': {
    uid: 'uid-staff-1',
    email: 'staff1@edufills.test',
    email_verified: true,
    staff: true,
    firebase: { sign_in_provider: 'password' },
  },
  'token-admin-1': {
    uid: 'uid-admin-1',
    email: 'admin@edufill.com',
    email_verified: true,
    admin: true,
    firebase: { sign_in_provider: 'password' },
  },
  'token-owner-email-admin': {
    uid: 'uid-owner-1',
    email: 'officialankush84ya@gmail.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  auth() {
    return {
      async verifyIdToken(token) {
        const user = TOKEN_USERS[token];
        if (!user) throw new Error('Invalid Firebase ID token');
        return user;
      },
    };
  },
};

// Intercept module resolution ONLY for DB models, booking lookup, razorpay SDK & firebase-admin
// Express, crypto, rate-limit, firebaseAuth middleware, paymentRoutes,
// paymentDashboardRoutes, paymentPriceConfig & razorpayService run REAL code.
const backendDir = path.resolve(__dirname, '..');
const paymentModelPath = require.resolve(path.join(backendDir, 'models/Payment.js'));
const configModelPath = require.resolve(path.join(backendDir, 'models/PaymentConfig.js'));
const customRequestsStore = [];
const CustomPaymentRequestMock = {
  find: (q = {}) => makeQueryWrapper(customRequestsStore.filter((d) => matchesQuery(d, q)), false),
  findOne: (q = {}) => makeQueryWrapper(customRequestsStore.find((d) => matchesQuery(d, q)) || null, true),
  async create(payload = {}) {
    const now = new Date();
    const doc = {
      _id: crypto.randomBytes(12).toString('hex'),
      ...structuredClone(payload),
      createdAt: now,
      updatedAt: now,
    };
    customRequestsStore.push(doc);
    return structuredClone(doc);
  },
  async updateOne(q = {}, update = {}) {
    const found = customRequestsStore.find((d) => matchesQuery(d, q));
    if (!found) return { modifiedCount: 0 };
    applyUpdateOps(found, update);
    return { modifiedCount: 1 };
  },
  findOneAndUpdate(q = {}, update = {}) {
    const found = customRequestsStore.find((d) => matchesQuery(d, q)) || null;
    if (found) applyUpdateOps(found, update);
    return makeQueryWrapper(found ? structuredClone(found) : null, true);
  },
};

const examModelPath = require.resolve(path.join(backendDir, 'models/Exam.js'));
const customReqModelPath = require.resolve(path.join(backendDir, 'models/CustomPaymentRequest.js'));
const bookingLookupPath = require.resolve(path.join(backendDir, 'services/bookingLookupService.js'));
const firebaseAdminPath = require.resolve('firebase-admin', { paths: [backendDir] });
const razorpaySdkPath = require.resolve('razorpay', { paths: [backendDir] });

class RazorpaySdkMock {
  constructor(opts = {}) {
    assert.ok(String(opts.key_id || '').startsWith('rzp_test_'));
    assert.ok(opts.key_secret);
    this.orders = {
      create: async (body = {}) => {
        razorpayApiCalls.push({ endpoint: 'orders', body });
        const id = `order_test${++rzpOrderCounter}`;
        return { id, amount: body.amount, currency: body.currency || 'INR', status: 'created' };
      },
    };
    this.payments = {
      refund: async (_paymentId, body = {}) => {
        razorpayApiCalls.push({ endpoint: 'refund', body });
        const id = `rfnd_test${++rzpRefundCounter}`;
        return { id, amount: body.amount, status: 'processed' };
      },
    };
  }
}

const examsStore = [
  {
    _id: '65f000000000000000000099',
    title: 'AIIMS BSc Nursing 2026',
    slug: 'aiims-bsc-2026',
    category: 'Entrance',
    displayStatus: 'Open',
    status: 'Active',
    isPublished: true,
    feeBreakdown: [{ label: 'General', amount: '₹1500' }, { label: 'SC', amount: '₹1000' }],
  },
];
const ExamMock = {
  find: () => makeQueryWrapper(examsStore, false),
  findById: (id) => makeQueryWrapper(examsStore.find((e) => e._id === String(id)) || null, true),
  findOne: (q = {}) => {
    const matched = examsStore.find((e) => {
      if (q.$or && Array.isArray(q.$or)) {
        return q.$or.some((clause) => {
          if (clause.title instanceof RegExp) return clause.title.test(e.title);
          if (clause.slug) return e.slug === clause.slug;
          return false;
        });
      }
      return false;
    });
    return makeQueryWrapper(matched || null, true);
  },
};
require.cache[paymentModelPath] = { id: paymentModelPath, filename: paymentModelPath, loaded: true, exports: PaymentMock };
require.cache[configModelPath] = { id: configModelPath, filename: configModelPath, loaded: true, exports: PaymentConfigMock };
require.cache[examModelPath] = { id: examModelPath, filename: examModelPath, loaded: true, exports: ExamMock };
require.cache[customReqModelPath] = { id: customReqModelPath, filename: customReqModelPath, loaded: true, exports: CustomPaymentRequestMock };
require.cache[bookingLookupPath] = { id: bookingLookupPath, filename: bookingLookupPath, loaded: true, exports: bookingLookupMock };
require.cache[firebaseAdminPath] = { id: firebaseAdminPath, filename: firebaseAdminPath, loaded: true, exports: firebaseAdminMock };
require.cache[razorpaySdkPath] = { id: razorpaySdkPath, filename: razorpaySdkPath, loaded: true, exports: RazorpaySdkMock };

// Intercept outgoing fetch ONLY for api.razorpay.com
const realFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const strUrl = String(url);
  if (strUrl.startsWith('https://api.razorpay.com/v1/orders')) {
    const body = JSON.parse(options.body || '{}');
    razorpayApiCalls.push({ endpoint: 'orders', body });
    const id = `order_test${++rzpOrderCounter}`;
    return new Response(
      JSON.stringify({ id, amount: body.amount, currency: body.currency || 'INR', status: 'created' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (strUrl.includes('https://api.razorpay.com/v1/payments/') && strUrl.endsWith('/refund')) {
    const body = JSON.parse(options.body || '{}');
    razorpayApiCalls.push({ endpoint: 'refund', body });
    const id = `rfnd_test_${++rzpRefundCounter}`;
    return new Response(
      JSON.stringify({ id, amount: body.amount, status: 'processed' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return realFetch(url, options);
};

// Suppress noisy mongoose requirement if anything indirectly touches Module._load
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  return origLoad.apply(this, arguments);
};

const paymentRoutes = require('../routes/paymentRoutes');

function signPayment(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function signWebhook(rawBodyBuffer) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBodyBuffer)
    .digest('hex');
}

function seedBookings() {
  paymentStore.length = 0;
  bookingSyncLog.length = 0;
  razorpayApiCalls.length = 0;
  configDoc = { key: 'default', payoutPerFormPaise: 5000 };
  bookingsMap.clear();

  bookingsMap.set('booking-neet-A', {
    bookingId: 'booking-neet-A',
    bookingCollection: 'Ribosome_Students',
    ownerUid: 'uid-student-a',
    exam: 'NEET UG 2026',
    serviceType: 'NEET',
    institute: 'Ribosome Institute',
    assignedAgentId: 'uid-staff-1',
    assignedAgentName: 'Rahul Staff',
    paymentStatus: 'Pending',
  });

  bookingsMap.set('booking-neet-A2', {
    bookingId: 'booking-neet-A2',
    bookingCollection: 'Ribosome_Students',
    ownerUid: 'uid-student-a',
    exam: 'NEET UG 2026',
    serviceType: 'NEET',
    institute: 'Ribosome Institute',
    assignedAgentId: 'uid-staff-1',
    assignedAgentName: 'Rahul Staff',
    paymentStatus: 'Pending',
  });

  bookingsMap.set('booking-cuet-B', {
    bookingId: 'booking-cuet-B',
    bookingCollection: 'Other_Students',
    ownerUid: 'uid-student-b',
    exam: 'CUET UG 2026',
    serviceType: 'CUET',
    institute: 'Online',
    assignedAgentId: 'uid-staff-1',
    assignedAgentName: 'Rahul Staff',
    paymentStatus: 'Pending',
  });

  bookingsMap.set('booking-counter-C', {
    bookingId: 'booking-counter-C',
    bookingCollection: 'Ribosome_Students',
    ownerUid: 'uid-student-b',
    exam: 'NEET UG 2026',
    serviceType: 'NEET',
    institute: 'Ribosome Institute',
    assignedAgentId: 'uid-staff-1',
    assignedAgentName: 'Rahul Staff',
    paymentStatus: 'Pending',
  });

  bookingsMap.set('booking-aiims-A3', {
    bookingId: 'booking-aiims-A3',
    bookingCollection: 'Other_Students',
    ownerUid: 'uid-student-a',
    exam: 'AIIMS BSc Nursing 2026',
    examId: '65f000000000000000000099',
    serviceType: 'AIIMS BSc Nursing 2026',
    institute: 'Online',
    assignedAgentId: 'uid-staff-1',
    assignedAgentName: 'Rahul Staff',
    paymentStatus: 'Pending',
  });

  bookingsMap.set('booking-unassigned-A4', {
    bookingId: 'booking-unassigned-A4',
    bookingCollection: 'LiveRequest',
    ownerUid: 'uid-student-a',
    exam: 'NEET UG 2026',
    serviceType: 'NEET',
    institute: 'Online',
    status: 'Searching',
    assignedAgentId: '',
    assignedAgentName: '',
    paymentStatus: 'Pending',
  });
}

async function runTests() {
  const app = express();
  app.post('/api/payments/webhook', express.raw({ type: 'application/json', limit: '1mb' }), ...paymentRoutes.webhookHandler);
  app.use(express.json());
  app.use('/api/payments', paymentRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/payments`;

  const results = [];
  const recordPass = (name, proof) => {
    results.push({ name, status: 'PASS', proof });
    console.log(`PASS | ${name} -> ${proof}`);
  };

  try {
    seedBookings();

    // ------------------------------------------------------------------------
    // TEST 1 & 2: Valid order creation ignores tampered amount; HMAC verify marks paid once
    // ------------------------------------------------------------------------
    const createRes = await realFetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        bookingId: 'booking-neet-A',
        serviceType: 'NEET',
        amount: 100, // tampered ₹1 attempt
      }),
    });
    const createJson = await createRes.json();
    assert.equal(createRes.status, 201);
    assert.ok(createJson.orderId.startsWith('order_test'));
    assert.equal(createJson.order_id, createJson.orderId);
    assert.equal(createJson.amount, 23000);
    assert.equal(createJson.currency, 'INR');
    assert.equal(createJson.keyId, process.env.RAZORPAY_KEY_ID);
    assert.equal(razorpayApiCalls[0].body.amount, 23000, 'Server must ignore client amount=100 and use 23000 paise');
    recordPass(
      'Test 2: Tampered amount ignored',
      `Client sent amount=100, server called Razorpay orders API with amount=${razorpayApiCalls[0].body.amount} paise`
    );

    const rzpPayId1 = 'pay_testValid001';
    const validSig = signPayment(createJson.orderId, rzpPayId1);

    // ------------------------------------------------------------------------
    // TEST 3: Wrong / missing signature rejected
    // ------------------------------------------------------------------------
    const badSigRes = await realFetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        razorpay_order_id: createJson.orderId,
        razorpay_payment_id: rzpPayId1,
        razorpay_signature: '0'.repeat(64),
      }),
    });
    assert.equal(badSigRes.status, 400);

    const missingSigRes = await realFetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        razorpay_order_id: createJson.orderId,
        razorpay_payment_id: rzpPayId1,
      }),
    });
    assert.equal(missingSigRes.status, 400);
    recordPass(
      'Test 3: Wrong or missing signature rejected',
      `Wrong signature -> HTTP ${badSigRes.status}; missing signature -> HTTP ${missingSigRes.status}`
    );

    // ------------------------------------------------------------------------
    // TEST 1: Valid signature succeeds + idempotent on repeat
    // ------------------------------------------------------------------------
    const verifyRes1 = await realFetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        razorpay_order_id: createJson.orderId,
        razorpay_payment_id: rzpPayId1,
        razorpay_signature: validSig,
      }),
    });
    const verifyJson1 = await verifyRes1.json();
    assert.equal(verifyRes1.status, 200);
    assert.equal(verifyJson1.payment.status, 'paid');
    assert.equal(verifyJson1.alreadyPaid, false);

    const verifyRes2 = await realFetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        razorpay_order_id: createJson.orderId,
        razorpay_payment_id: rzpPayId1,
        razorpay_signature: validSig,
      }),
    });
    const verifyJson2 = await verifyRes2.json();
    assert.equal(verifyRes2.status, 200);
    assert.equal(verifyJson2.alreadyPaid, true);
    recordPass(
      'Test 1: Valid payment + idempotency',
      `First verify HTTP 200 (status=${verifyJson1.payment.status}, alreadyPaid=false); repeat verify returned alreadyPaid=true`
    );

    // ------------------------------------------------------------------------
    // TEST 5: Student B cannot see or pay for Student A's booking/order
    // ------------------------------------------------------------------------
    const idorOrderRes = await realFetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-b',
      },
      body: JSON.stringify({ bookingId: 'booking-neet-A2', serviceType: 'NEET' }),
    });
    assert.equal(idorOrderRes.status, 403);

    const idorVerifyRes = await realFetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-b',
      },
      body: JSON.stringify({
        razorpay_order_id: createJson.orderId,
        razorpay_payment_id: rzpPayId1,
        razorpay_signature: validSig,
      }),
    });
    assert.equal(idorVerifyRes.status, 403);

    const studentBMyRes = await realFetch(`${baseUrl}/my`, {
      headers: { Authorization: 'Bearer token-student-b' },
    });
    const studentBMyJson = await studentBMyRes.json();
    assert.equal(studentBMyRes.status, 200);
    assert.equal(studentBMyJson.payments.length, 0);
    recordPass(
      'Test 5: Cross-student IDOR blocked',
      `Student B create-order on A's booking -> HTTP ${idorOrderRes.status}; verify A's order -> HTTP ${idorVerifyRes.status}; /my count=${studentBMyJson.payments.length}`
    );

    // ------------------------------------------------------------------------
    // TEST 6: Logged-out and Student blocked from dashboard, counter, and refund endpoints
    // ------------------------------------------------------------------------
    const anonDash = await realFetch(`${baseUrl}/dashboard/summary`);
    assert.equal(anonDash.status, 401);

    const stuDash = await realFetch(`${baseUrl}/dashboard/summary`, {
      headers: { Authorization: 'Bearer token-student-a' },
    });
    assert.equal(stuDash.status, 403);

    const stuCounter = await realFetch(`${baseUrl}/counter-paid`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({ bookingId: 'booking-counter-C', source: 'counter-cash' }),
    });
    assert.equal(stuCounter.status, 403);

    const stuRefund = await realFetch(`${baseUrl}/admin/${verifyJson1.payment.paymentId}/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({ reason: 'Unauthorized attempt' }),
    });
    assert.equal(stuRefund.status, 403);

    // Staff allowed on dashboard/counter, blocked on admin-only config/refund
    const staffRefund = await realFetch(`${baseUrl}/admin/${verifyJson1.payment.paymentId}/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-staff-1',
      },
      body: JSON.stringify({ reason: 'Staff should not refund' }),
    });
    assert.equal(staffRefund.status, 403);

    recordPass(
      'Test 6: RBAC & unauthenticated blocks',
      `Logged-out dash=${anonDash.status}; Student dash=${stuDash.status}, counter=${stuCounter.status}, refund=${stuRefund.status}; Staff refund=${staffRefund.status}`
    );

    // ------------------------------------------------------------------------
    // TEST 4 & 7: Webhook wrong signature rejected, valid webhook captures "app closed" order, duplicate webhook ignored
    // ------------------------------------------------------------------------
    const closedOrderRes = await realFetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({ bookingId: 'booking-neet-A2', serviceType: 'NEET' }),
    });
    const closedOrderJson = await closedOrderRes.json();
    assert.equal(closedOrderRes.status, 201);

    const webhookPayloadBuf = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_testWebhook002',
              order_id: closedOrderJson.orderId,
              method: 'upi',
            },
          },
        },
      }),
      'utf8'
    );

    const badWebhookRes = await realFetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': 'bad_sig_1234',
        'X-Razorpay-Event-Id': 'evt_002',
      },
      body: webhookPayloadBuf,
    });
    assert.equal(badWebhookRes.status, 400);

    const validWebhookSig = signWebhook(webhookPayloadBuf);
    const goodWebhook1 = await realFetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': validWebhookSig,
        'X-Razorpay-Event-Id': 'evt_002',
      },
      body: webhookPayloadBuf,
    });
    const webhookJson1 = await goodWebhook1.json();
    assert.equal(goodWebhook1.status, 200);
    assert.equal(webhookJson1.status, 'paid');

    const storedAfterWebhook = paymentStore.find((p) => p.razorpayOrderId === closedOrderJson.orderId);
    assert.equal(storedAfterWebhook.status, 'paid');

    const goodWebhook2 = await realFetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': validWebhookSig,
        'X-Razorpay-Event-Id': 'evt_002',
      },
      body: webhookPayloadBuf,
    });
    const webhookJson2 = await goodWebhook2.json();
    assert.equal(goodWebhook2.status, 200);
    assert.equal(webhookJson2.duplicate, true);
    assert.equal(
      storedAfterWebhook.auditLog.filter((e) => e.action === 'webhook_captured').length,
      1,
      'Duplicate webhook must not append second capture audit entry'
    );

    recordPass(
      'Test 4: Webhook bad sig rejected & duplicate idempotent',
      `Bad sig -> HTTP ${badWebhookRes.status}; 1st webhook -> status=paid; 2nd identical event -> duplicate=true`
    );
    recordPass(
      'Test 7: App closed after payment healed by webhook',
      `Unverified order ${closedOrderJson.orderId} transitioned created -> paid (${storedAfterWebhook.method}) via webhook`
    );

    // ------------------------------------------------------------------------
    // TEST 8 (+ Counter payment & Reconciliation & Payouts):
    // ------------------------------------------------------------------------
    const counterRes = await realFetch(`${baseUrl}/counter-paid`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-staff-1',
      },
      body: JSON.stringify({
        bookingId: 'booking-counter-C',
        source: 'counter-upi',
        note: 'Collected via desk QR at Ribosome',
      }),
    });
    assert.equal(counterRes.status, 201);

    const dashBefore = await (
      await realFetch(`${baseUrl}/dashboard/summary?institute=Ribosome%20Institute`, {
        headers: { Authorization: 'Bearer token-admin-1' },
      })
    ).json();
    assert.equal(dashBefore.statusCounts.paid, 3);
    assert.equal(dashBefore.reconciliation.onlineGrossPaise, 46000);
    assert.equal(dashBefore.reconciliation.counterUpiPaise, 23000);
    assert.equal(dashBefore.reconciliation.netCollectionPaise, 69000);
    assert.equal(dashBefore.totalPayoutPaise, 15000); // 3 * 5000 paise

    // Admin refunds first online payment
    const refundRes = await realFetch(`${baseUrl}/admin/${verifyJson1.payment.paymentId}/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-admin-1',
      },
      body: JSON.stringify({ reason: 'Duplicate payment requested by student' }),
    });
    const refundJson = await refundRes.json();
    assert.equal(refundRes.status, 200);
    assert.equal(refundJson.payment.status, 'refunded');
    assert.ok(
      refundJson.payment.auditLog.some(
        (e) =>
          e.action === 'refunded' &&
          e.actorUid === 'uid-admin-1' &&
          e.reason === 'Duplicate payment requested by student'
      )
    );

    const dashAfter = await (
      await realFetch(`${baseUrl}/dashboard/summary?institute=Ribosome%20Institute`, {
        headers: { Authorization: 'Bearer token-admin-1' },
      })
    ).json();
    assert.equal(dashAfter.statusCounts.paid, 2);
    assert.equal(dashAfter.statusCounts.refunded, 1);
    assert.equal(dashAfter.reconciliation.refundsTotalPaise, 23000);
    assert.equal(dashAfter.reconciliation.netCollectionPaise, 46000);
    assert.equal(dashAfter.totalPayoutPaise, 10000); // 2 * 5000 paise

    recordPass(
      'Test 8: Refund audit log + reconciliation & payout update',
      `Before refund: net=${dashBefore.reconciliation.netCollectionPaise}, payout=${dashBefore.totalPayoutPaise}; After refund: net=${dashAfter.reconciliation.netCollectionPaise}, refunded=${dashAfter.reconciliation.refundsTotalPaise}, payout=${dashAfter.totalPayoutPaise}`
    );

    // ------------------------------------------------------------------
    // TEST 9: Admin sets per-exam category fees & fillup charge -> enforced server-side
    // ------------------------------------------------------------------
    const stuForbiddenFees = await realFetch(`${baseUrl}/dashboard/exam-fees`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        examId: '65f000000000000000000099',
        title: 'AIIMS BSc Nursing 2026',
        fillupChargePaise: 7500,
        categoryFeesPaise: { General: 150000, OBC: 150000, EWS: 150000, SC: 100000, ST: 100000, 'Female / PwD': 100000 },
      }),
    });
    assert.equal(stuForbiddenFees.status, 403);

    const adminExamFeesRes = await realFetch(`${baseUrl}/dashboard/exam-fees`, {
      headers: { Authorization: 'Bearer token-owner-email-admin' },
    });
    const adminExamFeesJson = await adminExamFeesRes.json();
    assert.equal(adminExamFeesRes.status, 200);
    assert.equal(adminExamFeesJson.success, true);
    assert.ok(
      adminExamFeesJson.exams.some((e) => e.examId === 'core:neet' && e.title === 'NEET UG'),
      'Core NEET UG live portal exam must appear automatically in Admin exam fees catalog'
    );

    const adminSaveFees = await realFetch(`${baseUrl}/dashboard/exam-fees`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-owner-email-admin',
      },
      body: JSON.stringify({
        examId: '65f000000000000000000099',
        slug: 'aiims-bsc-2026',
        title: 'AIIMS BSc Nursing 2026',
        fillupChargePaise: 7500,
        categoryFeesPaise: {
          General: 150000,
          OBC: 150000,
          EWS: 150000,
          SC: 100000,
          ST: 100000,
          'Female / PwD': 100000,
        },
      }),
    });
    const adminSaveFeesJson = await adminSaveFees.json();
    assert.equal(adminSaveFees.status, 200);
    assert.equal(adminSaveFeesJson.exams[0].fillupChargePaise, 7500);
    assert.equal(adminSaveFeesJson.exams[0].categoryFeesPaise.SC, 100000);

    const publicPricing = await (await realFetch(`${baseUrl}/pricing`)).json();
    assert.equal(publicPricing.success, true);
    assert.equal(publicPricing.exams[0].categoryFeesPaise.SC, 100000);

    const catOrderRes = await realFetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({
        bookingId: 'booking-aiims-A3',
        examId: '65f000000000000000000099',
        category: 'SC',
        amount: 500, // tampered client amount must be ignored
      }),
    });
    const catOrderJson = await catOrderRes.json();
    assert.equal(catOrderRes.status, 201);
    assert.equal(catOrderJson.formFeePaise, 100000);
    assert.equal(catOrderJson.fillupChargePaise, 7500);
    assert.equal(catOrderJson.amount, 107500);
    assert.equal(catOrderJson.category, 'SC');

    recordPass(
      'Test 9: Admin per-exam category pricing + Form/Fillup split enforced on create-order',
      `SC total=${catOrderJson.amount} (form=${catOrderJson.formFeePaise} + fillup=${catOrderJson.fillupChargePaise}); student edit blocked 403`
    );

    // ------------------------------------------------------------------
    // TEST 10: Admin Custom Shareable Payment Request lifecycle + student pay link
    // ------------------------------------------------------------------
    const stuForbiddenCustomReq = await realFetch(`${baseUrl}/dashboard/payment-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({ title: 'Fake Req', formFeePaise: 10000, fillupChargePaise: 5000 }),
    });
    assert.equal(stuForbiddenCustomReq.status, 403);

    const createCustomRes = await realFetch(`${baseUrl}/dashboard/payment-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-owner-email-admin',
      },
      body: JSON.stringify({
        title: 'AIIMS BSc Nursing 2026',
        exam: 'AIIMS BSc Nursing 2026',
        category: 'General',
        formFeePaise: 150000,
        fillupChargePaise: 5000,
        studentName: 'Aman Verma',
        studentPhone: '9988776655',
        note: 'Form correction balance',
      }),
    });
    const createCustomJson = await createCustomRes.json();
    assert.equal(createCustomRes.status, 201);
    assert.equal(createCustomJson.paymentRequest.amountPaise, 155000);
    assert.ok(createCustomJson.sharePath.startsWith('/pay/REQ-'));

    const reqId = createCustomJson.paymentRequest.requestId;
    const publicReqJson = await (await realFetch(`${baseUrl}/request/${reqId}`)).json();
    assert.equal(publicReqJson.success, true);
    assert.equal(publicReqJson.request.amountPaise, 155000);
    assert.equal(publicReqJson.request.formFeePaise, 150000);
    assert.equal(publicReqJson.request.fillupChargePaise, 5000);
    assert.equal(publicReqJson.request.studentPhone, undefined); // never expose raw phone publicly

    const linkOrderRes = await realFetch(`${baseUrl}/request/${reqId}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const linkOrderJson = await linkOrderRes.json();
    assert.equal(linkOrderRes.status, 201);
    assert.equal(linkOrderJson.amount, 155000);

    const linkPayId = 'pay_customLink01';
    const linkSig = signPayment(linkOrderJson.orderId, linkPayId);
    const linkVerifyRes = await realFetch(`${baseUrl}/request/${reqId}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        razorpay_order_id: linkOrderJson.orderId,
        razorpay_payment_id: linkPayId,
        razorpay_signature: linkSig,
      }),
    });
    const linkVerifyJson = await linkVerifyRes.json();
    assert.equal(linkVerifyRes.status, 200);
    assert.equal(linkVerifyJson.payment.status, 'paid');
    assert.equal(linkVerifyJson.payment.formFeePaise, 150000);
    assert.equal(linkVerifyJson.payment.fillupChargePaise, 5000);

    const publicAfterPay = await (await realFetch(`${baseUrl}/request/${reqId}`)).json();
    assert.equal(publicAfterPay.request.status, 'paid');

    recordPass(
      'Test 10: Admin Custom Shareable Payment Request create -> public link pay -> verify & receipt',
      `requestId=${reqId}, total=155000 (150000+5000), studentPhone omitted publicly, verified paid cleanly`
    );

    // ------------------------------------------------------------------
    // TEST 11: High-volume dashboard filters (category, sortBy), dailyBreakdown & payouts CSV
    // ------------------------------------------------------------------
    const dashScRes = await realFetch(`${baseUrl}/dashboard/summary?category=SC`, {
      headers: { Authorization: 'Bearer token-owner-email-admin' },
    });
    const dashScJson = await dashScRes.json();
    assert.equal(dashScRes.status, 200);
    assert.ok(dashScJson.payments.length >= 1);
    assert.ok(dashScJson.payments.every((p) => p.category === 'SC'));

    const dashAdvRes = await realFetch(
      `${baseUrl}/dashboard/summary?category=General&sortBy=amount_desc`,
      {
        headers: { Authorization: 'Bearer token-owner-email-admin' },
      }
    );
    const dashAdvJson = await dashAdvRes.json();
    assert.equal(dashAdvRes.status, 200);
    assert.ok(Array.isArray(dashAdvJson.agents) && dashAdvJson.agents.length >= 1);
    assert.ok(Array.isArray(dashAdvJson.exams) && dashAdvJson.exams.length >= 1);
    assert.ok(Array.isArray(dashAdvJson.categories) && dashAdvJson.categories.includes('SC'));
    assert.ok(Array.isArray(dashAdvJson.dailyBreakdown) && dashAdvJson.dailyBreakdown.length >= 1);
    assert.ok(dashAdvJson.reconciliation.fillupRevenuePaise >= 5000);
    assert.ok(dashAdvJson.reconciliation.formFeesTotalPaise >= 150000);
    for (let i = 1; i < dashAdvJson.payments.length; i += 1) {
      assert.ok(dashAdvJson.payments[i - 1].amount >= dashAdvJson.payments[i].amount);
    }

    const payoutCsvRes = await realFetch(`${baseUrl}/dashboard/payouts.csv`, {
      headers: { Authorization: 'Bearer token-owner-email-admin' },
    });
    const payoutCsvText = await payoutCsvRes.text();
    assert.equal(payoutCsvRes.status, 200);
    assert.ok(payoutCsvText.includes('Total Payout Payable (INR)'));

    recordPass(
      'Test 11: High-volume dashboard filters (category/sort), dailyBreakdown, fillupRevenue & payouts CSV',
      `SC filtered=${dashScJson.payments.length}, General sorted=${dashAdvJson.payments.length}, dailyRows=${dashAdvJson.dailyBreakdown.length}, fillupRev=${dashAdvJson.reconciliation.fillupRevenuePaise}`
    );

    const unassignedOrderRes = await realFetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-student-a',
      },
      body: JSON.stringify({ bookingId: 'booking-unassigned-A4', serviceType: 'NEET' }),
    });
    const unassignedOrderJson = await unassignedOrderRes.json();
    assert.equal(unassignedOrderRes.status, 400);
    assert.equal(unassignedOrderJson.code, 'EXPERT_NOT_ASSIGNED');
    recordPass(
      'Test 12: Payment order blocked until an expert is assigned',
      `Unassigned create-order -> HTTP ${unassignedOrderRes.status} (${unassignedOrderJson.code})`
    );

    // ------------------------------------------------------------------
    // TEST 13: Custom shareable payment link heals via Razorpay Webhook even without client /verify
    // ------------------------------------------------------------------
    const whCustomCreateRes = await realFetch(`${baseUrl}/dashboard/payment-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-owner-email-admin',
      },
      body: JSON.stringify({
        title: 'CUET Correction Link',
        exam: 'CUET UG 2026',
        category: 'General',
        formFeePaise: 50000,
        fillupChargePaise: 5000,
        studentName: 'Priya Sharma',
      }),
    });
    assert.equal(whCustomCreateRes.status, 201);
    const whReqId = (await whCustomCreateRes.json()).paymentRequest.requestId;

    const whCustomOrderRes = await realFetch(`${baseUrl}/request/${whReqId}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const whCustomOrderJson = await whCustomOrderRes.json();
    assert.equal(whCustomOrderRes.status, 201);

    const customWhBuf = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_customWebhook013',
              order_id: whCustomOrderJson.orderId,
              amount: 55000,
              currency: 'INR',
              method: 'upi',
            },
          },
        },
      }),
      'utf8'
    );
    const customWhRes = await realFetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signWebhook(customWhBuf),
        'X-Razorpay-Event-Id': 'evt_custom_link_013',
      },
      body: customWhBuf,
    });
    assert.equal(customWhRes.status, 200);
    assert.equal((await customWhRes.json()).status, 'paid');

    const whPublicAfter = await (await realFetch(`${baseUrl}/request/${whReqId}`)).json();
    assert.equal(whPublicAfter.request.status, 'paid');
    recordPass(
      'Test 13: Custom shareable link healed cleanly by Razorpay webhook without client /verify',
      `requestId=${whReqId} transitioned pending -> paid via webhook`
    );

    console.log('\nALL_13_PAYMENT_TESTS_PASSED');
  } finally {
    global.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('TEST_FAILURE:', err);
  process.exit(1);
});
