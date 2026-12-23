'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
const backendDir = path.resolve(__dirname, '..');

const { applyPublicEdgeCache } = require(path.join(backendDir, 'utils', 'cacheHeaders.js'));

// 1. Verify Edge Cache Headers (anonymous vs authenticated varyAuth + mock-safe)
{
  const headersAnon = {};
  const resAnon = { setHeader: (k, v) => { headersAnon[k] = v; } };
  applyPublicEdgeCache({ headers: {} }, resAnon, {
    maxAgeSec: 60,
    sMaxAgeSec: 300,
    swrSec: 1800,
    varyAuth: true,
  });
  assert.equal(headersAnon['Vary'], 'Authorization');
  assert.equal(
    headersAnon['Cache-Control'],
    'public, max-age=60, s-maxage=300, stale-while-revalidate=1800'
  );

  const headersAuthed = {};
  const resAuthed = { setHeader: (k, v) => { headersAuthed[k] = v; } };
  applyPublicEdgeCache(
    { headers: { authorization: 'Bearer test-token' }, user: { uid: 'u1' } },
    resAuthed,
    { maxAgeSec: 60, sMaxAgeSec: 300, swrSec: 1800, varyAuth: true }
  );
  assert.equal(headersAuthed['Vary'], 'Authorization');
  assert.equal(headersAuthed['Cache-Control'], 'private, no-cache, no-store, must-revalidate');

  // Must not throw if a minimal test mock omits setHeader
  applyPublicEdgeCache({ headers: {} }, {}, { maxAgeSec: 60, sMaxAgeSec: 300 });
  console.log('PASS | 1. CDN edge cache headers behave safely for public & auth-varied routes');
}

// 2. Verify Chat Media Cleanup Job only archives completed old screenshots
async function runCleanupTest() {
  const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  const recentDate = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

  let savedCount = 0;
  const mockDocs = [
    {
      bookingId: 'old-submitted-1',
      progressStage: 'submitted',
      updatedAt: oldDate,
      messages: [
        { msgId: 'm1', kind: 'text', text: 'Form submitted', createdAt: oldDate },
        {
          msgId: 'm2',
          kind: 'image',
          text: '',
          imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
          createdAt: oldDate,
        },
      ],
      async save() {
        savedCount += 1;
      },
    },
    {
      bookingId: 'active-session-2',
      progressStage: 'filling_details',
      updatedAt: oldDate,
      messages: [
        {
          msgId: 'm3',
          kind: 'image',
          text: 'Admit card',
          imageDataUrl: 'data:image/png;base64,SHOULD_STAY',
          createdAt: oldDate,
        },
      ],
      async save() {
        savedCount += 1;
      },
    },
    {
      bookingId: 'recent-submitted-3',
      progressStage: 'submitted',
      updatedAt: recentDate,
      messages: [
        {
          msgId: 'm4',
          kind: 'image',
          text: 'Receipt',
          imageDataUrl: 'data:image/png;base64,RECENT_STAY',
          createdAt: recentDate,
        },
      ],
      async save() {
        savedCount += 1;
      },
    },
  ];

  // Simulate readyState === 1 only during this test
  const prevConnDescriptor = Object.getOwnPropertyDescriptor(mongoose, 'connection');
  Object.defineProperty(mongoose, 'connection', {
    configurable: true,
    value: { readyState: 1 },
  });

  const FormChatSessionMock = {
    find(query = {}) {
      const cutoff = query.updatedAt?.$lte;
      const filtered = mockDocs.filter(
        (d) =>
          d.progressStage === query.progressStage &&
          (!cutoff || d.updatedAt <= cutoff) &&
          d.messages.some((m) => /^data:image\//i.test(m.imageDataUrl || ''))
      );
      return {
        sort() { return this; },
        async limit(n) { return filtered.slice(0, n); },
      };
    },
  };

  require.cache[require.resolve(path.join(backendDir, 'models', 'FormChatSession.js'))] = {
    loaded: true,
    exports: FormChatSessionMock,
  };

  const { runChatMediaCleanupSweep } = require(
    path.join(backendDir, 'jobs', 'chatMediaCleanupJob.js')
  );

  try {
    const res = await runChatMediaCleanupSweep({ retentionDays: 30, batchLimit: 25 });
    assert.equal(res.skipped, false);
    assert.equal(res.prunedSessions, 1);
    assert.equal(res.prunedImages, 1);
    assert.equal(savedCount, 1);
    assert.equal(mockDocs[0].messages[1].imageDataUrl, '');
    assert.ok(mockDocs[0].messages[1].text.includes('archived'));
    assert.equal(mockDocs[1].messages[0].imageDataUrl, 'data:image/png;base64,SHOULD_STAY');
    assert.equal(mockDocs[2].messages[0].imageDataUrl, 'data:image/png;base64,RECENT_STAY');
    console.log('PASS | 2. Chat media cleanup archives old completed screenshots without touching active sessions');
  } finally {
    if (prevConnDescriptor) {
      Object.defineProperty(mongoose, 'connection', prevConnDescriptor);
    }
  }
}

runCleanupTest()
  .then(() => {
    console.log('\nALL_PHASE1_SCALING_TESTS_PASSED');
    process.exit(0);
  })
  .catch((err) => {
    console.error('PHASE1_TEST_FAILED:', err);
    process.exit(1);
  });
