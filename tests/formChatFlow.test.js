'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.FORM_CHAT_ENCRYPTION_KEY = 'test-only-aes256-key-material-32bytes!';

const sessionsStore = [];
const liveRequestsStore = [
  {
    _id: '65f111111111111111111111',
    firebaseRequestId: 'fs-req-1',
    firebaseUserId: 'uid-student-a',
    userId: 'uid-student-a',
    name: 'Aarav Sharma',
    exam: 'NEET UG',
    status: 'Accepted',
    acceptedAgentEmployeeId: 'emp-1',
    acceptedAgentName: 'Riya Expert',
  },
];

const TOKEN_STORE = new Map([
  ['token-student-a', { uid: 'uid-student-a', email: 'aarav@gmail.com', email_verified: true, name: 'Aarav Sharma' }],
  ['token-student-b', { uid: 'uid-student-b', email: 'other@gmail.com', email_verified: true, name: 'Intruder Student' }],
  ['token-agent-1', { uid: 'agent_emp-1', email: 'riya@edufills.com', email_verified: true, agent: true, staff: true, employeeId: 'emp-1', name: 'Riya Expert' }],
  ['token-agent-2', { uid: 'agent_emp-2', email: 'otheragent@edufills.com', email_verified: true, agent: true, staff: true, employeeId: 'emp-2', name: 'Other Expert' }],
]);

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

const FormChatSessionMock = {
  async findOne(query) {
    const doc = sessionsStore.find((s) => (query.bookingId ? s.bookingId === query.bookingId : s._id === query._id));
    return doc ? clone(doc) : null;
  },
  async create(payload) {
    const doc = {
      _id: `chat_${sessionsStore.length + 1}`,
      ...clone(payload),
      updatedAt: new Date().toISOString(),
    };
    sessionsStore.push(doc);
    return clone(doc);
  },
  async findOneAndUpdate(query, update) {
    const doc = sessionsStore.find((s) => s._id === query._id);
    if (!doc) return null;
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (k.startsWith('messages.$.') && query['messages.msgId']) {
          const field = k.replace('messages.$.', '');
          const target = doc.messages.find((m) => m.msgId === query['messages.msgId']);
          if (target) target[field] = clone(v);
        } else {
          doc[k] = clone(v);
        }
      }
    }
    if (update.$push?.messages?.$each) {
      doc.messages.push(...clone(update.$push.messages.$each));
      if (update.$push.messages.$slice) {
        doc.messages = doc.messages.slice(update.$push.messages.$slice);
      }
    }
    doc.updatedAt = new Date().toISOString();
    return clone(doc);
  },
  async updateOne() {
    return { modifiedCount: 0 };
  },
};

const LiveRequestMock = {
  findOne(query) {
    const clauses = query.$or || [query];
    const hit = liveRequestsStore.find((doc) =>
      clauses.some(
        (c) => (c._id && doc._id === c._id) || (c.firebaseRequestId && doc.firebaseRequestId === c.firebaseRequestId)
      )
    );
    return {
      lean: async () => (hit ? clone(hit) : null),
    };
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  firestore: () => ({
    collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }),
  }),
  auth: () => ({
    async verifyIdToken(token) {
      const entry = TOKEN_STORE.get(token);
      if (!entry) throw new Error('Invalid token');
      return entry;
    },
  }),
};

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'firebase-admin') return firebaseAdminMock;
  if (request.endsWith('models/FormChatSession') || request.endsWith('models\\FormChatSession')) return FormChatSessionMock;
  if (request.endsWith('models/LiveRequest') || request.endsWith('models\\LiveRequest')) return LiveRequestMock;
  return origLoad.apply(this, arguments);
};

const formChatRoutes = require('../routes/formChatRoutes');

(async () => {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/form-chat', formChatRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/form-chat`;

  try {
    // 1. Third-party student & unassigned agent blocked with 403
    const intruderRes = await fetch(`${baseUrl}/65f111111111111111111111`, {
      headers: { Authorization: 'Bearer token-student-b' },
    });
    assert.equal(intruderRes.status, 403);

    const otherAgentRes = await fetch(`${baseUrl}/65f111111111111111111111`, {
      headers: { Authorization: 'Bearer token-agent-2' },
    });
    assert.equal(otherAgentRes.status, 403);
    console.log('PASS | 1. Third-party student & wrong agent blocked (403)');

    // 2. Student cannot update form progress stage (403)
    const stuStageRes = await fetch(`${baseUrl}/65f111111111111111111111/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-student-a' },
      body: JSON.stringify({ stage: 'submitted' }),
    });
    assert.equal(stuStageRes.status, 403);

    // 3. Assigned expert updates progress stage cleanly & backward regression is blocked (400)
    const agStageRes = await fetch(`${baseUrl}/65f111111111111111111111/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-agent-1' },
      body: JSON.stringify({ stage: 'otp_verification', note: 'Please share NTA OTP' }),
    });
    assert.equal(agStageRes.status, 200);
    const agStageJson = await agStageRes.json();
    assert.equal(agStageJson.session.progressStage, 'otp_verification');

    const regressStageRes = await fetch(`${baseUrl}/65f111111111111111111111/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-agent-1' },
      body: JSON.stringify({ stage: 'filling_details', note: 'Try going back' }),
    });
    assert.equal(regressStageRes.status, 400);
    const regressStageJson = await regressStageRes.json();
    assert.equal(regressStageJson.code, 'STAGE_REGRESSION_BLOCKED');
    console.log('PASS | 2. Progress stage protected from student (403), updated by expert (200), & forward-only locked (400)');

    // 4. Student shares AES-256-GCM encrypted OTP; DB holds cipher (not plaintext); Expert decrypts & burns OTP
    const otpRes = await fetch(`${baseUrl}/65f111111111111111111111/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-student-a' },
      body: JSON.stringify({ kind: 'otp', otpValue: '928471', otpLabel: 'NTA Portal OTP' }),
    });
    assert.equal(otpRes.status, 201);

    const rawDbDoc = sessionsStore[0];
    const dbOtpMsg = rawDbDoc.messages.find((m) => m.kind === 'otp');
    assert.ok(dbOtpMsg.otpEncrypted.cipher);
    assert.equal(JSON.stringify(dbOtpMsg).includes('928471'), false, 'Plaintext OTP must never be stored in DB');

    const agentFetchRes = await fetch(`${baseUrl}/65f111111111111111111111`, {
      headers: { Authorization: 'Bearer token-agent-1' },
    });
    const agentFetchJson = await agentFetchRes.json();
    const fetchedOtp = agentFetchJson.session.messages.find((m) => m.kind === 'otp');
    assert.equal(fetchedOtp.otpValue, '928471');
    assert.equal(fetchedOtp.otpStatus, 'active');

    const burnRes = await fetch(`${baseUrl}/65f111111111111111111111/otp/${fetchedOtp.msgId}/consume`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-agent-1' },
    });
    const burnJson = await burnRes.json();
    const burnedOtp = burnJson.session.messages.find((m) => m.msgId === fetchedOtp.msgId);
    assert.equal(burnedOtp.otpStatus, 'used');
    assert.equal(burnedOtp.otpValue, null);
    console.log('PASS | 3. AES-256-GCM OTP encryption, expert decrypt, and immediate burn verified');

    // 5. Screenshot MIME guard blocks unsafe SVG/script payloads & accepts valid PNG/JPEG
    const badImgRes = await fetch(`${baseUrl}/65f111111111111111111111/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-student-a' },
      body: JSON.stringify({ kind: 'image', imageDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }),
    });
    assert.equal(badImgRes.status, 400);

    const goodImgRes = await fetch(`${baseUrl}/65f111111111111111111111/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-agent-1' },
      body: JSON.stringify({
        kind: 'image',
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        imageCaption: 'Preview Screenshot',
      }),
    });
    assert.equal(goodImgRes.status, 201);
    const agTextRes = await fetch(`${baseUrl}/65f111111111111111111111/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-agent-1' },
      body: JSON.stringify({ kind: 'text', text: 'Hello Aarav', viewAs: 'agent', senderName: 'Riya Expert' }),
    });
    assert.equal(agTextRes.status, 201);
    const agTextJson = await agTextRes.json();
    const stuTextRes = await fetch(`${baseUrl}/65f111111111111111111111/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-student-a' },
      body: JSON.stringify({ kind: 'text', text: 'Hi Mam', viewAs: 'student', senderName: 'Aarav Sharma' }),
    });
    assert.equal(stuTextRes.status, 201);
    const stuTextJson = await stuTextRes.json();
    const agMsg = stuTextJson.session.messages.find((m) => m.text === 'Hello Aarav');
    const stMsg = stuTextJson.session.messages.find((m) => m.text === 'Hi Mam');
    assert.equal(agMsg.senderRole, 'agent');
    assert.equal(agMsg.senderName, 'Riya Expert');
    assert.equal(stMsg.senderRole, 'student');
    assert.equal(stMsg.senderName, 'Aarav Sharma');
    console.log('PASS | 4. Raster screenshot validation + Distinct Student/Expert senderRole & senderName verified');

    // 6. Real-time SSE stream blocks unauthorized callers and pushes live updates instantly
    const unauthStream = await fetch(`${baseUrl}/65f111111111111111111111/stream`);
    assert.equal(unauthStream.status, 401);

    const streamCtrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/65f111111111111111111111/stream?as=agent`, {
      headers: { Authorization: 'Bearer token-agent-1', Accept: 'text/event-stream' },
      signal: streamCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value || new Uint8Array());
    assert.ok(firstText.includes('event: session'));

    const pushRes = await fetch(`${baseUrl}/65f111111111111111111111/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-student-a' },
      body: JSON.stringify({ kind: 'text', text: 'Realtime SSE Ping!', viewAs: 'student' }),
    });
    assert.equal(pushRes.status, 201);

    let sseBuffer = '';
    for (let i = 0; i < 6; i += 1) {
      const nextChunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE update timed out')), 2500)),
      ]);
      sseBuffer += decoder.decode(nextChunk.value || new Uint8Array(), { stream: true });
      if (sseBuffer.includes('Realtime SSE Ping!')) break;
    }
    assert.ok(sseBuffer.includes('Realtime SSE Ping!'));
    streamCtrl.abort();
    console.log('PASS | 5. Real-time SSE chat stream authenticates & pushes messages instantly');

    console.log('\nALL_5_FORM_CHAT_TESTS_PASSED');
  } finally {
    server.close();
  }
})().catch((err) => {
  console.error('FORM_CHAT_TEST_FAILURE:', err);
  process.exit(1);
});
