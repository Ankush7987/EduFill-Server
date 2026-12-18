'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.ADMIN_PANEL_TOKEN = 'super-secure-admin-token-value-123456';

const backendDir = path.resolve(__dirname, '..');

const TOKEN_USERS = {
  'student-verified': {
    uid: 'uid-stu-1',
    email: 'student@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'unverified-admin-email': {
    uid: 'uid-fake-admin',
    email: 'admin@edufill.com',
    email_verified: false,
    firebase: { sign_in_provider: 'google.com' },
  },
  'verified-admin-email': {
    uid: 'uid-real-admin',
    email: 'admin@edufill.com',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  },
};

const firestoreMock = {
  collection() {
    return {
      doc: () => ({
        async get() {
          return { exists: false, data: () => undefined };
        },
        async set() {},
      }),
      where() {
        return {
          limit: () => ({ async get() { return { empty: true, docs: [] }; } }),
          async get() { return { empty: true, docs: [] }; },
        };
      },
    };
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'sec-test-app' }],
  auth: () => ({
    async verifyIdToken(t) {
      if (!TOKEN_USERS[t]) throw new Error('Invalid token');
      return TOKEN_USERS[t];
    },
  }),
  firestore: () => firestoreMock,
};

const BlogMock = {
  find: () => {
    const q = {
      select: () => q,
      sort: () => q,
      skip: () => q,
      limit: () => q,
      lean: async () => [],
    };
    return q;
  },
  countDocuments: async () => 0,
};

const CollegeMock = {
  find: () => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }) }),
  findByIdAndDelete: async () => null,
};

require.cache[require.resolve('firebase-admin', { paths: [backendDir] })] = {
  loaded: true,
  exports: firebaseAdminMock,
};
require.cache[require.resolve(path.join(backendDir, 'models/Blog.js'))] = {
  loaded: true,
  exports: BlogMock,
};
require.cache[require.resolve(path.join(backendDir, 'models/College.js'))] = {
  loaded: true,
  exports: CollegeMock,
};

const {
  BoundedTtlCache,
  sanitizeRequestInputs,
  createInflightGuard,
} = require(path.join(backendDir, 'middleware/securityMiddleware.js'));
const { verifyAdminAccess } = require(path.join(backendDir, 'middleware/adminAuth.js'));
const blogRoutes = require(path.join(backendDir, 'routes/blogRoutes.js'));
const notificationRoutes = require(path.join(backendDir, 'routes/notificationRoutes.js'));
const collegeRoutes = require(path.join(backendDir, 'routes/collegeRoutes.js'));

async function run() {
  // 1. BoundedTtlCache unit test
  const cache = new BoundedTtlCache({ ttlMs: 5000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.get('a'), null, 'Oldest entry should be evicted at maxEntries');
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.get('c'), 3);
  console.log('PASS | 1. BoundedTtlCache enforces maxEntries eviction cleanly');

  // 2. HTTP server with sanitizeRequestInputs + createInflightGuard + admin routes
  const app = express();
  app.use(createInflightGuard({ maxInflight: 2 }));
  app.use(express.json({ limit: '512kb' }));
  app.use(sanitizeRequestInputs);
  app.locals.firestore = firestoreMock;

  app.get('/health', (_req, res) => res.status(200).json({ ok: true }));
  app.get('/slow', async (_req, res) => {
    await new Promise((r) => setTimeout(r, 120));
    res.status(200).json({ ok: true });
  });
  app.post('/echo', (req, res) => res.status(200).json({ body: req.body, query: req.query }));
  app.get('/admin-check', verifyAdminAccess, (_req, res) => res.status(200).json({ ok: true }));
  app.use('/api/blogs', blogRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/colleges', collegeRoutes);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 2a. NoSQL operator & prototype pollution stripping + HPP array guard
    const echoRes = await fetch(`${base}/echo?search=good&search=bad&%24ne=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Student',
        $where: 'sleep(5000)',
        nested: { $gt: '', ok: 'yes' },
      }),
    });
    const echoJson = await echoRes.json();
    assert.equal(echoRes.status, 200);
    assert.equal(echoJson.body.$where, undefined);
    assert.equal(echoJson.body.nested.$gt, undefined);
    assert.equal(echoJson.body.nested.ok, 'yes');
    assert.equal(echoJson.query.$ne, undefined);
    assert.equal(typeof echoJson.query.search, 'string');
    console.log('PASS | 2. NoSQL $-operator injection & HPP arrays neutralized');

    // 2b. Blog HPP crash check (?search=neet&search=jee must not 500)
    const blogRes = await fetch(`${base}/api/blogs?search=neet&search=jee`);
    assert.equal(blogRes.status, 200);
    console.log('PASS | 3. Blog search handles HPP array query safely (HTTP 200)');

    // 2c. Admin access control tests across all admin entrypoints
    const unauthAdmin = await fetch(`${base}/admin-check`);
    assert.equal(unauthAdmin.status, 401);

    const wrongStatic = await fetch(`${base}/admin-check`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongStatic.status, 401);

    const studentAdmin = await fetch(`${base}/admin-check`, {
      headers: { Authorization: 'Bearer student-verified' },
    });
    assert.equal(studentAdmin.status, 403);

    const unverifiedAdminEmail = await fetch(`${base}/admin-check`, {
      headers: { Authorization: 'Bearer unverified-admin-email' },
    });
    assert.equal(unverifiedAdminEmail.status, 403);

    const realFirebaseAdmin = await fetch(`${base}/admin-check`, {
      headers: { Authorization: 'Bearer verified-admin-email' },
    });
    assert.equal(realFirebaseAdmin.status, 200);

    const validStaticAdmin = await fetch(`${base}/admin-check`, {
      headers: { Authorization: `Bearer ${process.env.ADMIN_PANEL_TOKEN}` },
    });
    assert.equal(validStaticAdmin.status, 200);

    // Verify blogs, notifications, colleges block student tokens
    const blogAdminStu = await fetch(`${base}/api/blogs/admin`, {
      headers: { Authorization: 'Bearer student-verified' },
    });
    assert.equal(blogAdminStu.status, 403);

    const notifSendStu = await fetch(`${base}/api/notifications/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer student-verified' },
      body: JSON.stringify({ title: 'hi', body: 'test' }),
    });
    assert.equal(notifSendStu.status, 403);

    const collegeDelStu = await fetch(`${base}/api/colleges/delete/65f111111111111111111101`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer student-verified' },
    });
    assert.equal(collegeDelStu.status, 403);
    console.log('PASS | 4. Third-party & unverified-email admin access blocked across all admin routes');

    // 2d. Concurrency / overload shedding test (maxInflight = 2)
    const [r1, r2, r3, rHealth] = await Promise.all([
      fetch(`${base}/slow`),
      fetch(`${base}/slow`),
      fetch(`${base}/slow`),
      fetch(`${base}/health`),
    ]);
    const statuses = [r1.status, r2.status, r3.status].sort();
    assert.deepEqual(statuses, [200, 200, 503], `Expected overload shed 503, got ${statuses}`);
    assert.equal(rHealth.status, 200, '/health must remain responsive during load shedding');
    console.log('PASS | 5. In-flight concurrency guard sheds excess flood traffic with 503 while /health stays 200');

    console.log('\nALL_5_SECURITY_HARDENING_TESTS_PASSED');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

run().catch((err) => {
  console.error('SECURITY_TEST_FAILED:', err);
  process.exit(1);
});
