'use strict';

/**
 * Comprehensive Task 6 Security Verification Suite:
 * 1. Razorpay test-key flow: server-side amount calculation, tampered amount rejection,
 *    fake checkout & webhook signatures, replayed /verify & webhook idempotency.
 * 2. Express/MongoDB cross-user isolation (form chat, live requests, payments, profile, uploads).
 * 3. Server-side Admin & Agent role enforcement (plus rejection of legacy staticAdminToken).
 * 4. Magic-byte upload validation (%PDF-, PNG/JPEG/WebP) + Rate limits on /api/chat,
 *    /api/remove-bg (for logged-out visitors), and OTP verification routes.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.ENABLE_TEST_RATE_LIMIT = '1';
process.env.RAZORPAY_MODE = 'test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_edufills12345';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_987654321';
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_secret_654321';
process.env.AGENT_OTP_SECRET = 'test-agent-otp-hmac-secret';
process.env.FORM_CHAT_ENCRYPTION_KEY = 'test-form-chat-aes-key';
process.env.CHAT_BURST_LIMIT_MAX = '3';
process.env.BG_REMOVE_BURST_LIMIT_MAX = '2';
process.env.AGENT_OTP_RATE_LIMIT = '3';

const backendDir = path.resolve(__dirname, '..');

// Deterministic test users
const TOKEN_USERS = {
  'stu-a-token': {
    uid: 'uid-student-A',
    name: 'Student A',
    email: 'stua@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'stu-b-token': {
    uid: 'uid-student-B',
    name: 'Student B',
    email: 'stub@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'unverified-admin-token': {
    uid: 'uid-admin-unverified',
    email: 'admin@edufill.com',
    email_verified: false,
    firebase: { sign_in_provider: 'password' },
  },
  'real-admin-token': {
    uid: 'uid-real-admin',
    email: 'admin@edufill.com',
    email_verified: true,
    admin: true,
    firebase: { sign_in_provider: 'google.com' },
  },
  'agent-a-token': {
    uid: 'agent_empA',
    email: 'agenta@edufills.test',
    email_verified: true,
    agent: true,
    employeeId: 'empA',
    mfaVerified: true,
    firebase: { sign_in_provider: 'custom' },
  },
  'agent-b-token': {
    uid: 'agent_empB',
    email: 'agentb@edufills.test',
    email_verified: true,
    agent: true,
    employeeId: 'empB',
    mfaVerified: true,
    firebase: { sign_in_provider: 'custom' },
  },
  'agent-no-mfa-token': {
    uid: 'agent_empA',
    email: 'agenta@edufills.test',
    email_verified: true,
    agent: true,
    employeeId: 'empA',
    mfaVerified: false,
    firebase: { sign_in_provider: 'custom' },
  },
};

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function matches(doc, query = {}) {
  for (const [k, v] of Object.entries(query)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((b) => matches(doc, b))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((b) => matches(doc, b))) return false;
      continue;
    }
    const dv = doc[k];
    if (v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof RegExp)) {
      if ('$in' in v && !v.$in.includes(dv)) return false;
      if ('$ne' in v && dv === v.$ne) return false;
      if ('$lte' in v && !(dv && new Date(dv) <= new Date(v.$lte))) return false;
      continue;
    }
    if (String(dv ?? '') !== String(v ?? '')) return false;
  }
  return true;
}

function makeModel(store, defaultsFn = () => ({})) {
  function wrapSingle(list) {
    const resolveOne = () => (list[0] ? clone(list[0]) : null);
    const q = {
      sort: () => q,
      select: () => q,
      lean: async () => resolveOne(),
      then: (res, rej) => Promise.resolve(resolveOne()).then(res, rej),
    };
    return q;
  }
  function wrapMany(list) {
    let items = [...list];
    const q = {
      sort: () => q,
      skip: (n) => { items = items.slice(n); return q; },
      limit: (n) => { items = items.slice(0, n); return q; },
      select: () => q,
      lean: async () => items.map(clone),
      then: (res, rej) => Promise.resolve(items.map(clone)).then(res, rej),
    };
    return q;
  }
  return {
    findOne: (q = {}) => wrapSingle(store.filter((d) => matches(d, q))),
    findById: (id) => wrapSingle(store.filter((d) => String(d._id) === String(id))),
    find: (q = {}) => wrapMany(store.filter((d) => matches(d, q))),
    countDocuments: async (q = {}) => store.filter((d) => matches(d, q)).length,
    async create(doc) {
      const saved = { _id: crypto.randomBytes(12).toString('hex'), createdAt: new Date(), updatedAt: new Date(), ...defaultsFn(), ...clone(doc) };
      store.push(saved);
      return { ...clone(saved), toObject: () => clone(saved) };
    },
    async findOneAndUpdate(q = {}, update = {}, opts = {}) {
      let found = store.find((d) => matches(d, q));
      if (!found && opts.upsert) {
        found = { _id: crypto.randomBytes(12).toString('hex'), createdAt: new Date(), ...defaultsFn(), ...clone(q) };
        store.push(found);
      }
      if (!found) return null;
      if (update.$set) Object.assign(found, clone(update.$set));
      if (update.$setOnInsert && !found._inserted) Object.assign(found, clone(update.$setOnInsert));
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          if (!Array.isArray(found[k])) found[k] = [];
          if (v && Array.isArray(v.$each)) found[k].push(...clone(v.$each));
          else found[k].push(clone(v));
        }
      }
      if (update.$addToSet) {
        for (const [k, v] of Object.entries(update.$addToSet)) {
          if (!Array.isArray(found[k])) found[k] = [];
          if (!found[k].includes(v)) found[k].push(v);
        }
      }
      found.updatedAt = new Date();
      return { ...clone(found), toObject: () => clone(found) };
    },
    async updateOne(q = {}, update = {}) {
      const found = store.find((d) => matches(d, q));
      if (!found) return { modifiedCount: 0 };
      if (update.$set) Object.assign(found, clone(update.$set));
      if (update.$addToSet) {
        for (const [k, v] of Object.entries(update.$addToSet)) {
          if (!Array.isArray(found[k])) found[k] = [];
          if (!found[k].includes(v)) found[k].push(v);
        }
      }
      return { modifiedCount: 1 };
    },
    async updateMany() { return { modifiedCount: 0 }; },
    async deleteMany() { return { deletedCount: 0 }; },
  };
}

// Seeded test stores (100% in-memory, never touches prod DB)
const slotMap = new Map([
  ['booking-A-1', {
    bookingId: 'booking-A-1',
    userId: 'uid-student-A',
    fullName: 'Student A',
    formType: 'NEET UG',
    exam: 'NEET UG',
    examId: '65f000000000000000000001',
    category: 'General',
    status: 'Confirmed',
    assignedAgentId: 'empA',
    assignedAgentName: 'Agent A',
    paymentStatus: 'Pending',
  }],
]);
const employeesMap = new Map([
  ['empA', { name: 'Agent A', email: 'agenta@edufills.test', active: true, pin: '1111' }],
  ['empB', { name: 'Agent B', email: 'agentb@edufills.test', active: true, pin: '2222' }],
]);

const paymentsStore = [];
const examsStore = [{
  _id: '65f000000000000000000001',
  title: 'NEET UG',
  slug: 'neet-ug',
  category: 'Entrance',
  feeBreakdown: [{ label: 'General', amount: '₹1700' }],
  isPublished: true,
}];
const paymentConfigStore = [{
  key: 'default',
  defaultFillupChargePaise: 5000,
  examPricingConfigs: [{
    examId: '65f000000000000000000001',
    slug: 'neet-ug',
    title: 'NEET UG',
    fillupChargePaise: 5000,
    categoryFeesPaise: { General: 170000 },
  }],
}];
const liveAgentStore = [
  { _id: 'empA', employeeId: 'empA', firebaseUid: 'agent_empA', name: 'Agent A', email: 'agenta@edufills.test', active: true },
  { _id: 'empB', employeeId: 'empB', firebaseUid: 'agent_empB', name: 'Agent B', email: 'agentb@edufills.test', active: true },
];
const liveRequestStore = [
  {
    _id: 'req-A-1',
    userId: 'uid-student-A',
    uid: 'uid-student-A',
    studentUid: 'uid-student-A',
    name: 'Student A',
    exam: 'NEET UG',
    status: 'Searching',
    createdAt: new Date().toISOString(),
  },
];
const chatSessionStore = [];
const customPayStore = [];
const offerStore = [];
const eventStore = [];
const otpStore = [];
const blogStore = [];
const resultStore = [];
const collegeStore = [];

function makeFsCol(map) {
  return {
    where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }), get: async () => ({ empty: true, docs: [] }) }),
    doc: (id) => ({
      id,
      async get() { return { exists: map.has(id), id, data: () => (map.has(id) ? clone(map.get(id)) : undefined) }; },
      async set(p, o = {}) { map.set(id, o.merge && map.has(id) ? { ...map.get(id), ...p } : clone(p)); },
    }),
    async get() {
      const docs = [...map.entries()].map(([id, data]) => ({ id, data: () => clone(data) }));
      return { empty: docs.length === 0, docs };
    },
  };
}

const firestoreMock = {
  collection(name) {
    if (name === 'Slot_Bookings') return makeFsCol(slotMap);
    if (name === 'Employees') return makeFsCol(employeesMap);
    return makeFsCol(new Map());
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'audit-suite-app' }],
  firestore: () => firestoreMock,
  auth: () => ({
    async verifyIdToken(t) {
      if (!TOKEN_USERS[t]) throw new Error('Invalid token');
      return TOKEN_USERS[t];
    },
  }),
};

// Inject mocks before requiring backend routes
require.cache[require.resolve('firebase-admin', { paths: [backendDir] })] = { loaded: true, exports: firebaseAdminMock };
require.cache[require.resolve('razorpay', { paths: [backendDir] })] = {
  loaded: true,
  exports: class FakeRazorpay {
    constructor() {
      this.orders = {
        async create({ amount, currency, receipt, notes }) {
          return { id: `order_test${crypto.randomBytes(4).toString('hex')}`, amount, currency, receipt, notes };
        },
      };
    }
  },
};
require.cache[require.resolve(path.join(backendDir, 'models/Payment.js'))] = { loaded: true, exports: makeModel(paymentsStore) };
require.cache[require.resolve(path.join(backendDir, 'models/PaymentConfig.js'))] = { loaded: true, exports: makeModel(paymentConfigStore) };
require.cache[require.resolve(path.join(backendDir, 'models/CustomPaymentRequest.js'))] = { loaded: true, exports: makeModel(customPayStore) };
require.cache[require.resolve(path.join(backendDir, 'models/Exam.js'))] = { loaded: true, exports: makeModel(examsStore) };
const LiveRequestMock = makeModel(liveRequestStore);
LiveRequestMock.STATUS = {
  SEARCHING: 'Searching',
  OFFERED: 'Offered',
  ACCEPTED: 'Accepted',
  IN_PROGRESS: 'In Progress',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  BUSY_TIMEOUT: 'BusyTimeout',
};
require.cache[require.resolve(path.join(backendDir, 'models/LiveAgent.js'))] = { loaded: true, exports: makeModel(liveAgentStore) };
require.cache[require.resolve(path.join(backendDir, 'models/LiveRequest.js'))] = { loaded: true, exports: LiveRequestMock };
require.cache[require.resolve(path.join(backendDir, 'models/LiveOffer.js'))] = { loaded: true, exports: makeModel(offerStore) };
require.cache[require.resolve(path.join(backendDir, 'models/LiveRequestEvent.js'))] = { loaded: true, exports: makeModel(eventStore) };
require.cache[require.resolve(path.join(backendDir, 'models/AgentLoginOtp.js'))] = { loaded: true, exports: makeModel(otpStore) };
require.cache[require.resolve(path.join(backendDir, 'models/FormChatSession.js'))] = { loaded: true, exports: makeModel(chatSessionStore, () => ({ messages: [] })) };
require.cache[require.resolve(path.join(backendDir, 'models/Blog.js'))] = { loaded: true, exports: makeModel(blogStore) };
require.cache[require.resolve(path.join(backendDir, 'models/ExamResult.js'))] = { loaded: true, exports: makeModel(resultStore) };
require.cache[require.resolve(path.join(backendDir, 'models/SavedResult.js'))] = { loaded: true, exports: makeModel([]) };
require.cache[require.resolve(path.join(backendDir, 'models/SavedExam.js'))] = { loaded: true, exports: makeModel([]) };
require.cache[require.resolve(path.join(backendDir, 'models/College.js'))] = { loaded: true, exports: makeModel(collegeStore) };

const paymentRoutes = require(path.join(backendDir, 'routes/paymentRoutes.js'));
const formChatRoutes = require(path.join(backendDir, 'routes/formChatRoutes.js'));
const liveConnectRoutes = require(path.join(backendDir, 'routes/liveConnectRoutes.js'));
const profileRoutes = require(path.join(backendDir, 'routes/profileRoutes.js'));
const blogRoutes = require(path.join(backendDir, 'routes/blogRoutes.js'));
const examRoutes = require(path.join(backendDir, 'routes/examRoutes.js'));
const resultRoutes = require(path.join(backendDir, 'routes/resultRoutes.js'));
const notificationRoutes = require(path.join(backendDir, 'routes/notificationRoutes.js'));
const collegeRoutes = require(path.join(backendDir, 'routes/collegeRoutes.js'));
const toolsSubscriptionRoutes = require(path.join(backendDir, 'routes/toolsSubscriptionRoutes.js'));
const bgRemoveRoutes = require(path.join(backendDir, 'routes/bgRemoveRoutes.js'));
const chatRoutes = require(path.join(backendDir, 'routes/chatRoutes.js'));
const { isPdfBuffer } = require(path.join(backendDir, 'utils/fileSignature.js'));

function signCheckout(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function signWebhook(rawStr) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawStr)
    .digest('hex');
}

async function run() {
  const app = express();
  app.locals.firestore = firestoreMock;

  app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), ...paymentRoutes.webhookHandler);
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/payments', paymentRoutes);
  app.use('/api/form-chat', formChatRoutes);
  app.use('/api/live', liveConnectRoutes);
  app.use('/api/profile', profileRoutes);
  app.use('/api/blogs', blogRoutes);
  app.use('/api/exams', examRoutes);
  app.use('/api/admin/results', resultRoutes.adminRouter);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/colleges', collegeRoutes);
  app.use('/api/tools-subscription', toolsSubscriptionRoutes);
  app.use('/api/remove-bg', bgRemoveRoutes);
  app.use('/api/chat', chatRoutes);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // ── 1. RAZORPAY TEST FLOW: TAMPERED AMOUNT, FAKE SIGS, REPLAYS ───────────
    const orderRes = await fetch(`${base}/api/payments/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-a-token' },
      body: JSON.stringify({
        bookingId: 'booking-A-1',
        bookingCollection: 'Slot_Bookings',
        amount: 100, // Client tries tampering to Rs 1!
        amountPaise: 100,
      }),
    });
    const orderJson = await orderRes.json();
    assert.equal(orderRes.status, 201);
    assert.ok(orderJson.keyId.startsWith('rzp_test_'), 'Must use Razorpay test key');
    assert.equal(orderJson.amount, 175000, 'Server must ignore client amount=100 and compute 1700+50 = 175000 paise');
    console.log('PASS | 1. Tampered client amount=100 ignored; server calculated 175000 paise with rzp_test_* key');

    // Cross-user checkout hijack rejected
    const crossOrder = await fetch(`${base}/api/payments/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-b-token' },
      body: JSON.stringify({ bookingId: 'booking-A-1', bookingCollection: 'Slot_Bookings' }),
    });
    assert.equal(crossOrder.status, 403);

    // Fake Razorpay checkout signature rejected
    const fakeVerify = await fetch(`${base}/api/payments/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-a-token' },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: 'pay_testFake001',
        razorpay_signature: 'a'.repeat(64),
      }),
    });
    assert.equal(fakeVerify.status, 400);

    // Cross-user /verify rejected
    const crossVerify = await fetch(`${base}/api/payments/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-b-token' },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: 'pay_testReal001',
        razorpay_signature: signCheckout(orderJson.orderId, 'pay_testReal001'),
      }),
    });
    assert.equal(crossVerify.status, 403);

    // Valid signature passes, replay returns alreadyPaid: true idempotently
    const goodSig = signCheckout(orderJson.orderId, 'pay_testReal001');
    const goodVerify = await fetch(`${base}/api/payments/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-a-token' },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: 'pay_testReal001',
        razorpay_signature: goodSig,
      }),
    });
    const goodVerifyJson = await goodVerify.json();
    assert.equal(goodVerify.status, 200);
    assert.equal(goodVerifyJson.alreadyPaid, false);

    const replayVerify = await fetch(`${base}/api/payments/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-a-token' },
      body: JSON.stringify({
        razorpay_order_id: orderJson.orderId,
        razorpay_payment_id: 'pay_testReal001',
        razorpay_signature: goodSig,
      }),
    });
    const replayVerifyJson = await replayVerify.json();
    assert.equal(replayVerify.status, 200);
    assert.equal(replayVerifyJson.alreadyPaid, true);

    // Webhook fake signature -> 400; tampered low amount -> 400; replay -> duplicate: true
    const badWhBody = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_wh001', order_id: orderJson.orderId, amount: 175000, currency: 'INR' } } },
    });
    const badWh = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'f'.repeat(64) },
      body: badWhBody,
    });
    assert.equal(badWh.status, 400);

    // Create second unpaid order to test tampered webhook amount < expected amount
    paymentsStore.push({
      _id: 'pay-low-wh',
      paymentId: 'PAY-LOW',
      razorpayOrderId: 'order_test_lowwh',
      studentUid: 'uid-student-A',
      bookingId: 'booking-low',
      amount: 175000,
      currency: 'INR',
      status: 'created',
      processedWebhookEvents: [],
    });
    const lowWhBody = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_low1', order_id: 'order_test_lowwh', amount: 100, currency: 'INR' } } },
    });
    const lowWh = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signWebhook(lowWhBody), 'x-razorpay-event-id': 'evt_low_1' },
      body: lowWhBody,
    });
    assert.equal(lowWh.status, 400);

    const goodWhBody = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_testReal001', order_id: orderJson.orderId, amount: 175000, currency: 'INR', method: 'upi' } } },
    });
    const goodWh = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signWebhook(goodWhBody), 'x-razorpay-event-id': 'evt_dup_1' },
      body: goodWhBody,
    });
    assert.equal(goodWh.status, 200);
    const replayWh = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signWebhook(goodWhBody), 'x-razorpay-event-id': 'evt_dup_1' },
      body: goodWhBody,
    });
    const replayWhJson = await replayWh.json();
    assert.equal(replayWh.status, 200);
    assert.equal(replayWhJson.duplicate, true);
    console.log('PASS | 2. Fake checkout/webhook signatures, low-amount webhook, cross-user payment & replays all handled safely');

    // ── 2. CROSS-USER ISOLATION ACROSS FORM CHAT, LIVE CONNECT, PROFILE ─────
    const chatSendA = await fetch(`${base}/api/form-chat/booking-A-1/message?collection=Slot_Bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-a-token' },
      body: JSON.stringify({ kind: 'text', text: 'Hello from A' }),
    });
    assert.equal(chatSendA.status, 201);

    const chatReadB = await fetch(`${base}/api/form-chat/booking-A-1?collection=Slot_Bookings`, {
      headers: { Authorization: 'Bearer stu-b-token' },
    });
    assert.equal(chatReadB.status, 403);

    const chatWriteB = await fetch(`${base}/api/form-chat/booking-A-1/message?collection=Slot_Bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-b-token' },
      body: JSON.stringify({ kind: 'text', text: 'Hijack attempt' }),
    });
    assert.equal(chatWriteB.status, 403);

    const shareDocsB = await fetch(`${base}/api/live/student/bookings/booking-A-1/share-documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-b-token' },
      body: JSON.stringify({ bookingCollection: 'Slot_Bookings', documents: { aadharUrl: 'https://example.com/a.jpg' } }),
    });
    assert.equal(shareDocsB.status, 403);

    const cancelReqB = await fetch(`${base}/api/live/student/request/req-A-1/cancel`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer stu-b-token' },
    });
    assert.ok([403, 404, 409].includes(cancelReqB.status), 'Cross-user cancel must fail without modifying target');
    assert.equal(liveRequestStore[0].status, 'Searching', 'Student A request must stay untouched');

    const agentCrossAccept = await fetch(`${base}/api/live/agent/empA/request/req-A-1/accept`, {
      method: 'POST',
      headers: { Authorization: 'Bearer agent-b-token' },
    });
    assert.equal(agentCrossAccept.status, 403);

    const agentNoMfa = await fetch(`${base}/api/live/agent/empA/offers`, {
      headers: { Authorization: 'Bearer agent-no-mfa-token' },
    });
    assert.equal(agentNoMfa.status, 403);

    const profileCross = await fetch(`${base}/api/profile/forms/req-A-1`, {
      headers: { Authorization: 'Bearer stu-b-token' },
    });
    assert.equal(profileCross.status, 404);

    const myPayB = await (await fetch(`${base}/api/payments/my`, { headers: { Authorization: 'Bearer stu-b-token' } })).json();
    assert.equal(myPayB.payments.length, 0);
    console.log('PASS | 3. Cross-user isolation enforced across form-chat, live-connect, agent MFA/ownership, profile & payments');

    // ── 3. ALL ADMIN & AGENT ROUTES ENFORCE SERVER-SIDE ROLE (NO STATIC TOKEN) ──
    const adminEndpoints = [
      ['GET', '/api/colleges/admin-search'],
      ['GET', '/api/blogs/admin'],
      ['GET', '/api/exams/admin'],
      ['GET', '/api/admin/results'],
      ['POST', '/api/notifications/send'],
      ['GET', '/api/tools-subscription/admin/overview'],
      ['GET', '/api/live/admin/requests'],
      ['GET', '/api/profile/admin/users'],
      ['GET', '/api/payments/dashboard/summary'],
      ['PATCH', '/api/payments/dashboard/config'],
    ];

    for (const [method, urlPath] of adminEndpoints) {
      const noAuth = await fetch(`${base}${urlPath}`, { method });
      assert.equal(noAuth.status, 401, `${method} ${urlPath} must reject unauth (401)`);

      const stuTry = await fetch(`${base}${urlPath}`, { method, headers: { Authorization: 'Bearer stu-a-token' } });
      assert.equal(stuTry.status, 403, `${method} ${urlPath} must reject student (403)`);

      const staticTry = await fetch(`${base}${urlPath}`, { method, headers: { Authorization: 'Bearer super-secure-admin-token-value-123456' } });
      assert.equal(staticTry.status, 401, `${method} ${urlPath} must reject static bearer token (401)`);

      const unverifiedAdm = await fetch(`${base}${urlPath}`, { method, headers: { Authorization: 'Bearer unverified-admin-token' } });
      assert.equal(unverifiedAdm.status, 403, `${method} ${urlPath} must reject unverified admin email (403)`);
    }
    console.log('PASS | 4. All 10 admin/dashboard endpoints enforce verified server-side role & reject static tokens');

    // ── 4. UPLOAD MAGIC BYTES & PUBLIC/OTP RATE LIMITERS ─────────────────────
    const fakeImgChat = await fetch(`${base}/api/form-chat/booking-A-1/message?collection=Slot_Bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stu-a-token' },
      body: JSON.stringify({
        kind: 'image',
        imageDataUrl: `data:image/png;base64,${Buffer.from('NOT_A_REAL_PNG_FILE_BODY').toString('base64')}`,
      }),
    });
    assert.equal(fakeImgChat.status, 400);

    assert.equal(isPdfBuffer(Buffer.from('%PDF-1.7\n...')), true);
    assert.equal(isPdfBuffer(Buffer.from('<html>not a pdf</html>')), false);

    // /api/remove-bg: logged-out visitor works until bad payload (400) or rate limit (429)
    process.env.REMOVE_BG_API_KEY = 'dummy-test-key-only';
    const badMagicBg = await fetch(`${base}/api/remove-bg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: Buffer.from('FAKE_NOT_IMAGE_BYTES').toString('base64') }),
    });
    assert.equal(badMagicBg.status, 400);
    const badMagicBg2 = await fetch(`${base}/api/remove-bg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: Buffer.from('FAKE_NOT_IMAGE_BYTES').toString('base64') }),
    });
    assert.equal(badMagicBg2.status, 400);
    const throttledBg = await fetch(`${base}/api/remove-bg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: Buffer.from('FAKE_NOT_IMAGE_BYTES').toString('base64') }),
    });
    assert.equal(throttledBg.status, 429, '/api/remove-bg burst limiter must trigger 429 on 3rd request');

    // /api/chat rate limit triggers 429 after CHAT_BURST_LIMIT_MAX=3
    for (let i = 0; i < 3; i++) {
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'hi' }),
      });
    }
    const throttledChat = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    assert.equal(throttledChat.status, 429, '/api/chat burst limiter must trigger 429');

    // /agent/verify-otp rate limit triggers 429 after AGENT_OTP_RATE_LIMIT=3
    for (let i = 0; i < 3; i++) {
      await fetch(`${base}/api/live/agent/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: 'c1', otp: '123456' }),
      });
    }
    const throttledOtp = await fetch(`${base}/api/live/agent/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: 'c1', otp: '123456' }),
    });
    assert.equal(throttledOtp.status, 429, '/agent/verify-otp rate limiter must trigger 429');

    console.log('PASS | 5. Magic-byte validation + rate limiters verified for /api/chat, /api/remove-bg, OTP & PDF');
    console.log('\nALL_SECURITY_AUDIT_SUITE_TESTS_PASSED');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('SECURITY_AUDIT_SUITE_FAILED:', err);
  process.exit(1);
});
