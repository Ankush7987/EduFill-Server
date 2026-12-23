'use strict';

/**
 * Verifies REAL bookingLookupService.js + paymentRoutes.js end-to-end across
 * Mobile (`live_requests`, `slot_bookings`, `applications`, omitted fallback)
 * and Web (`LiveRequest`, `Slot_Bookings`, `Ribosome_Students`, etc.) payloads.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture_mobile_001';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_fixture_mobile_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_test_fixture_mobile_webhook';

const liveRequestsStore = [
  {
    _id: '65f111111111111111111101',
    firebaseRequestId: 'fs_live_req_01',
    firebaseUserId: 'uid-student-a',
    userId: 'uid-student-a',
    exam: 'NEET UG',
    examId: 'core:neet',
    category: 'General',
    status: 'Accepted',
    paymentStatus: 'Due',
    paymentId: '',
  },
  {
    _id: '65f111111111111111111102',
    firebaseRequestId: 'fs_live_req_cancelled',
    firebaseUserId: 'uid-student-a',
    userId: 'uid-student-a',
    exam: 'JEE Main',
    examId: 'core:jee',
    category: 'OBC',
    status: 'Cancelled',
    paymentStatus: 'Due',
    paymentId: '',
  },
];

const firestoreData = {
  Slot_Bookings: new Map([
    [
      'slot_doc_01',
      {
        bookingId: 'EDU-SLOT-1001',
        userId: 'uid-student-a',
        formType: 'CUET UG',
        exam: 'CUET UG',
        examId: 'core:cuet',
        category: 'SC',
        status: 'Confirmed',
        assignedTo: 'Riya Expert',
        assignedAgentName: 'Riya Expert',
        paymentStatus: 'Pending',
      },
    ],
    [
      'slot_doc_cancelled',
      {
        bookingId: 'EDU-SLOT-9999',
        userId: 'uid-student-a',
        formType: 'CUET UG',
        category: 'General',
        status: 'Cancelled',
        paymentStatus: 'Pending',
      },
    ],
  ]),
  Applications: new Map([
    [
      'app_doc_01',
      {
        userId: 'uid-student-a',
        examName: 'NEET UG',
        category: 'EWS',
        status: 'Confirmed',
        assignedTo: 'Riya Expert',
        assignedAgentName: 'Riya Expert',
        paymentStatus: 'Pending',
      },
    ],
  ]),
  Ribosome_Students: new Map([
    [
      'ribo_doc_01',
      {
        userId: 'uid-student-a',
        exam: 'NEET UG',
        serviceType: 'NEET',
        category: 'General',
        status: 'Confirmed',
        assignedTo: 'Riya Expert',
        assignedAgentName: 'Riya Expert',
        paymentStatus: 'Pending',
      },
    ],
  ]),
  Live_Form_Requests: new Map(),
  Other_Students: new Map(),
  Unacademy_Students: new Map(),
};

const paymentStore = [];
const configDoc = { key: 'default', payoutPerFormPaise: 5000, defaultFillupChargePaise: 5000 };
let orderSeq = 500;

function matchesQuery(doc, query = {}) {
  for (const [key, val] of Object.entries(query)) {
    if (key === '$or' && Array.isArray(val)) {
      if (!val.some((b) => matchesQuery(doc, b))) return false;
      continue;
    }
    const dv = doc[key];
    if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
      if ('$in' in val && !val.$in.includes(dv)) return false;
      continue;
    }
    if (String(dv ?? '') !== String(val ?? '')) return false;
  }
  return true;
}

function wrapQuery(resultOrArray, single) {
  const wrapper = {
    select: () => wrapper,
    sort: () => wrapper,
    limit: () => wrapper,
    lean: () => Promise.resolve(wrapper._eval()),
    _eval() {
      if (single) return resultOrArray ? structuredClone(resultOrArray) : null;
      return resultOrArray.map((x) => structuredClone(x));
    },
    then: (res, rej) => Promise.resolve(wrapper._eval()).then(res, rej),
  };
  return wrapper;
}

const LiveRequestMock = {
  findOne: (q) => wrapQuery(liveRequestsStore.find((d) => matchesQuery(d, q)) || null, true),
  async updateMany(q, upd) {
    for (const doc of liveRequestsStore) {
      if (matchesQuery(doc, q) && upd?.$set) Object.assign(doc, upd.$set);
    }
    return { modifiedCount: 1 };
  },
};

const PaymentMock = {
  findOne: (q) => wrapQuery(paymentStore.find((d) => matchesQuery(d, q)) || null, true),
  findById: (id) => wrapQuery(paymentStore.find((d) => String(d._id) === String(id)) || null, true),
  find: (q) => wrapQuery(paymentStore.filter((d) => matchesQuery(d, q)), false),
  async create(payload) {
    const doc = { _id: crypto.randomBytes(12).toString('hex'), ...structuredClone(payload), createdAt: new Date() };
    paymentStore.push(doc);
    return structuredClone(doc);
  },
  async findOneAndUpdate(q, upd) {
    const found = paymentStore.find((d) => matchesQuery(d, q));
    if (!found) return null;
    if (upd.$set) Object.assign(found, upd.$set);
    if (upd.$push) {
      for (const [k, v] of Object.entries(upd.$push)) {
        found[k] = [...(found[k] || []), v];
      }
    }
    return structuredClone(found);
  },
};

const PaymentConfigMock = {
  findOne: () => wrapQuery(configDoc, true),
};

const ExamMock = {
  find: () => wrapQuery([], false),
  findById: () => wrapQuery(null, true),
  findOne: () => wrapQuery(null, true),
};

const CustomReqMock = {
  find: () => wrapQuery([], false),
  findOne: () => wrapQuery(null, true),
  async updateOne() {
    return { modifiedCount: 0 };
  },
};

function makeFirestoreDocRef(colName, id) {
  return {
    async get() {
      const col = firestoreData[colName];
      const data = col?.get(String(id));
      return {
        exists: Boolean(data),
        id: String(id),
        data: () => (data ? structuredClone(data) : undefined),
        ref: makeFirestoreDocRef(colName, id),
      };
    },
    async set(data, opts = {}) {
      if (!firestoreData[colName]) firestoreData[colName] = new Map();
      const prev = opts?.merge ? firestoreData[colName].get(String(id)) || {} : {};
      firestoreData[colName].set(String(id), { ...prev, ...data });
    },
  };
}

const firestoreMock = {
  collection(colName) {
    return {
      doc: (id) => makeFirestoreDocRef(colName, id),
      where(field, _op, val) {
        return {
          limit() {
            return {
              async get() {
                const col = firestoreData[colName] || new Map();
                const docs = [];
                for (const [docId, docData] of col.entries()) {
                  if (String(docData?.[field] ?? '') === String(val ?? '')) {
                    docs.push({
                      id: docId,
                      exists: true,
                      data: () => structuredClone(docData),
                      ref: makeFirestoreDocRef(colName, docId),
                    });
                  }
                }
                return { empty: docs.length === 0, docs };
              },
            };
          },
        };
      },
    };
  },
};

const TOKEN_USERS = {
  'token-a': { uid: 'uid-student-a', email: 'a@test.com', email_verified: true, firebase: { sign_in_provider: 'password' } },
  'token-b': { uid: 'uid-student-b', email: 'b@test.com', email_verified: true, firebase: { sign_in_provider: 'password' } },
};

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  auth: () => ({
    async verifyIdToken(t) {
      if (!TOKEN_USERS[t]) throw new Error('Invalid token');
      return TOKEN_USERS[t];
    },
  }),
  firestore: () => firestoreMock,
};

class RazorpayMock {
  constructor() {
    this.orders = {
      create: async (body) => ({ id: `order_Mob00${++orderSeq}`, amount: body.amount, currency: 'INR', status: 'created' }),
    };
    this.payments = {};
  }
}

const backendDir = path.resolve(__dirname, '..');
require.cache[require.resolve(path.join(backendDir, 'models/LiveRequest.js'))] = { loaded: true, exports: LiveRequestMock };
require.cache[require.resolve(path.join(backendDir, 'models/Payment.js'))] = { loaded: true, exports: PaymentMock };
require.cache[require.resolve(path.join(backendDir, 'models/PaymentConfig.js'))] = { loaded: true, exports: PaymentConfigMock };
require.cache[require.resolve(path.join(backendDir, 'models/Exam.js'))] = { loaded: true, exports: ExamMock };
require.cache[require.resolve(path.join(backendDir, 'models/CustomPaymentRequest.js'))] = { loaded: true, exports: CustomReqMock };
require.cache[require.resolve('firebase-admin', { paths: [backendDir] })] = { loaded: true, exports: firebaseAdminMock };
require.cache[require.resolve('razorpay', { paths: [backendDir] })] = { loaded: true, exports: RazorpayMock };

// Require REAL bookingLookupService & REAL paymentRoutes!
const paymentRoutes = require(path.join(backendDir, 'routes/paymentRoutes.js'));

function signRzp(orderId, payId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${payId}`)
    .digest('hex');
}

async function run() {
  const app = express();
  app.use(express.json());
  app.locals.firestore = firestoreMock;
  app.use('/api/payments', paymentRoutes);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/payments`;

  try {
    // 1. Mobile Live Connect payload (snake_case plural 'live_requests', serviceType 'live')
    const r1 = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: '65f111111111111111111101',
        bookingCollection: 'live_requests',
        serviceType: 'live',
        examId: 'core:neet',
        category: 'General',
      }),
    });
    const j1 = await r1.json();
    assert.equal(r1.status, 201, `Live connect create-order failed: ${JSON.stringify(j1)}`);
    assert.equal(j1.amount, 175000);
    assert.equal(j1.formFeePaise, 170000);
    assert.equal(j1.fillupChargePaise, 5000);

    const v1 = await fetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        razorpay_order_id: j1.orderId,
        razorpay_payment_id: 'pay_MobLive001',
        razorpay_signature: signRzp(j1.orderId, 'pay_MobLive001'),
      }),
    });
    const vj1 = await v1.json();
    assert.equal(v1.status, 200);
    assert.equal(vj1.payment.bookingCollection, 'LiveRequest');
    assert.equal(vj1.payment.serviceType, 'live');
    assert.equal(liveRequestsStore[0].paymentStatus, 'Paid');
    assert.ok(liveRequestsStore[0].paymentId);
    console.log('PASS | 1. Mobile Live Connect (live_requests / live) -> order + verify + LiveRequest synced Paid');

    // 2. Mobile Slot Booking payload ('slot_bookings' / 'slot')
    const r2 = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: 'slot_doc_01',
        bookingCollection: 'slot_bookings',
        serviceType: 'slot',
        examId: 'core:cuet',
        category: 'SC',
      }),
    });
    const j2 = await r2.json();
    assert.equal(r2.status, 201, `Slot booking create-order failed: ${JSON.stringify(j2)}`);
    assert.equal(j2.amount, 85000);

    const v2 = await fetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        razorpay_order_id: j2.orderId,
        razorpay_payment_id: 'pay_MobSlot001',
        razorpay_signature: signRzp(j2.orderId, 'pay_MobSlot001'),
      }),
    });
    assert.equal(v2.status, 200);
    assert.equal(firestoreData.Slot_Bookings.get('slot_doc_01').paymentStatus, 'Paid');
    console.log('PASS | 2. Mobile Slot Booking (slot_bookings / slot) -> order + verify + Slot_Bookings synced Paid');

    // 3. Omitted bookingCollection auto-resolution ('applications') + existing Web payload ('Ribosome_Students')
    const r3 = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: 'app_doc_01',
        examId: 'core:neet',
        category: 'EWS',
      }),
    });
    const j3 = await r3.json();
    assert.equal(r3.status, 201, `Omitted collection fallback failed: ${JSON.stringify(j3)}`);
    assert.equal(j3.amount, 165000);

    const rWeb = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: 'ribo_doc_01',
        bookingCollection: 'Ribosome_Students',
        serviceType: 'NEET',
      }),
    });
    const jWeb = await rWeb.json();
    assert.equal(rWeb.status, 201, `Web Ribosome payload failed: ${JSON.stringify(jWeb)}`);
    console.log('PASS | 3. Auto-resolution fallback (omitted collection) + legacy Web Ribosome_Students payload worked');

    // 4. Cross-user bookingId rejection (IDOR -> 403) + unknown bookingId (-> 404)
    const rIdor = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b' },
      body: JSON.stringify({
        bookingId: 'app_doc_01',
        bookingCollection: 'applications',
        serviceType: 'application',
      }),
    });
    assert.equal(rIdor.status, 403);

    const rMissing = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: 'nonexistent_id_123',
        bookingCollection: 'live_requests',
        serviceType: 'live',
      }),
    });
    assert.equal(rMissing.status, 404);
    console.log('PASS | 4. Cross-user IDOR blocked (HTTP 403) and missing bookingId rejected cleanly (HTTP 404)');

    // 5. Cancelled booking rejection (-> 400)
    const rCancelledLive = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: '65f111111111111111111102',
        bookingCollection: 'live_requests',
        serviceType: 'live',
      }),
    });
    assert.equal(rCancelledLive.status, 400);

    const rCancelledSlot = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: 'slot_doc_cancelled',
        bookingCollection: 'slot_bookings',
        serviceType: 'slot',
      }),
    });
    assert.equal(rCancelledSlot.status, 400);
    console.log('PASS | 5. Cancelled Live Connect & Slot Booking orders rejected cleanly (HTTP 400)');

    // 6. Verify /api/payments/my returns canonical bookingCollection & serviceType
    const myRes = await fetch(`${baseUrl}/my`, { headers: { Authorization: 'Bearer token-a' } });
    const myJson = await myRes.json();
    assert.equal(myRes.status, 200);
    const livePay = myJson.payments.find((p) => p.bookingId === '65f111111111111111111101');
    const slotPay = myJson.payments.find((p) => p.bookingId === 'slot_doc_01');
    assert.equal(livePay.bookingCollection, 'LiveRequest');
    assert.equal(livePay.serviceType, 'live');
    assert.equal(slotPay.bookingCollection, 'Slot_Bookings');
    assert.equal(slotPay.serviceType, 'slot');
    console.log('PASS | 6. /api/payments/my returns canonical bookingCollection & serviceType cleanly');

    // 7. Repeat form for the SAME exam (same student after completing Form #1) generates a fresh order
    const firstSlot = firestoreData.Slot_Bookings.get('slot_doc_01');
    firestoreData.Slot_Bookings.set('slot_doc_01', { ...firstSlot, status: 'Completed' });
    firestoreData.Slot_Bookings.set('slot_doc_repeat', {
      userId: firstSlot.userId,
      uid: firstSlot.uid || firstSlot.userId,
      exam: 'NEET UG',
      formType: 'NEET UG',
      examId: firstSlot?.examId || 'neet-ug',
      category: 'General',
      status: 'Confirmed',
      assignedTo: 'Riya Expert',
      assignedAgentName: 'Riya Expert',
      paymentStatus: 'Pending',
    });
    const rRepeatOrder = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        bookingId: 'slot_doc_repeat',
        bookingCollection: 'Slot_Bookings',
        serviceType: 'slot',
      }),
    });
    const jRepeatOrder = await rRepeatOrder.json();
    assert.equal(rRepeatOrder.status, 201, `Repeat form order failed: ${JSON.stringify(jRepeatOrder)}`);
    assert.ok(jRepeatOrder.orderId);
    console.log('PASS | 7. Repeat form of same exam creates brand-new unpaid order cleanly');

    console.log('\nALL_7_MOBILE_BOOKING_PAYMENT_TESTS_PASSED');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

run().catch((err) => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
