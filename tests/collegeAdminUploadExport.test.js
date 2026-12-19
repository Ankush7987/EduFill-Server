'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');

const {
  detectIndianState,
  canonicalCollegeName,
  parseMccPdfText,
  classifyUploadConflicts,
  planDatabaseDeduplication,
} = require('../utils/mccPdfParser');

// Test 1: MCC Multi-Format PDF Parsing + Zero Intra-PDF Duplicates + State Detection
{
  const sampleLines = [
    'Page 1 of 400',
    'SNo Rank Allotted Quota Allotted Institute Course Allotted Category Candidate Category Remarks',
    '1 48 All India AIIMS, Ansari Nagar, New Delhi, 110029 MBBS Open GN Allotted',
    '2 185 All India AIIMS, Ansari Nagar, New Delhi, 110029 MBBS Open OBC Reported',
    '3 210 All India AIIMS, Ansari Nagar, New Delhi, 110029 MBBS OBC OBC Retained',
    '4 640 Open Seat Quota King George Medical University, Lucknow, Uttar Pradesh MBBS EWS EWS Upgraded',
    '5 1420 B.Sc Nursing All India AIIMS Jodhpur Rajasthan B.Sc (Hons.) Nursing SC SC Allotted',
  ];
  const parsed = parseMccPdfText(sampleLines.join(' '), sampleLines, { exam: 'NEET' });
  assert.equal(parsed.matchedRows, 5, 'Should parse all 5 MCC rows across statuses & formats');
  assert.equal(parsed.colleges.length, 3, 'Should deduplicate intra-PDF into 3 unique colleges');

  const aiimsDelhi = parsed.colleges.find((c) => canonicalCollegeName(c.name).includes('aiims ansari nagar'));
  assert.ok(aiimsDelhi);
  assert.equal(aiimsDelhi.state, 'Delhi', 'Should auto-detect Delhi from pincode/name');
  assert.equal(aiimsDelhi.cutoffs.General, 185, 'Should keep wider closing rank 185 for Open/General');
  assert.equal(aiimsDelhi.cutoffs.OBC, 210, 'Should store 210 for OBC');

  const kgmu = parsed.colleges.find((c) => c.name.includes('King George'));
  assert.equal(kgmu.state, 'Uttar Pradesh');
  assert.equal(kgmu.cutoffs.EWS, 640);

  const aiimsJodhpur = parsed.colleges.find((c) => c.name.includes('Jodhpur'));
  assert.equal(aiimsJodhpur.course, 'B.Sc. Nursing');
  assert.equal(aiimsJodhpur.state, 'Rajasthan');
  assert.equal(aiimsJodhpur.cutoffs.SC, 1420);
  console.log('PASS | 1. Multi-format MCC PDF parser extracts rows accurately without intra-PDF duplicates');
}

// Test 2: Summary Table Format PDF Parsing + PIN State Fallback
{
  const lines = [
    'Page 1 of 2',
    'College Name Exam Course State General OBC EWS SC ST',
    '1 Seth GS Medical College Mumbai NEET MBBS Maharashtra 650 1100 1250 14000 32000',
    '2 Madras Medical College NEET MBBS Tamil Nadu 980 - - 16500 -',
  ];
  const parsed = parseMccPdfText(lines.join(' '), lines, { exam: 'NEET' });
  assert.equal(parsed.detectedFormat, 'SUMMARY_TABLE');
  assert.equal(parsed.colleges.length, 2);
  assert.equal(parsed.colleges[0].cutoffs.General, 650);
  assert.equal(parsed.colleges[1].state, 'Tamil Nadu');
  assert.equal(detectIndianState('Some Institute, 462001'), 'Madhya Pradesh');
  console.log('PASS | 2. Summary table PDF parsing & PIN code state fallback work accurately');
}

// Test 3: Conflict Detection & Database Deduplication Plan (Zero Cutoff Loss)
{
  const dbDocs = [
    {
      _id: '65f111111111111111111001',
      name: 'AIIMS, Ansari Nagar, New Delhi, 110029',
      course: 'MBBS',
      exam: 'NEET',
      state: 'India',
      cutoffs: { General: 120, OBC: 0, EWS: 250, SC: 0, ST: 0 },
    },
    {
      _id: '65f111111111111111111002',
      name: 'AIIMS Ansari Nagar New Delhi',
      course: 'MBBS',
      exam: 'NEET',
      state: 'Delhi',
      cutoffs: { General: 95, OBC: 240, EWS: 0, SC: 900, ST: 1800 },
    },
  ];

  const dedupPlan = planDatabaseDeduplication(dbDocs);
  assert.equal(dedupPlan.duplicateGroupsCount, 1);
  assert.equal(dedupPlan.redundantCount, 1);
  assert.equal(dedupPlan.updates[0].state, 'Delhi');
  assert.deepEqual(dedupPlan.updates[0].cutoffs, {
    General: 120,
    OBC: 240,
    EWS: 250,
    SC: 900,
    ST: 1800,
  });

  const classified = classifyUploadConflicts(
    [
      {
        name: 'AIIMS Ansari Nagar New Delhi',
        course: 'MBBS',
        exam: 'NEET',
        state: 'Delhi',
        cutoffs: { General: 200, OBC: 260, EWS: 0, SC: 0, ST: 0 },
      },
      {
        name: 'BMCRI Bengaluru',
        course: 'MBBS',
        exam: 'NEET',
        state: 'Karnataka',
        cutoffs: { General: 2200, OBC: 3100, EWS: 3500, SC: 22000, ST: 45000 },
      },
    ],
    [dbDocs[1]]
  );
  assert.equal(classified.conflicts.length, 1);
  assert.equal(classified.newColleges.length, 1);
  assert.equal(classified.valueChangedCount, 1);
  console.log('PASS | 3. Conflict detection & lossless duplicate merger verified');
}

// Test 4: Controller In-Process cleanDuplicates (dryRun + commit) and exportColleges (> 300 rows)
async function runControllerTests() {
  const backendDir = path.resolve(__dirname, '..');
  const store = Array.from({ length: 350 }).map((_, idx) => ({
    _id: `65f11111111111111111${String(idx).padStart(4, '0')}`,
    name: idx === 1 ? 'Sample Medical College, Pune' : `Medical College ${idx}`,
    course: 'MBBS',
    exam: 'NEET',
    state: idx === 1 ? 'India' : 'Maharashtra',
    cutoffs: { General: 1000 + idx, OBC: 1200 + idx, EWS: 0, SC: 0, ST: 0 },
  }));
  // Add an intentional duplicate for index 0
  store[1].name = 'Medical College 0';
  store[1].cutoffs = { General: 900, OBC: 1500, EWS: 1600, SC: 0, ST: 0 };

  const CollegeMock = {
    find: () => ({
      lean: async () => store.map((d) => ({ ...d, cutoffs: { ...d.cutoffs } })),
    }),
    bulkWrite: async (ops) => {
      for (const op of ops) {
        const u = op.updateOne;
        const target = store.find((d) => String(d._id) === String(u.filter._id));
        if (target && u.update.$set) Object.assign(target, u.update.$set);
      }
      return { ok: 1 };
    },
    deleteMany: async (query) => {
      const ids = new Set((query?._id?.$in || []).map(String));
      const before = store.length;
      for (let i = store.length - 1; i >= 0; i--) {
        if (ids.has(String(store[i]._id))) store.splice(i, 1);
      }
      return { deletedCount: before - store.length };
    },
  };

  require.cache[require.resolve(path.join(backendDir, 'models/College.js'))] = {
    loaded: true,
    exports: CollegeMock,
  };

  const controller = require(path.join(backendDir, 'controllers/collegeController.js'));

  const invoke = (handler, reqInit = {}) =>
    new Promise((resolve) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.body = null;
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (payload) => {
        res.body = payload;
        resolve(res);
        return res;
      };
      Promise.resolve(handler({ query: {}, body: {}, params: {}, ...reqInit }, res));
    });

  // Dry run should NOT delete anything
  const dryRes = await invoke(controller.cleanDuplicates, { body: { dryRun: true } });
  assert.equal(dryRes.statusCode, 200);
  assert.equal(dryRes.body.dryRun, true);
  assert.equal(dryRes.body.redundantCount, 1);
  assert.equal(store.length, 350, 'Dry run must not mutate DB');

  // Execute cleanDuplicates
  const cleanRes = await invoke(controller.cleanDuplicates, { body: { dryRun: false } });
  assert.equal(cleanRes.statusCode, 200);
  assert.equal(cleanRes.body.deletedCount, 1);
  assert.equal(store.length, 349);
  assert.equal(store[0].cutoffs.General, 1000);
  assert.equal(store[0].cutoffs.OBC, 1500);
  assert.equal(store[0].cutoffs.EWS, 1600);

  // Export endpoint must return all 349 records without 300-row cap
  const exportRes = await invoke(controller.exportColleges, { query: { scope: 'all' } });
  assert.equal(exportRes.statusCode, 200);
  assert.equal(exportRes.body.totalCount, 349);
  assert.equal(exportRes.body.colleges.length, 349);

  console.log('PASS | 4. Controller cleanDuplicates (dryRun & merge) + full export (>300 records) verified');
  console.log('\nALL_4_ADMIN_UPLOAD_EXPORT_TESTS_PASSED');
}

runControllerTests().catch((err) => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
