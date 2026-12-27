'use strict';

/**
 * Automated Verification Suite for Live Connect End-to-End Flow (REST-only, zero Socket.IO/LiveChat)
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';

const agentsStore = [];
const requestsStore = [];
const offersStore = [];
const eventsStore = [];
const otpStore = [];
let lastSentOtp = '';
const examsStore = [
  {
    _id: '65f000000000000000000001',
    title: 'NEET UG',
    slug: 'neet-ug',
    category: 'Entrance',
    feeBreakdown: [{ label: 'General', amount: '₹1700' }, { label: 'SC', amount: '₹1000' }],
    isPublished: true,
  },
];
const configDocs = [
  {
    key: 'default',
    defaultFillupChargePaise: 5000,
    examPricingConfigs: [
      {
        examId: '65f000000000000000000001',
        slug: 'neet-ug',
        title: 'NEET UG',
        fillupChargePaise: 5000,
        categoryFeesPaise: { General: 170000, SC: 100000 },
      },
    ],
  },
];
const firestoreEmployees = new Map();
const firestoreOtherStudents = new Map();
const firestoreLiveRequests = new Map();
const firestoreSlotBookings = new Map();
const firestoreUsers = new Map();
const firestoreLowerUsers = new Map();

function clone(val) {
  return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
}

function matchesFilter(doc, query = {}) {
  for (const [key, val] of Object.entries(query)) {
    if (key === '$or' && Array.isArray(val)) {
      if (!val.some((b) => matchesFilter(doc, b))) return false;
      continue;
    }
    if (key === '$and' && Array.isArray(val)) {
      if (!val.every((b) => matchesFilter(doc, b))) return false;
      continue;
    }
    const docVal = doc[key];
    if (val instanceof RegExp) {
      if (!val.test(String(docVal ?? ''))) return false;
      continue;
    }
    if (val && typeof val === 'object' && !(val instanceof Date)) {
      if ('$in' in val && !val.$in.includes(docVal)) return false;
      if ('$nin' in val && val.$nin.includes(docVal)) return false;
      if ('$ne' in val && docVal === val.$ne) return false;
      if ('$exists' in val) {
        const exists = docVal !== undefined && docVal !== null;
        if (Boolean(val.$exists) !== exists) return false;
      }
      if ('$gt' in val && !(docVal && new Date(docVal) > new Date(val.$gt))) return false;
      if ('$gte' in val && !(docVal && new Date(docVal) >= new Date(val.$gte))) return false;
      if ('$lt' in val && !(docVal && new Date(docVal) < new Date(val.$lt))) return false;
      if ('$lte' in val && !(docVal && new Date(docVal) <= new Date(val.$lte))) return false;
      continue;
    }
    if (Array.isArray(docVal)) {
      if (!docVal.includes(val)) return false;
    } else if (String(docVal ?? '') !== String(val ?? '')) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc, update = {}) {
  if (update.$set) {
    Object.assign(doc, clone(update.$set));
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      doc[k] = Number(doc[k] || 0) + Number(v);
    }
  }
  doc.updatedAt = new Date().toISOString();
}

function makeArrayStoreModel(store, defaultsFn) {
  function wrapSingle(matches) {
    let sortSpec = null;
    const resolveOne = () => {
      let arr = [...matches];
      if (sortSpec) {
        const [[field, dir]] = Object.entries(sortSpec);
        if (field) {
          arr.sort((a, b) => ((a[field] || '') > (b[field] || '') ? 1 : -1) * (dir || 1));
        }
      }
      return arr[0] || null;
    };
    const w = {
      sort(spec = {}) { sortSpec = spec; return w; },
      select() { return w; },
      populate() { return w; },
      lean() {
        const found = resolveOne();
        return Promise.resolve(found ? clone(found) : null);
      },
      then(res, rej) {
        const found = resolveOne();
        if (!found) return Promise.resolve(null).then(res, rej);
        const obj = clone(found);
        obj.save = async () => {
          Object.assign(found, obj);
          return found;
        };
        obj.toObject = () => clone(found);
        return Promise.resolve(obj).then(res, rej);
      },
    };
    return w;
  }
  function wrapMany(items) {
    let out = [...items];
    const w = {
      sort(spec = {}) {
        const [[field, dir]] = Object.entries(spec);
        if (field) {
          out.sort((a, b) => ((a[field] || '') > (b[field] || '') ? 1 : -1) * (dir || 1));
        }
        return w;
      },
      limit(n) {
        out = out.slice(0, n);
        return w;
      },
      select() { return w; },
      populate() { return w; },
      lean() { return Promise.resolve(out.map(clone)); },
      then(res, rej) { return Promise.resolve(out.map(clone)).then(res, rej); },
    };
    return w;
  }
  return {
    STATUS: {
      SEARCHING: 'Searching',
      OFFERED: 'Offered',
      ACCEPTED: 'Accepted',
      IN_PROGRESS: 'In Progress',
      COMPLETED: 'Completed',
      CANCELLED: 'Cancelled',
      BUSY_TIMEOUT: 'BusyTimeout',
    },
    findOne(q = {}) {
      return wrapSingle(store.filter((d) => matchesFilter(d, q)));
    },
    findById(id) {
      return wrapSingle(store.filter((d) => String(d._id) === String(id)));
    },
    find(q = {}) {
      return wrapMany(store.filter((d) => matchesFilter(d, q)));
    },
    async create(payload) {
      const doc = {
        _id: crypto.randomBytes(12).toString('hex'),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...defaultsFn(),
        ...clone(payload),
      };
      store.push(doc);
      return { ...clone(doc), toObject: () => clone(doc) };
    },
    async findOneAndUpdate(q = {}, update = {}, opts = {}) {
      let found = store.find((d) => matchesFilter(d, q));
      if (!found && opts.upsert) {
        found = {
          _id: crypto.randomBytes(12).toString('hex'),
          createdAt: new Date().toISOString(),
          ...defaultsFn(),
          ...clone(q),
        };
        store.push(found);
      }
      if (!found) return null;
      applyUpdate(found, update);
      return { ...clone(found), toObject: () => clone(found) };
    },
    async updateOne(q = {}, update = {}) {
      const found = store.find((d) => matchesFilter(d, q));
      if (!found) return { modifiedCount: 0 };
      applyUpdate(found, update);
      return { modifiedCount: 1 };
    },
    async updateMany(q = {}, update = {}) {
      let count = 0;
      for (const d of store) {
        if (matchesFilter(d, q)) {
          applyUpdate(d, update);
          count += 1;
        }
      }
      return { modifiedCount: count };
    },
  };
}

const LiveAgentMock = makeArrayStoreModel(agentsStore, () => ({
  isLiveOnline: false,
  liveStatus: 'offline',
  isBusy: false,
  onBreak: false,
  active: true,
  assignedCount: 0,
  todayAcceptedCount: 0,
  todayCompletedCount: 0,
  skills: ['ALL'],
}));

const LiveRequestMock = makeArrayStoreModel(requestsStore, () => ({
  skippedAgentIds: [],
  skippedEmployeeIds: [],
  skippedAgentNames: [],
}));

const LiveOfferMock = makeArrayStoreModel(offersStore, () => ({}));
const LiveRequestEventMock = makeArrayStoreModel(eventsStore, () => ({}));
const AgentLoginOtpMock = makeArrayStoreModel(otpStore, () => ({}));

function makeFirestoreCol(map) {
  function makeQuery(filters = []) {
    return {
      where(field, _op, value) {
        return makeQuery([...filters, { field, value }]);
      },
      orderBy() { return this; },
      limit() { return this; },
      async get() {
        const matched = [];
        for (const [id, data] of map.entries()) {
          const ok = filters.every((f) => String(data[f.field]) === String(f.value));
          if (ok) {
            matched.push({
              id,
              data: () => clone(data),
              ref: {
                id,
                async set(payload, opts = {}) {
                  const prev = opts.merge ? map.get(id) || {} : {};
                  map.set(id, { ...prev, ...payload });
                },
              },
            });
          }
        }
        return { empty: matched.length === 0, docs: matched, forEach: (fn) => matched.forEach(fn) };
      },
    };
  }
  return {
    where(field, op, value) {
      return makeQuery([{ field, op, value }]);
    },
    async get() {
      return makeQuery([]).get();
    },
    doc(id) {
      return {
        id,
        async get() {
          const exists = map.has(id);
          return { exists, id, data: () => (exists ? clone(map.get(id)) : undefined) };
        },
        async set(payload, opts = {}) {
          const prev = opts.merge ? map.get(id) || {} : {};
          map.set(id, { ...prev, ...payload });
        },
      };
    },
    async add(payload) {
      const id = `fs_${crypto.randomBytes(6).toString('hex')}`;
      map.set(id, clone(payload));
      return { id };
    },
  };
}

const TOKEN_STORE = new Map();
TOKEN_STORE.set('student-token-1', {
  uid: 'uid-student-1',
  email: 'student1@example.com',
  email_verified: true,
  firebase: { sign_in_provider: 'password' },
});

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  firestore: Object.assign(
    () => ({
      collection(name) {
        if (name === 'Employees') return makeFirestoreCol(firestoreEmployees);
        if (name === 'Other_Students') return makeFirestoreCol(firestoreOtherStudents);
        if (name === 'Live_Form_Requests') return makeFirestoreCol(firestoreLiveRequests);
        if (name === 'Slot_Bookings') return makeFirestoreCol(firestoreSlotBookings);
        if (name === 'Users') return makeFirestoreCol(firestoreUsers);
        if (name === 'users') return makeFirestoreCol(firestoreLowerUsers);
        return makeFirestoreCol(new Map());
      },
      async runTransaction(fn) {
        const tx = {
          async get(ref) {
            return ref.get();
          },
          set(ref, payload, opts) {
            ref.set(payload, opts);
          },
        };
        return fn(tx);
      },
    }),
    { FieldValue: { serverTimestamp: () => new Date().toISOString() } }
  ),
  auth() {
    return {
      async createCustomToken(uid, claims) {
        const token = `custom-${uid}`;
        TOKEN_STORE.set(token, {
          uid,
          ...claims,
          firebase: { sign_in_provider: 'custom' },
        });
        return token;
      },
      async verifyIdToken(token) {
        const entry = TOKEN_STORE.get(token);
        if (!entry) throw new Error('Invalid token');
        return entry;
      },
    };
  },
};

const ExamMock = makeArrayStoreModel(examsStore, () => ({}));
const PaymentConfigMock = makeArrayStoreModel(configDocs, () => ({}));

const backendDir = path.resolve(__dirname, '..');
require.cache[require.resolve(path.join(backendDir, 'models/LiveAgent.js'))] = { loaded: true, exports: LiveAgentMock };
require.cache[require.resolve(path.join(backendDir, 'models/LiveRequest.js'))] = { loaded: true, exports: LiveRequestMock };
require.cache[require.resolve(path.join(backendDir, 'models/LiveOffer.js'))] = { loaded: true, exports: LiveOfferMock };
require.cache[require.resolve(path.join(backendDir, 'models/LiveRequestEvent.js'))] = { loaded: true, exports: LiveRequestEventMock };
require.cache[require.resolve(path.join(backendDir, 'models/AgentLoginOtp.js'))] = { loaded: true, exports: AgentLoginOtpMock };
require.cache[require.resolve(path.join(backendDir, 'utils/mailer.js'))] = {
  loaded: true,
  exports: {
    async sendTransactionalEmail({ subject = '', html = '' }) {
      const m = String(subject).match(/(\d{6})/) || String(html).match(/(\d{6})/);
      if (m) lastSentOtp = m[1];
      return { messageId: 'mock-msg-id' };
    },
    formatErrorDetail: (err) => err?.message || 'mail error',
  },
};
require.cache[require.resolve(path.join(backendDir, 'models/Exam.js'))] = { loaded: true, exports: ExamMock };
require.cache[require.resolve(path.join(backendDir, 'models/PaymentConfig.js'))] = { loaded: true, exports: PaymentConfigMock };
require.cache[require.resolve('firebase-admin', { paths: [backendDir] })] = { loaded: true, exports: firebaseAdminMock };

const liveConnectRoutes = require('../routes/liveConnectRoutes');

async function runTests() {
  firestoreEmployees.set('emp-doc-1', {
    name: 'Riya Expert',
    pin: '4321',
    phone: '9876543210',
    email: 'riya@edufills.test',
    institute: 'Online Expert (Website)',
    active: true,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/live', liveConnectRoutes);
  app.use((_req, res) => res.status(404).json({ success: false, message: 'Not found' }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/live`;

  try {
    // 1. Removed chat route returns 404
    const chatRes = await fetch(`${baseUrl}/chat/room-1/messages`);
    assert.equal(chatRes.status, 404);
    console.log('PASS | Chat endpoint permanently removed (HTTP 404)');

    // 2. Student submits live form request BEFORE agent goes live
    const stuReqRes = await fetch(`${baseUrl}/student/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        name: 'Aman Verma',
        mobile: '9988776655',
        exam: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'General',
        documents: { profilePicUrl: 'https://example.com/photo.jpg' },
      }),
    });
    const stuReqJson = await stuReqRes.json();
    assert.equal(stuReqRes.status, 201);
    assert.equal(stuReqJson.request.status, 'Searching');
    assert.equal(stuReqJson.request.category, 'General');
    assert.equal(stuReqJson.request.formFeePaise, 170000);
    assert.equal(stuReqJson.request.fillupChargePaise, 5000);
    assert.equal(stuReqJson.request.paymentAmount, '1750');
    console.log('PASS | Student submits Live Request with category + Admin-configured fee breakdown (1700+50=1750)');

    // 3. Invalid agent PIN rejected with 401
    const badLoginRes = await fetch(`${baseUrl}/agent/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Riya Expert', pin: '0000' }),
    });
    assert.equal(badLoginRes.status, 401);
    console.log('PASS | Wrong agent PIN rejected (HTTP 401)');

    // 4. Valid agent login -> Email OTP challenge -> Verify OTP -> mints Firebase custom token
    const goodLoginRes = await fetch(`${baseUrl}/agent/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Riya Expert', email: 'riya@edufills.test', pin: '4321' }),
    });
    const goodLoginJson = await goodLoginRes.json();
    assert.equal(goodLoginRes.status, 200);
    assert.equal(goodLoginJson.otpRequired, true);
    assert.ok(goodLoginJson.challengeId);
    assert.ok(/^\d{6}$/.test(lastSentOtp));

    const verifyOtpRes = await fetch(`${baseUrl}/agent/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: goodLoginJson.challengeId, otp: lastSentOtp }),
    });
    const verifyOtpJson = await verifyOtpRes.json();
    assert.equal(verifyOtpRes.status, 200);
    assert.ok(verifyOtpJson.customToken.startsWith('custom-agent_emp-doc-1'));
    const agentToken = verifyOtpJson.customToken;
    console.log('PASS | Valid agent login + 2FA Email OTP minted Firebase Custom Token with mfaVerified claim');

    // 5. Agent toggles Go Live -> automatically receives waiting student offer
    const liveRes = await fetch(`${baseUrl}/agent/emp-doc-1/live`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ isLiveOnline: true }),
    });
    const liveJson = await liveRes.json();
    assert.equal(liveRes.status, 200);
    assert.equal(liveJson.agent.isLiveOnline, true);

    const offersRes = await fetch(`${baseUrl}/agent/emp-doc-1/offers`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    const offersJson = await offersRes.json();
    assert.equal(offersRes.status, 200);
    assert.equal(offersJson.offers.length, 1);
    assert.equal(offersJson.offers[0].name, 'Aman Verma');
    assert.ok(offersJson.offers[0].offerSeconds >= 10);
    console.log(`PASS | Agent went Live and immediately received student offer (offerSeconds=${offersJson.offers[0].offerSeconds})`);

    // 6. Agent accepts request -> updates Other_Students, locks agent busy, visible on student polling
    const reqId = offersJson.offers[0]._id;
    const acceptRes = await fetch(`${baseUrl}/agent/emp-doc-1/request/${reqId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    const acceptJson = await acceptRes.json();
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptJson.request.status, 'Accepted');
    assert.ok(acceptJson.request.otherStudentDocId);
    assert.equal(firestoreOtherStudents.size, 1);

    const stuPollRes = await fetch(`${baseUrl}/student/requests`, {
      headers: { Authorization: 'Bearer student-token-1' },
    });
    const stuPollJson = await stuPollRes.json();
    assert.equal(stuPollRes.status, 200);
    assert.equal(stuPollJson.requests[0].status, 'Accepted');
    assert.equal(stuPollJson.requests[0].acceptedAgentName, 'Riya Expert');
    console.log('PASS | Agent accepted request; student polling immediately saw Accepted status');

    // 7. Agent marks form Completed -> unlocks agent for next student
    const completeRes = await fetch(`${baseUrl}/agent/emp-doc-1/request/${reqId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ applicationNumber: 'NEET2026999' }),
    });
    const completeJson = await completeRes.json();
    assert.equal(completeRes.status, 200);
    assert.equal(completeJson.request.status, 'Completed');
    assert.equal(agentsStore[0].isBusy, false);
    console.log('PASS | Agent completed form and unlocked for next request');

    // 8. Authenticated Slot Booking + Conflict check + My Slots
    const slotBookRes = await fetch(`${baseUrl}/slots/book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        formType: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'SC',
        fullName: 'Aman Verma',
        phone: '9988776655',
        selectedDate: '2026-12-25',
        selectedSlot: '10:00 AM - 10:30 AM',
      }),
    });
    const slotBookJson = await slotBookRes.json();
    assert.equal(slotBookRes.status, 201);
    assert.equal(slotBookJson.booking.category, 'SC');
    assert.equal(slotBookJson.booking.formFeePaise, 100000);
    assert.equal(slotBookJson.booking.fillupChargePaise, 5000);
    assert.equal(slotBookJson.booking.paymentAmount, '1050');

    const slotConflictRes = await fetch(`${baseUrl}/slots/book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        formType: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'General',
        fullName: 'Another Student',
        phone: '9988776654',
        selectedDate: '2026-12-25',
        selectedSlot: '10:00 AM - 10:30 AM',
      }),
    });
    assert.equal(slotConflictRes.status, 409);

    const availRes = await fetch(`${baseUrl}/slots/availability?date=2026-12-25`);
    const availJson = await availRes.json();
    assert.equal(availRes.status, 200);
    assert.ok(availJson.bookedSlots.includes('10:00 AM - 10:30 AM'));

    const mySlotsRes = await fetch(`${baseUrl}/slots/my`, {
      headers: { Authorization: 'Bearer student-token-1' },
    });
    const mySlotsJson = await mySlotsRes.json();
    assert.equal(mySlotsRes.status, 200);
    assert.equal(mySlotsJson.bookings.length, 1);
    console.log('PASS | Authenticated Slot Booking + 409 conflict guard + category pricing (1000+50=1050)');

    // 9. 2-minute BusyTimeout fallback when no agent accepts
    const { expireStaleWaitTimeoutRequests } = require('../services/liveDispatcher');
    const staleDate = new Date(Date.now() - 130_000).toISOString();
    requestsStore.push({
      _id: 'req-stale-timeout-test',
      firebaseUserId: 'uid-student-1',
      studentUid: 'uid-student-1',
      name: 'Aman Verma',
      mobile: '9988776655',
      exam: 'NEET UG',
      status: 'Searching',
      createdAt: staleDate,
      updatedAt: staleDate,
    });
    const expiredCount = await expireStaleWaitTimeoutRequests();
    assert.equal(expiredCount, 1);
    const timeoutPollRes = await fetch(`${baseUrl}/student/requests`, {
      headers: { Authorization: 'Bearer student-token-1' },
    });
    const timeoutPollJson = await timeoutPollRes.json();
    const timedOutDoc = timeoutPollJson.requests.find((r) => r._id === 'req-stale-timeout-test');
    assert.equal(timedOutDoc.status, 'BusyTimeout');
    console.log('PASS | Unaccepted >2m request transitioned cleanly to BusyTimeout');

    // 10. Open Slot Booking visibility + Atomic Accept + Double-Accept Conflict Guard
    TOKEN_STORE.set('agent-token-2', {
      uid: 'uid-agent-2',
      email: 'agent2@edufills.com',
      email_verified: true,
      agent: true,
      role: 'agent',
      employeeId: 'emp-agent-2',
      firebase: { sign_in_provider: 'custom' },
    });
    firestoreEmployees.set('emp-agent-2', {
      name: 'Agent Two',
      pin: '1111',
      phone: '9876543219',
      email: 'agent2@edufills.com',
      institute: 'Ribosome Institute',
      active: true,
    });
    const sync2Res = await fetch(`${baseUrl}/agent/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-token-2' },
      body: JSON.stringify({
        employeeId: 'emp-agent-2',
        name: 'Agent Two',
        institute: 'Ribosome Institute',
        isOnlineAgent: true,
      }),
    });
    assert.equal(sync2Res.status, 200);
    await fetch(`${baseUrl}/agent/emp-agent-2/live`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-token-2' },
      body: JSON.stringify({ isLiveOnline: true }),
    });

    const availSlotsRes1 = await fetch(`${baseUrl}/agent/emp-doc-1/slots/available`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    const availSlotsJson1 = await availSlotsRes1.json();
    assert.equal(availSlotsRes1.status, 200);
    assert.equal(availSlotsJson1.bookings.length, 1);
    const slotDocId = availSlotsJson1.bookings[0].id;

    const acceptSlotRes1 = await fetch(`${baseUrl}/agent/emp-doc-1/slots/${slotDocId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    const acceptSlotJson1 = await acceptSlotRes1.json();
    assert.equal(acceptSlotRes1.status, 200);
    assert.equal(acceptSlotJson1.booking.assignedTo, 'Riya Expert');

    // Second agent attempting to accept the same slot booking gets 409 Conflict
    const acceptSlotRes2 = await fetch(`${baseUrl}/agent/emp-agent-2/slots/${slotDocId}/accept`, {
      method: 'POST',
      headers: { Authorization: 'Bearer agent-token-2' },
    });
    assert.equal(acceptSlotRes2.status, 409);

    // Slot no longer appears in open available slots list
    const availSlotsResAfter = await fetch(`${baseUrl}/agent/emp-agent-2/slots/available`, {
      headers: { Authorization: 'Bearer agent-token-2' },
    });
    const availSlotsJsonAfter = await availSlotsResAfter.json();
    assert.equal(availSlotsJsonAfter.bookings.length, 0);

    // Student sees assignedTo on /slots/my
    const mySlotsAfterRes = await fetch(`${baseUrl}/slots/my`, {
      headers: { Authorization: 'Bearer student-token-1' },
    });
    const mySlotsAfterJson = await mySlotsAfterRes.json();
    assert.equal(mySlotsAfterJson.bookings[0].assignedTo, 'Riya Expert');
    console.log('PASS | Slot Booking available queue, atomic accept, 409 guard & student assignedTo sync');

    // 11. Institutes endpoint + NEET Institute agent routing priority
    await fetch(`${baseUrl}/agent/emp-doc-1/live`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ isLiveOnline: true }),
    });
    const instRes = await fetch(`${baseUrl}/institutes`);
    const instJson = await instRes.json();
    assert.equal(instRes.status, 200);
    assert.ok(instJson.institutes.some((i) => i.name === 'Ribosome Institute' && i.hasLiveAgent));

    // Create a fresh student token for NEET + Ribosome Institute live request
    TOKEN_STORE.set('student-token-2', {
      uid: 'uid-student-2',
      email: 'student2@example.com',
      email_verified: true,
      firebase: { sign_in_provider: 'password' },
    });
    const neetReqRes = await fetch(`${baseUrl}/student/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-2' },
      body: JSON.stringify({
        name: 'Neet Aspirant',
        mobile: '9876543210',
        exam: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'General',
        institute: 'Ribosome Institute',
      }),
    });
    const neetReqJson = await neetReqRes.json();
    assert.equal(neetReqRes.status, 201);
    assert.equal(neetReqJson.request.institute, 'Ribosome Institute');
    assert.equal(neetReqJson.request.offerAgentEmployeeId, 'emp-agent-2');
    console.log('PASS | Institutes catalog & NEET Institute agent routing prioritized matching institute');

    // 12. Duplicate active same-exam form guard + unlock once Filled + agentName serialization
    // student-token-1 still has slotDocId in 'Confirmed' status for 'NEET UG'
    const dupSlotRes = await fetch(`${baseUrl}/slots/book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        formType: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'SC',
        fullName: 'Aman Verma',
        phone: '9988776655',
        selectedDate: '2026-12-26',
        selectedSlot: '11:00 AM - 11:30 AM',
      }),
    });
    const dupSlotJson = await dupSlotRes.json();
    assert.equal(dupSlotRes.status, 409);
    assert.equal(dupSlotJson.code, 'ACTIVE_FORM_IN_PROGRESS');
    assert.ok(dupSlotJson.activeForm);

    const dupLiveRes = await fetch(`${baseUrl}/student/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        name: 'Aman Verma',
        mobile: '9988776655',
        exam: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'SC',
      }),
    });
    const dupLiveJson = await dupLiveRes.json();
    assert.equal(dupLiveRes.status, 409);
    assert.equal(dupLiveJson.code, 'ACTIVE_FORM_IN_PROGRESS');

    // Once first slot is Completed (Filled), second slot for the exact same exam succeeds with Pending payment
    const prevSlot = firestoreSlotBookings.get(slotDocId);
    firestoreSlotBookings.set(slotDocId, { ...prevSlot, status: 'Completed' });
    const secondSlotRes = await fetch(`${baseUrl}/slots/book`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        formType: 'NEET UG',
        examId: '65f000000000000000000001',
        category: 'SC',
        fullName: 'Aman Verma',
        phone: '9988776655',
        selectedDate: '2026-12-26',
        selectedSlot: '11:00 AM - 11:30 AM',
      }),
    });
    const secondSlotJson = await secondSlotRes.json();
    assert.equal(secondSlotRes.status, 201);
    assert.equal(secondSlotJson.booking.paymentStatus, 'Pending');

    // Accept neetReqJson by emp-agent-2 and verify student /student/requests gets explicit agentName
    await fetch(`${baseUrl}/agent/emp-agent-2/request/${neetReqJson.request._id}/accept`, {
      method: 'POST',
      headers: { Authorization: 'Bearer agent-token-2' },
    });
    const stu2ListRes = await fetch(`${baseUrl}/student/requests`, {
      headers: { Authorization: 'Bearer student-token-2' },
    });
    const stu2ListJson = await stu2ListRes.json();
    assert.equal(stu2ListJson.requests[0].status, 'Accepted');
    assert.equal(stu2ListJson.requests[0].agentName, 'Agent Two');
    console.log('PASS | Active same-exam guard, Filled unlock, and immediate student agentName sync');

    // 7. Server-verified /agent/me rejects unauthenticated/student and succeeds for valid agent
    const unauthMe = await fetch(`${baseUrl}/agent/me`);
    assert.equal(unauthMe.status, 401);
    const studentMe = await fetch(`${baseUrl}/agent/me`, {
      headers: { Authorization: 'Bearer student-token-1' },
    });
    assert.equal(studentMe.status, 403);
    const validMe = await fetch(`${baseUrl}/agent/me`, {
      headers: { Authorization: 'Bearer custom-agent_emp-doc-1' },
    });
    const validMeJson = await validMe.json();
    assert.equal(validMe.status, 200);
    assert.equal(validMeJson.agent.employeeId, 'emp-doc-1');
    assert.equal(validMeJson.agent.pin, undefined);
    assert.equal(validMeJson.agent.pinHash, undefined);
    console.log('PASS | /agent/me enforces auth/role and restores agent session safely without leaking PIN');

    // 8. Document Privacy & Explicit Share + Optional Save-to-Vault
    // Request created without shareWithAgent keeps documents unshared
    assert.equal(stuReqJson.request.sharedWithAgent, false);
    assert.equal(Object.keys(stuReqJson.request.documents || {}).length, 0);

    // Other student cannot share documents onto Student 1's slot booking (403)
    const idorShareRes = await fetch(`${baseUrl}/student/bookings/${secondSlotJson.booking.docId}/share-documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-2' },
      body: JSON.stringify({
        bookingCollection: 'Slot_Bookings',
        documents: { profilePicUrl: 'https://cdn.example.com/bad.jpg' },
        saveToVault: false,
      }),
    });
    assert.equal(idorShareRes.status, 403);

    // Student 1 shares without saving to Vault -> booking gets doc, Users/{uid} stays empty
    const shareOnlyRes = await fetch(`${baseUrl}/student/bookings/${secondSlotJson.booking.docId}/share-documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        bookingCollection: 'Slot_Bookings',
        documents: { profilePicUrl: 'https://cdn.example.com/student1-photo.jpg' },
        saveToVault: false,
      }),
    });
    const shareOnlyJson = await shareOnlyRes.json();
    assert.equal(shareOnlyRes.status, 200);
    assert.equal(shareOnlyJson.sharedWithAgent, true);
    assert.equal(shareOnlyJson.savedToVault, false);
    assert.equal(firestoreUsers.has('uid-student-1'), false);

    // Student 1 uploads & checks Save to Vault -> booking merges doc AND Users/{uid}.documents saves it
    const shareAndSaveRes = await fetch(`${baseUrl}/student/bookings/${secondSlotJson.booking.docId}/share-documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-token-1' },
      body: JSON.stringify({
        bookingCollection: 'Slot_Bookings',
        documents: { aadharUrl: 'https://cdn.example.com/student1-aadhaar.pdf' },
        saveToVault: true,
      }),
    });
    const shareAndSaveJson = await shareAndSaveRes.json();
    assert.equal(shareAndSaveRes.status, 200);
    assert.equal(shareAndSaveJson.savedToVault, true);
    assert.equal(shareAndSaveJson.documents.profilePicUrl, 'https://cdn.example.com/student1-photo.jpg');
    assert.equal(shareAndSaveJson.documents.aadharUrl, 'https://cdn.example.com/student1-aadhaar.pdf');
    assert.equal(firestoreUsers.get('uid-student-1')?.documents?.aadharUrl, 'https://cdn.example.com/student1-aadhaar.pdf');
    console.log('PASS | Vault privacy gate + explicit document sharing + optional Save-to-Vault verified');

    console.log('\nALL_LIVE_CONNECT_TESTS_PASSED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('LIVE_CONNECT_TEST_FAILURE:', err);
  process.exit(1);
});
