'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const mockTestRoutes = require('../routes/mockTestRoutes');

function makeMockFirestore(docs = []) {
  return {
    collection(name) {
      assert.equal(name, 'MockTests');
      return {
        where(field, op, val) {
          assert.equal(field, 'status');
          assert.equal(op, '==');
          assert.equal(val, 'active');
          return {
            async get() {
              const filtered = docs.filter((d) => d.status === 'active');
              return {
                forEach(cb) {
                  for (const item of filtered) {
                    cb({
                      id: item.id,
                      data: () => item,
                    });
                  }
                },
              };
            },
          };
        },
      };
    },
  };
}

async function run() {
  mockTestRoutes._clearCache();

  const app = express();
  app.locals.firestore = makeMockFirestore([
    {
      id: 'mock1',
      slug: 'neet-ug-2025-pyq-code-45',
      title: 'NEET UG 2025 PYQ Code 45',
      category: 'NEET UG',
      year: 2025,
      status: 'active',
      questions: new Array(180).fill({ q: 'x' }),
      durationMinutes: 180,
      updatedAt: '2026-05-01T00:00:00.000Z',
    },
    {
      id: 'mockDraft',
      slug: 'draft-hidden-paper',
      title: 'Hidden Draft Paper',
      status: 'draft',
    },
  ]);
  app.use('/api/mock-tests', mockTestRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const listRes = await fetch(`${base}/api/mock-tests`);
    assert.equal(listRes.status, 200);
    assert.match(listRes.headers.get('cache-control') || '', /s-maxage|max-age=300/);
    const listJson = await listRes.json();
    assert.equal(listJson.success, true);
    assert.equal(listJson.count, 1);
    assert.equal(listJson.tests[0].slug, 'neet-ug-2025-pyq-code-45');
    assert.equal(listJson.tests[0].questionCount, 180);
    assert.equal('questions' in listJson.tests[0], false, 'Full question bank should not dump on list endpoint');

    const okRes = await fetch(`${base}/api/mock-tests/neet-ug-2025-pyq-code-45`);
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.test.title, 'NEET UG 2025 PYQ Code 45');

    const missRes = await fetch(`${base}/api/mock-tests/non-existent-fake-slug`);
    assert.equal(missRes.status, 404);

    const draftRes = await fetch(`${base}/api/mock-tests/draft-hidden-paper`);
    assert.equal(draftRes.status, 404);

    console.log('PASS | Public /api/mock-tests list, slug match, and strict 404 verified');
    console.log('ALL_MOCK_TEST_SEO_ROUTE_TESTS_PASSED');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('MOCK_TEST_SEO_TEST_FAILED:', err);
  process.exit(1);
});
