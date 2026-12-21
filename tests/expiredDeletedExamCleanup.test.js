'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';

const yesterday = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
const nextMonth = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

const LIVE_EXAM_ID = '65f000000000000000000101';
const EXPIRED_DATE_EXAM_ID = '65f000000000000000000102';
const DELETED_HURL_EXAM_ID = '65f000000000000000000103';

const examsStore = [
  {
    _id: LIVE_EXAM_ID,
    title: 'MPESB Group 5 Recruitment 2026',
    slug: 'mpesb-group-5-2026',
    department: 'MPESB',
    conductingBody: 'MPESB',
    category: 'Sarkari',
    status: 'Active',
    displayStatus: 'Open',
    isPublished: true,
    lastDate: nextMonth,
    feeBreakdown: [{ label: 'General', amount: '₹500' }],
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  {
    _id: EXPIRED_DATE_EXAM_ID,
    title: 'Expired Deadline Form 2026',
    slug: 'expired-deadline-form-2026',
    department: 'NTA',
    conductingBody: 'NTA',
    category: 'Entrance',
    // Simulates an exam whose lastDate passed before TTL deleted it and before status was flipped
    status: 'Active',
    displayStatus: 'Open',
    isPublished: true,
    lastDate: yesterday,
    feeBreakdown: [{ label: 'General', amount: '₹800' }],
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

const configDoc = {
  key: 'default',
  defaultFillupChargePaise: 5000,
  examPricingConfigs: [
    {
      examId: LIVE_EXAM_ID,
      slug: 'mpesb-group-5-2026',
      title: 'MPESB Group 5 Recruitment 2026',
      fillupChargePaise: 5000,
      categoryFeesPaise: { General: 50000, SC: 25000 },
    },
    {
      examId: EXPIRED_DATE_EXAM_ID,
      slug: 'expired-deadline-form-2026',
      title: 'Expired Deadline Form 2026',
      fillupChargePaise: 5000,
      categoryFeesPaise: { General: 80000 },
    },
    {
      // Removed from Exam DB already (just like "HURL Various Post Recruitment 2026")
      examId: DELETED_HURL_EXAM_ID,
      slug: 'hurl-various-post-recruitment-2026',
      title: 'HURL Various Post Recruitment 2026',
      fillupChargePaise: 5000,
      categoryFeesPaise: { General: 30000 },
    },
    {
      examId: 'custom:manual-scholarship-form',
      slug: 'manual-scholarship-form',
      title: 'Manual Scholarship Form',
      fillupChargePaise: 5000,
      categoryFeesPaise: { General: 10000 },
    },
  ],
};

function makeChain(valOrFn) {
  const state = { filter: null };
  const wrapper = {
    select() { return wrapper; },
    sort() { return wrapper; },
    limit() { return wrapper; },
    async lean() {
      const raw = typeof valOrFn === 'function' ? valOrFn(state.filter) : valOrFn;
      return raw ? JSON.parse(JSON.stringify(raw)) : raw;
    },
    then(resolve, reject) {
      return wrapper.lean().then(resolve, reject);
    },
  };
  return wrapper;
}

const ExamMock = {
  find(query = {}) {
    let list = examsStore.filter((doc) => {
      if (query._id?.$in) {
        return query._id.$in.map(String).includes(String(doc._id));
      }
      if (query.status?.$ne && doc.status === query.status.$ne) return false;
      if (query.isPublished?.$ne === false && doc.isPublished === false) return false;
      return true;
    });
    return makeChain(list);
  },
  findById(id) {
    return makeChain(examsStore.find((d) => String(d._id) === String(id)) || null);
  },
  findOne(query = {}) {
    const found = examsStore.find((d) => {
      if (query._id && String(d._id) !== String(query._id)) return false;
      if (query.slug && d.slug !== query.slug) return false;
      return true;
    });
    return makeChain(found || null);
  },
  async findByIdAndDelete(id) {
    const idx = examsStore.findIndex((d) => String(d._id) === String(id));
    if (idx >= 0) {
      const [removed] = examsStore.splice(idx, 1);
      return removed;
    }
    return null;
  },
};

function pullFromConfigs(examIds) {
  const set = new Set((examIds || []).map(String));
  configDoc.examPricingConfigs = configDoc.examPricingConfigs.filter(
    (item) => !set.has(String(item.examId))
  );
}

const PaymentConfigMock = {
  findOne() {
    return makeChain(configDoc);
  },
  async updateOne(_q, update = {}) {
    if (update.$pull?.examPricingConfigs?.examId?.$in) {
      pullFromConfigs(update.$pull.examPricingConfigs.examId.$in);
    } else if (update.$pull?.examPricingConfigs?.examId) {
      pullFromConfigs([update.$pull.examPricingConfigs.examId]);
    }
    return { modifiedCount: 1 };
  },
  async findOneAndUpdate(_q, update = {}) {
    if (update.$pull?.examPricingConfigs?.examId) {
      pullFromConfigs([update.$pull.examPricingConfigs.examId]);
    }
    if (update.$set?.examPricingConfigs) {
      configDoc.examPricingConfigs = update.$set.examPricingConfigs;
    }
    return JSON.parse(JSON.stringify(configDoc));
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'test-app' }],
  auth() {
    return {
      async verifyIdToken(token) {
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
    };
  },
};

const backendDir = path.resolve(__dirname, '..');
require.cache[require.resolve('firebase-admin')] = { exports: firebaseAdminMock };
require.cache[require.resolve('mongoose')] = {
  exports: {
    connection: { readyState: 1 },
    Schema: function MockSchema() {
      return { index() {} };
    },
    model: () => ({}),
  },
};
require.cache[path.join(backendDir, 'models', 'Exam.js')] = {
  exports: Object.assign(ExamMock, {
    EXAM_CATEGORIES: ['Entrance', 'Sarkari', 'Board', 'University', 'State'],
    DISPLAY_STATUSES: ['Open', 'Closing Soon', 'Upcoming', 'Admit Card', 'Closed'],
  }),
};
require.cache[path.join(backendDir, 'models', 'PaymentConfig.js')] = { exports: PaymentConfigMock };
require.cache[path.join(backendDir, 'models', 'SavedExam.js')] = {
  exports: { find: () => makeChain([]), countDocuments: async () => 0 },
};
require.cache[path.join(backendDir, 'models', 'Payment.js')] = { exports: {} };
require.cache[path.join(backendDir, 'models', 'CustomPaymentRequest.js')] = { exports: {} };
require.cache[path.join(backendDir, 'services', 'razorpayService.js')] = {
  exports: {
    getRazorpayMode: () => 'test',
    createOrder: async () => ({}),
    createRefund: async () => ({}),
    verifyPaymentSignature: () => true,
    verifyWebhookSignature: () => true,
  },
};
require.cache[path.join(backendDir, 'services', 'bookingLookupService.js')] = {
  exports: {
    normalizeBookingCollection: (x) => x,
    getCanonicalServiceType: (_c, x) => x,
    findBookingRecord: async () => null,
    syncBookingPaymentState: async () => true,
  },
};
require.cache[path.join(backendDir, 'services', 'autoNotificationService.js')] = {
  exports: { handleExamNotification: async () => {} },
};
require.cache[path.join(backendDir, 'middleware', 'adminAuth.js')] = {
  exports: {
    verifyAdminAccess: (req, _res, next) => {
      req.admin = { id: 'admin-1' };
      next();
    },
  },
};

const paymentRoutes = require('../routes/paymentRoutes');
const paymentDashboardRoutes = require('../routes/paymentDashboardRoutes');
const examRoutes = require('../routes/examRoutes');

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
  app.use('/api/payments', paymentRoutes);
  app.use('/api/payments', paymentDashboardRoutes);
  app.use('/api/exams', examRoutes);

  // 1. Public Form Fillup pricing catalog (/api/payments/pricing)
  const pricingRes = await invokeApp(app, { url: '/api/payments/pricing' });
  const pricingJson = pricingRes.body;
  assert.equal(pricingRes.status, 200);
  assert.equal(pricingJson.success, true);

  const pricingTitles = pricingJson.exams.map((e) => e.title);
  assert.ok(pricingTitles.includes('MPESB Group 5 Recruitment 2026'), 'Live exam must be present');
  assert.ok(!pricingTitles.includes('HURL Various Post Recruitment 2026'), 'Deleted exam must NOT show in Form Fillup');
  assert.ok(!pricingTitles.includes('Expired Deadline Form 2026'), 'Expired-date exam must NOT show in Form Fillup');
  assert.ok(pricingTitles.includes('Manual Scholarship Form'), 'Custom standalone schedule stays intact');
  console.log('PASS | 1. Deleted & expired exams automatically excluded from Form Fillup (/api/payments/pricing)');

  // 2. Admin Payment Page (/api/payments/dashboard/exam-fees)
  const adminFeesRes = await invokeApp(app, {
    url: '/api/payments/dashboard/exam-fees',
    headers: { Authorization: 'Bearer admin-tok' },
  });
  const adminFeesJson = adminFeesRes.body;
  assert.equal(adminFeesRes.status, 200);
  const adminTitles = adminFeesJson.exams.map((e) => e.title);
  assert.ok(adminTitles.includes('MPESB Group 5 Recruitment 2026'), 'Live exam must appear in Admin Payment Page');
  assert.ok(!adminTitles.includes('HURL Various Post Recruitment 2026'), 'Deleted exam must NOT show in Admin Payment Page');
  assert.ok(!adminTitles.includes('Expired Deadline Form 2026'), 'Expired-date exam must NOT show in Admin Payment Page');
  assert.ok(
    !configDoc.examPricingConfigs.some((c) => c.examId === DELETED_HURL_EXAM_ID),
    'Orphan deleted exam config must be pruned from PaymentConfig automatically'
  );
  console.log('PASS | 2. Deleted & expired exams automatically excluded and pruned from Admin Payment Page');

  // 3. Public Exams List (/api/exams) excludes expired-deadline exam automatically
  const examsRes = await invokeApp(app, { url: '/api/exams?limit=50' });
  const examsJson = examsRes.body;
  assert.equal(examsRes.status, 200);
  const examListTitles = examsJson.items.map((e) => e.title);
  assert.ok(examListTitles.includes('MPESB Group 5 Recruitment 2026'), 'Active exam stays on Exam page');
  assert.ok(!examListTitles.includes('Expired Deadline Form 2026'), 'Expired-date exam cut from public Exam page');
  console.log('PASS | 3. Expired-date exam automatically excluded from /api/exams');

  // 4. Deleting a live exam via DELETE /api/exams/:id immediately pulls its fee config & hides it everywhere
  const delExamRes = await invokeApp(app, { method: 'DELETE', url: `/api/exams/${LIVE_EXAM_ID}` });
  assert.equal(delExamRes.status, 200);
  assert.ok(
    !configDoc.examPricingConfigs.some((c) => c.examId === LIVE_EXAM_ID),
    'DELETE /api/exams/:id must remove matching examPricingConfigs entry'
  );

  const afterDelPricing = (await invokeApp(app, { url: '/api/payments/pricing' })).body;
  assert.ok(
    !afterDelPricing.exams.some((e) => e.examId === LIVE_EXAM_ID),
    'Newly deleted exam must disappear from Form Fillup immediately'
  );

  const afterDelAdmin = (
    await invokeApp(app, {
      url: '/api/payments/dashboard/exam-fees',
      headers: { Authorization: 'Bearer admin-tok' },
    })
  ).body;
  assert.ok(
    !afterDelAdmin.exams.some((e) => e.examId === LIVE_EXAM_ID),
    'Newly deleted exam must disappear from Admin Payment Page immediately'
  );
  console.log('PASS | 4. Deleting an exam removes it cleanly from Exam DB, PaymentConfig, Form Fillup & Admin Payments');

  // 5. Deleting a custom: fee schedule removes it from Admin Payment Page & Form Fillup
  const delCustomRes = await invokeApp(app, {
    method: 'DELETE',
    url: `/api/payments/dashboard/exam-fees/${encodeURIComponent('custom:manual-scholarship-form')}`,
    headers: { Authorization: 'Bearer admin-tok' },
  });
  assert.equal(delCustomRes.status, 200);
  const afterCustomDel = (await invokeApp(app, { url: '/api/payments/pricing' })).body;
  assert.ok(
    !afterCustomDel.exams.some((e) => e.examId === 'custom:manual-scholarship-form'),
    'Deleted custom exam schedule disappears everywhere'
  );
  console.log('PASS | 5. Custom fee schedule delete endpoint works cleanly');
}

run()
  .then(() => {
    console.log('ALL EXPIRED/DELETED EXAM CLEANUP TESTS PASSED');
    process.exit(0);
  })
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
