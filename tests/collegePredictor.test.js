'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

process.env.NODE_ENV = 'test';

const backendDir = path.resolve(__dirname, '..');

const SAMPLE_COLLEGES = [
  {
    _id: '65f111111111111111111001',
    name: 'All India Institute of Medical Sciences, New Delhi',
    course: 'MBBS',
    state: 'Delhi',
    exam: 'NEET',
    cutoffs: { General: 47, OBC: 186, EWS: 214, SC: 647, ST: 1150 },
  },
  {
    _id: '65f111111111111111111002',
    name: 'Maulana Azad Medical College, New Delhi',
    course: 'MBBS',
    state: 'Delhi',
    exam: 'NEET',
    cutoffs: { General: 145, OBC: 520, EWS: 490, SC: 1850, ST: 3900 },
  },
  {
    _id: '65f111111111111111111003',
    name: 'Gandhi Medical College, Bhopal',
    course: 'MBBS',
    state: 'Madhya Pradesh',
    exam: 'NEET',
    cutoffs: { General: 14200, OBC: 16500, EWS: 15800, SC: 76000, ST: 105000 },
  },
  {
    _id: '65f111111111111111111004',
    name: 'Govt Dental College, Indore',
    course: 'BDS',
    state: 'Madhya Pradesh',
    exam: 'NEET',
    cutoffs: { General: 42000, OBC: 46000, EWS: 45000, SC: 135000, ST: 175000 },
  },
  {
    _id: '65f111111111111111111005',
    name: 'Hansraj College, Delhi University',
    course: 'B.Sc',
    state: 'Delhi',
    exam: '12th',
    cutoffs: { General: 96, OBC: 93, EWS: 94, SC: 88, ST: 84 },
  },
];

function matchCollege(doc, query = {}) {
  for (const [key, val] of Object.entries(query)) {
    if (key.startsWith('cutoffs.')) {
      const cat = key.split('.')[1];
      const num = Number(doc.cutoffs?.[cat] || 0);
      if (val.$gt !== undefined && !(num > val.$gt)) return false;
      if (val.$gte !== undefined && !(num >= val.$gte)) return false;
      if (val.$lte !== undefined && !(num <= val.$lte)) return false;
      continue;
    }
    const fieldVal = doc[key];
    if (val instanceof RegExp) {
      if (!val.test(String(fieldVal || ''))) return false;
    } else if (val && typeof val === 'object' && val.$regex) {
      const re = new RegExp(val.$regex, val.$options || '');
      if (!re.test(String(fieldVal || ''))) return false;
    } else if (fieldVal !== val) {
      return false;
    }
  }
  return true;
}

const CollegeMock = {
  find(query = {}) {
    let rows = SAMPLE_COLLEGES.filter((d) => matchCollege(d, query));
    const chain = {
      select() { return chain; },
      sort(sortSpec = {}) {
        const entries = Object.entries(sortSpec);
        rows = [...rows].sort((a, b) => {
          for (const [k, dir] of entries) {
            const va = k.startsWith('cutoffs.') ? Number(a.cutoffs?.[k.split('.')[1]] || 0) : String(a[k] || '');
            const vb = k.startsWith('cutoffs.') ? Number(b.cutoffs?.[k.split('.')[1]] || 0) : String(b[k] || '');
            if (va < vb) return dir === -1 ? 1 : -1;
            if (va > vb) return dir === -1 ? -1 : 1;
          }
          return 0;
        });
        return chain;
      },
      limit(n) {
        rows = rows.slice(0, n);
        return chain;
      },
      async lean() {
        return rows;
      },
    };
    return chain;
  },
  async countDocuments(query = {}) {
    return SAMPLE_COLLEGES.filter((d) => matchCollege(d, query)).length;
  },
  findOne(query = {}) {
    const doc = SAMPLE_COLLEGES.find((d) => matchCollege(d, query)) || null;
    return {
      select() { return this; },
      async lean() { return doc; },
    };
  },
  async aggregate() {
    return [
      {
        _id: 'NEET',
        count: 4,
        courses: ['MBBS', 'BDS'],
        states: ['Delhi', 'Madhya Pradesh'],
      },
      {
        _id: '12th',
        count: 1,
        courses: ['B.Sc'],
        states: ['Delhi'],
      },
    ];
  },
  findByIdAndDelete: async () => null,
};

require.cache[require.resolve(path.join(backendDir, 'models/College.js'))] = {
  loaded: true,
  exports: CollegeMock,
};

const {
  getPredictions,
  getDropdownOptions,
  getPredictorMeta,
  clearPredictorCaches,
} = require(path.join(backendDir, 'controllers/predictController.js'));

function callHandler(handler, body = {}) {
  return new Promise((resolve, reject) => {
    const req = Object.assign(new EventEmitter(), { body, query: {}, params: {} });
    let statusCode = 200;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        resolve({ status: statusCode, data: payload });
        return this;
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

async function run() {
  clearPredictorCaches();

  // 1. Meta endpoint returns exact live counts
  const metaRes = await callHandler(getPredictorMeta);
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.data.success, true);
  assert.equal(metaRes.data.totalColleges, 5);
  assert.equal(metaRes.data.byExam.NEET, 4);
  assert.equal(metaRes.data.byExam['12th'], 1);
  console.log('PASS | 1. getPredictorMeta returns exact MongoDB counts and facets');

  // 2. NEET prediction returns full cutoffs, chanceTier, chancePercent, rankMargin, summary
  const predRes = await callHandler(getPredictions, {
    exam: 'NEET',
    rank: 9500,
    category: 'General',
    course: 'All',
    state: 'All India (Any State)',
    district: 'All Districts',
    dream: 'All Colleges',
  });
  assert.equal(predRes.status, 200);
  assert.equal(predRes.data.success, true);
  assert.equal(predRes.data.totalFound, 2);
  assert.equal(predRes.data.colleges[0].name, 'Gandhi Medical College, Bhopal');
  assert.equal(predRes.data.colleges[0].cutoffs.OBC, 16500);
  assert.equal(predRes.data.colleges[0].chanceTier, 'high');
  assert.equal(predRes.data.colleges[0].rankMargin, 4700);
  assert.equal(predRes.data.summary.totalMatched, 2);
  console.log('PASS | 2. NEET predict computes exact cutoffs, tier, and margin');

  // 3. Dream college check when student doesn't qualify for AIIMS Delhi at AIR 9500
  const dreamRes = await callHandler(getPredictions, {
    exam: 'NEET',
    rank: 9500,
    category: 'General',
    course: 'MBBS',
    state: 'All India (Any State)',
    district: 'All Districts',
    dream: 'All India Institute of Medical Sciences, New Delhi',
  });
  assert.equal(dreamRes.status, 200);
  assert.equal(dreamRes.data.isFallback, true);
  assert.equal(dreamRes.data.dreamCheck.found, true);
  assert.equal(dreamRes.data.dreamCheck.qualified, false);
  assert.equal(dreamRes.data.dreamCheck.currentCutoff, 47);
  assert.equal(dreamRes.data.dreamCheck.gap, 9453);
  console.log('PASS | 3. Dream college check reports exact cutoff and gap even on fallback');

  // 4. 12th Board prediction + dropdown check
  const boardRes = await callHandler(getPredictions, {
    exam: '12th',
    rank: 97,
    category: 'General',
    course: 'B.Sc',
    state: 'Delhi',
    district: 'All Districts',
    dream: 'All Colleges',
  });
  assert.equal(boardRes.status, 200);
  assert.equal(boardRes.data.totalFound, 1);
  assert.equal(boardRes.data.colleges[0].chanceTier, 'borderline');
  assert.equal(boardRes.data.colleges[0].rankMargin, 1);

  const dropRes = await callHandler(getDropdownOptions, {
    exam: 'NEET',
    course: 'MBBS',
    state: 'Delhi',
    district: 'All Districts',
  });
  assert.equal(dropRes.status, 200);
  assert.equal(dropRes.data.names.length, 2);
  console.log('PASS | 4. 12th Board prediction and dropdown options work cleanly');

  console.log('\nALL_4_COLLEGE_PREDICTOR_TESTS_PASSED');
}

run().catch((err) => {
  console.error('PREDICTOR_TEST_FAILED:', err);
  process.exit(1);
});
