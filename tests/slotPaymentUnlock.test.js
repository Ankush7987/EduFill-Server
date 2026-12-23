'use strict';

const assert = require('node:assert/strict');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture_key_001';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_fixture_secret_001';

const slotDocs = new Map([
  [
    'slot-unassigned',
    {
      bookingId: 'EDU-SLOT-100001',
      userId: 'uid-stu-1',
      formType: 'NEET UG',
      category: 'General',
      status: 'Pending',
      paymentStatus: 'Pending',
      assignedTo: '',
    },
  ],
  [
    'slot-literal-unassigned',
    {
      bookingId: 'EDU-SLOT-100002',
      userId: 'uid-stu-1',
      formType: 'NEET UG',
      category: 'General',
      status: 'Pending',
      paymentStatus: 'Pending',
      assignedTo: 'Unassigned',
    },
  ],
  [
    'slot-confirmed-accept',
    {
      bookingId: 'EDU-SLOT-100003',
      userId: 'uid-stu-1',
      formType: 'NEET UG',
      category: 'General',
      status: 'Confirmed',
      paymentStatus: 'Pending',
      assignedTo: 'Riya Expert',
      assignedAgentName: 'Riya Expert',
      assignedAgentId: 'emp-doc-1',
    },
  ],
  [
    'slot-confirmed-only-status',
    {
      bookingId: 'EDU-SLOT-100004',
      userId: 'uid-stu-1',
      formType: 'NEET UG',
      category: 'General',
      status: 'Confirmed',
      paymentStatus: 'Pending',
    },
  ],
  [
    'slot-assigned-agent-id-only',
    {
      bookingId: 'EDU-SLOT-100005',
      userId: 'uid-stu-1',
      formType: 'NEET UG',
      category: 'General',
      status: 'Pending',
      paymentStatus: 'Pending',
      assignedAgentId: 'emp-doc-2',
    },
  ],
]);

const fakeAdmin = {
  apps: [{}],
  auth: () => ({
    verifyIdToken: async (tok) => {
      if (tok !== 'student-tok') throw new Error('Invalid token');
      return {
        uid: 'uid-stu-1',
        email: 'student@gmail.com',
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      };
    },
  }),
  firestore: () => ({
    collection: (col) => ({
      doc: (id) => ({
        get: async () => {
          if (col !== 'Slot_Bookings' || !slotDocs.has(id)) return { exists: false };
          return { exists: true, id, data: () => slotDocs.get(id) };
        },
      }),
      where: (field, _op, val) => ({
        limit: () => ({
          get: async () => {
            if (col !== 'Slot_Bookings') return { empty: true, docs: [] };
            const found = [];
            for (const [id, data] of slotDocs.entries()) {
              if (data[field] === val) found.push({ id, data: () => data });
            }
            return { empty: found.length === 0, docs: found };
          },
        }),
      }),
    }),
  }),
};

const makeChain = (val) => ({
  select: () => makeChain(val),
  sort: () => makeChain(val),
  limit: () => makeChain(val),
  lean: async () => val,
});

const fakePaymentStore = [];
const FakePayment = function (doc) {
  return {
    ...doc,
    save: async () => {
      fakePaymentStore.push(doc);
      return doc;
    },
  };
};
FakePayment.findOne = () => makeChain(null);
FakePayment.create = async (doc) => {
  fakePaymentStore.push(doc);
  return doc;
};

require.cache[require.resolve('firebase-admin')] = { exports: fakeAdmin };
require.cache[require.resolve('mongoose')] = {
  exports: {
    connection: { readyState: 1 },
    Schema: function MockSchema() {},
    models: {},
    model: () => ({}),
  },
};
require.cache[require.resolve('../models/Exam')] = { exports: { findOne: () => makeChain(null), findById: () => makeChain(null) } };
require.cache[require.resolve('../models/Payment')] = { exports: FakePayment };
require.cache[require.resolve('../models/PaymentConfig')] = {
  exports: { findOne: () => makeChain({ key: 'default', defaultFillupChargePaise: 5000 }) },
};
require.cache[require.resolve('../models/CustomPaymentRequest')] = { exports: { findOne: () => makeChain(null) } };
require.cache[require.resolve('../models/LiveRequest')] = { exports: { findOne: () => makeChain(null) } };
require.cache[require.resolve('../services/razorpayService')] = {
  exports: {
    getRazorpayMode: () => 'test',
    createOrder: async ({ amountPaise }) => ({
      order: { id: `order_test_${fakePaymentStore.length + 1}`, amount: amountPaise },
      keyId: 'rzp_test_fixture_key_001',
    }),
    createRefund: async () => ({}),
    verifyPaymentSignature: () => true,
    verifyWebhookSignature: () => true,
  },
};

const paymentRoutes = require('../routes/paymentRoutes');

function postCreateOrder(app, body) {
  return new Promise((resolve, reject) => {
    const req = {
      url: '/create-order',
      originalUrl: '/api/payments/create-order',
      method: 'POST',
      ip: '127.0.0.1',
      body,
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer student-tok',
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
  app.use('/', paymentRoutes);

  // 1. Unassigned slot remains payment-locked
  let r = await postCreateOrder(app, { bookingId: 'slot-unassigned', bookingCollection: 'Slot_Bookings', serviceType: 'slot' });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'EXPERT_NOT_ASSIGNED');

  // 2. Literal "Unassigned" string remains payment-locked
  r = await postCreateOrder(app, { bookingId: 'slot-literal-unassigned', bookingCollection: 'Slot_Bookings', serviceType: 'slot' });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'EXPERT_NOT_ASSIGNED');

  // 3. Agent-accepted slot (Confirmed + assignedTo + assignedAgentId) unlocks payment
  r = await postCreateOrder(app, { bookingId: 'slot-confirmed-accept', bookingCollection: 'Slot_Bookings', serviceType: 'slot' });
  assert.equal(r.status, 201);
  assert.equal(r.data.success, true);
  assert.ok(r.data.orderId);

  // 4. Confirmed status slot unlocks payment even if assignee name field lags
  r = await postCreateOrder(app, { bookingId: 'slot-confirmed-only-status', bookingCollection: 'Slot_Bookings', serviceType: 'slot' });
  assert.equal(r.status, 201);
  assert.ok(r.data.orderId);

  // 5. Slot with assignedAgentId unlocks payment even while status is Pending
  r = await postCreateOrder(app, { bookingId: 'slot-assigned-agent-id-only', bookingCollection: 'Slot_Bookings', serviceType: 'slot' });
  assert.equal(r.status, 201);
  assert.ok(r.data.orderId);

  console.log('ALL SLOT PAYMENT UNLOCK TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
