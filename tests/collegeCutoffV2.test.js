'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

process.env.NODE_ENV = 'test';
const backendDir = path.resolve(__dirname, '..');

const {
  computeAverageAndTrend,
  validateCollegeCutoffRecord,
  evaluateCollegePrediction,
  isValidHttpUrl,
} = require('../utils/collegeCutoffAnalytics');

const MGM_SAMPLE = {
  collegeName: 'Mahatma Gandhi Memorial Medical College (MGM)',
  state: 'Madhya Pradesh',
  district: 'Indore',
  city: 'Indore',
  examName: 'NEET',
  officialWebsiteUrl: 'https://www.mgmmcindore.in',
  yearlyCutoffs: [
    {
      year: 2026,
      categoryCutoffs: [
        { category: 'General', quota: 'Home State', openingRank: 1800, closingRank: 6500, closingMarks: 642 },
      ],
    },
    {
      year: 2025,
      categoryCutoffs: [
        { category: 'General', quota: 'Home State', openingRank: 1950, closingRank: 6800, closingMarks: 638 },
      ],
    },
    {
      year: 2024,
      categoryCutoffs: [
        { category: 'General', quota: 'Home State', openingRank: 2100, closingRank: 7100, closingMarks: 632 },
      ],
    },
    {
      year: 2023,
      categoryCutoffs: [
        { category: 'General', quota: 'Home State', openingRank: 2200, closingRank: 7400, closingMarks: 626 },
      ],
    },
    {
      year: 2022,
      categoryCutoffs: [
        { category: 'General', quota: 'Home State', openingRank: 2400, closingRank: 7800, closingMarks: 618 },
      ],
    },
  ],
};

// 1. Validate URL validator, 5-year Average & TOUGHER/EASIER/STABLE Trend calculation
{
  assert.equal(isValidHttpUrl('https://www.mgmmcindore.in'), true);
  assert.equal(isValidHttpUrl('ftp://bad.org'), false);
  assert.equal(isValidHttpUrl('not-a-url'), false);

  const check = validateCollegeCutoffRecord(MGM_SAMPLE, 0);
  assert.equal(check.valid, true);
  assert.equal(check.record.averageCutoff.rank, 7120);
  assert.equal(check.record.averageCutoff.marks, 631.2);
  assert.equal(check.record.trend, 'TOUGHER');

  const easierCheck = computeAverageAndTrend([
    { year: 2026, categoryCutoffs: [{ category: 'General', quota: 'All India', closingRank: 15000, closingMarks: 590 }] },
    { year: 2022, categoryCutoffs: [{ category: 'General', quota: 'All India', closingRank: 10000, closingMarks: 620 }] },
  ]);
  assert.equal(easierCheck.trend, 'EASIER');
  console.log('PASS | 1. 5-year averageCutoff, TOUGHER/EASIER trends & http/https URL validation verified');
}

// 2. Validate Safe / Target / Dream Classification & Strict Cutoff Exclusion (Rank-wise & Marks-wise)
{
  const { record } = validateCollegeCutoffRecord(MGM_SAMPLE, 0);
  const doc = { _id: '65f222222222222222222001', ...record };

  const safeRank = evaluateCollegePrediction(doc, { mode: 'rank', value: 5000, category: 'General', quota: 'Home State' });
  assert.equal(safeRank.safetyCategory, 'Safe');

  const targetRank = evaluateCollegePrediction(doc, { mode: 'rank', value: 7000, category: 'General', quota: 'Home State' });
  assert.equal(targetRank.safetyCategory, 'Target');

  const dreamRank = evaluateCollegePrediction(doc, { mode: 'rank', value: 7500, category: 'General', quota: 'Home State' });
  assert.equal(dreamRank.safetyCategory, 'Dream');

  const worseRank = evaluateCollegePrediction(doc, { mode: 'rank', value: 9800, category: 'General', quota: 'Home State' });
  assert.equal(worseRank.included, false, 'Rank worse than all closing cutoffs must not be suggested');

  const safeMarks = evaluateCollegePrediction(doc, { mode: 'marks', value: 650, category: 'General', quota: 'Home State' });
  assert.equal(safeMarks.safetyCategory, 'Safe');

  const targetMarks = evaluateCollegePrediction(doc, { mode: 'marks', value: 635, category: 'General', quota: 'Home State' });
  assert.equal(targetMarks.safetyCategory, 'Target');

  const dreamMarks = evaluateCollegePrediction(doc, { mode: 'marks', value: 622, category: 'General', quota: 'Home State' });
  assert.equal(dreamMarks.safetyCategory, 'Dream');

  const lowMarks = evaluateCollegePrediction(doc, { mode: 'marks', value: 585, category: 'General', quota: 'Home State' });
  assert.equal(lowMarks.included, false, 'Marks lower than closing cutoffs must not be suggested');

  const boardLowMarks = evaluateCollegePrediction(
    {
      _id: '65f222222222222222222099',
      examName: '12th',
      yearlyCutoffs: [
        { year: 2026, categoryCutoffs: [{ category: 'General', quota: 'All India', closingMarks: 94 }] },
        { year: 2025, categoryCutoffs: [{ category: 'General', quota: 'All India', closingMarks: 92 }] },
      ],
      averageCutoff: { rank: 0, marks: 93 },
    },
    { mode: 'marks', value: 80, category: 'General', quota: 'All India' }
  );
  assert.equal(boardLowMarks.included, false, 'Lower 12th marks must not match higher closing marks');
  console.log('PASS | 2. Rank-wise & Marks-wise Safe/Target/Dream & strict exclusion verified');
}

// 3. In-process Controller tests for bulkJsonUpload (upsert), updateCollegeCutoff, deleteCollegeCutoff & v2 predict
async function runControllerSuite() {
  const cutoffStore = [];

  const CollegeCutoffMock = {
    find(query = {}) {
      let rows = cutoffStore.filter((d) => {
        if (query.examName instanceof RegExp && !query.examName.test(d.examName)) return false;
        if (query.state?.$regex && !new RegExp(query.state.$regex, 'i').test(d.state || '')) return false;
        if (query.district?.$regex && !new RegExp(query.district.$regex, 'i').test(d.district)) return false;
        if (query.city?.$regex && !new RegExp(query.city.$regex, 'i').test(d.city)) return false;
        if (Array.isArray(query.$or)) {
          const anyOr = query.$or.some((cond) => {
            if (cond.city?.$regex && new RegExp(cond.city.$regex, 'i').test(d.city || '')) return true;
            if (cond.district?.$regex && new RegExp(cond.district.$regex, 'i').test(d.district || '')) return true;
            return false;
          });
          if (!anyOr) return false;
        }
        return true;
      });
      const chain = {
        sort() { return chain; },
        limit(n) { rows = rows.slice(0, n); return chain; },
        select() { return chain; },
        async lean() { return rows; },
      };
      return chain;
    },
    async bulkWrite(ops) {
      let upsertedCount = 0;
      let matchedCount = 0;
      for (const op of ops) {
        const key = op.updateOne.filter.normalizedKey;
        const idx = cutoffStore.findIndex((d) => d.normalizedKey === key);
        if (idx === -1) {
          cutoffStore.push({
            _id: `65f22222222222222222${String(cutoffStore.length + 1).padStart(4, '0')}`,
            ...op.updateOne.update.$set,
          });
          upsertedCount++;
        } else {
          cutoffStore[idx] = { ...cutoffStore[idx], ...op.updateOne.update.$set };
          matchedCount++;
        }
      }
      return { upsertedCount, matchedCount, modifiedCount: matchedCount };
    },
    findById(id) {
      const found = cutoffStore.find((d) => String(d._id) === String(id)) || null;
      const chain = {
        select() { return chain; },
        async lean() { return found; },
      };
      return chain;
    },
    findByIdAndUpdate(id, update) {
      const idx = cutoffStore.findIndex((d) => String(d._id) === String(id));
      const updated = idx === -1 ? null : (cutoffStore[idx] = { ...cutoffStore[idx], ...update.$set });
      return { async lean() { return updated; } };
    },
    async findByIdAndDelete(id) {
      const idx = cutoffStore.findIndex((d) => String(d._id) === String(id));
      if (idx === -1) return null;
      return cutoffStore.splice(idx, 1)[0];
    },
  };

  require.cache[require.resolve(path.join(backendDir, 'models/CollegeCutoff.js'))] = {
    loaded: true,
    exports: CollegeCutoffMock,
  };

  const cutoffCtrl = require(path.join(backendDir, 'controllers/collegeCutoffController.js'));
  const predictCtrl = require(path.join(backendDir, 'controllers/predictController.js'));

  const invoke = (handler, reqInit = {}) =>
    new Promise((resolve) => {
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        headers: {},
        setHeader(k, v) { this.headers[k] = v; return this; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; resolve(this); return this; },
      });
      Promise.resolve(handler({ body: {}, query: {}, params: {}, ...reqInit }, res));
    });

  // 3a. Bad URL rejected cleanly
  const badUrlRes = await invoke(cutoffCtrl.bulkJsonUpload, {
    body: { colleges: [{ ...MGM_SAMPLE, officialWebsiteUrl: 'ftp://invalid.com' }] },
  });
  assert.equal(badUrlRes.statusCode, 400);

  // 3b. Bulk JSON upload & duplicate-free re-upload upsert
  const firstUpload = await invoke(cutoffCtrl.bulkJsonUpload, { body: { colleges: [MGM_SAMPLE] } });
  assert.equal(firstUpload.statusCode, 200);
  assert.equal(firstUpload.body.insertedCount, 1);
  assert.equal(cutoffStore.length, 1);

  const secondUpload = await invoke(cutoffCtrl.bulkJsonUpload, { body: { colleges: [MGM_SAMPLE] } });
  assert.equal(secondUpload.statusCode, 200);
  assert.equal(secondUpload.body.insertedCount, 0);
  assert.equal(secondUpload.body.updatedCount, 1);
  assert.equal(cutoffStore.length, 1, 'Re-upload must upsert instead of duplicating');

  // 3c. Predict API (rank-wise + DB-calibrated marks-wise + cascading state/city)
  const rankPred = await invoke(predictCtrl.getPredictions, {
    body: { examName: 'NEET', mode: 'rank', value: 7000, category: 'General', quota: 'Home State', state: 'Madhya Pradesh', district: 'Indore', city: 'Indore' },
  });
  assert.equal(rankPred.statusCode, 200);
  assert.equal(rankPred.body.summary.targetCount, 1);
  assert.equal(rankPred.body.colleges[0].state, 'Madhya Pradesh');
  assert.equal(rankPred.body.colleges[0].officialWebsiteUrl, 'https://www.mgmmcindore.in');
  assert.equal(rankPred.body.colleges[0].yearlyCutoffs.length, 5);

  // Student with low marks or poor rank must receive 0 suggestions (never higher-cutoff colleges)
  const lowMarksApiRes = await invoke(predictCtrl.getPredictions, {
    body: { examName: 'NEET', mode: 'marks', value: 450, category: 'General', quota: 'Home State', state: 'Madhya Pradesh' },
  });
  assert.equal(lowMarksApiRes.statusCode, 200);
  assert.equal(lowMarksApiRes.body.totalFound, 0);
  assert.equal(lowMarksApiRes.body.colleges.length, 0);

  const poorRankApiRes = await invoke(predictCtrl.getPredictions, {
    body: { examName: 'NEET', mode: 'rank', value: 90000, category: 'General', quota: 'Home State', state: 'Madhya Pradesh' },
  });
  assert.equal(poorRankApiRes.statusCode, 200);
  assert.equal(poorRankApiRes.body.totalFound, 0);
  assert.equal(poorRankApiRes.body.colleges.length, 0);

  const pagedCompactPred = await invoke(predictCtrl.getPredictions, {
    body: {
      examName: 'NEET',
      mode: 'rank',
      value: 7500,
      category: 'General',
      quota: 'Home State',
      state: 'Madhya Pradesh',
      page: 1,
      limit: 1,
      compact: true,
    },
  });
  assert.equal(pagedCompactPred.statusCode, 200);
  assert.equal(pagedCompactPred.body.colleges.length, 1);
  assert.equal(pagedCompactPred.body.colleges[0].yearlyCutoffs, undefined);
  assert.equal(pagedCompactPred.body.colleges[0].matchedYearlyCutoffs.length, 5);
  assert.equal(pagedCompactPred.body.pagination.page, 1);
  assert.equal(pagedCompactPred.body.pagination.limit, 1);
  assert.equal(pagedCompactPred.body.pagination.hasMore, false);

  const badDetailRes = await invoke(predictCtrl.getCollegeCutoffDetail, {
    params: { id: 'not-an-object-id' },
  });
  assert.equal(badDetailRes.statusCode, 400);

  const goodDetailRes = await invoke(predictCtrl.getCollegeCutoffDetail, {
    params: { id: cutoffStore[0]._id },
  });
  assert.equal(goodDetailRes.statusCode, 200);
  assert.equal(goodDetailRes.body.college.yearlyCutoffs.length, 5);

  const marksPred = await invoke(predictCtrl.getPredictions, {
    body: { examName: 'NEET', mode: 'marks', value: 650, category: 'General', quota: 'Home State', state: 'Madhya Pradesh' },
  });
  assert.equal(marksPred.statusCode, 200);
  assert.equal(marksPred.body.effectiveMode, 'rank');
  assert.ok(marksPred.body.calculatedRank > 0);
  assert.equal(marksPred.body.summary.safeCount, 1);

  const metaRes = await invoke(predictCtrl.getPredictorMeta, {});
  assert.equal(metaRes.statusCode, 200);
  assert.deepEqual(metaRes.body.cutoffFacets.statesByExam.NEET, ['Madhya Pradesh']);
  assert.deepEqual(metaRes.body.cutoffFacets.citiesByState['Madhya Pradesh'], ['Indore']);
  assert.deepEqual(metaRes.body.cutoffFacets.courses, ['MBBS']);

  const dirRes = await invoke(predictCtrl.getCollegeDirectory, { query: { search: 'Mahatma', examName: 'NEET' } });
  assert.equal(dirRes.statusCode, 200);
  assert.equal(dirRes.body.colleges.length, 1);
  assert.equal(dirRes.body.colleges[0].course, 'MBBS');

  const dirBoardRes = await invoke(predictCtrl.getCollegeDirectory, { query: { examName: '12th' } });
  assert.equal(dirBoardRes.statusCode, 200);
  assert.equal(dirBoardRes.body.colleges.length, 0, 'NEET college must not appear in 12th directory');

  const dreamFilteredRes = await invoke(predictCtrl.getPredictions, {
    body: {
      examName: 'NEET',
      course: 'MBBS',
      mode: 'rank',
      value: 5000,
      category: 'General',
      quota: 'Home State',
      dreamCollegeIds: [cutoffStore[0]._id],
      safetyFilter: 'Dream',
    },
  });
  assert.equal(dreamFilteredRes.statusCode, 200);
  assert.equal(dreamFilteredRes.body.summary.dreamCount, 1);
  assert.equal(dreamFilteredRes.body.colleges.length, 1);
  assert.equal(dreamFilteredRes.body.colleges[0].safetyCategory, 'Dream');
  assert.equal(dreamFilteredRes.body.colleges[0].isUserDream, true);
  assert.equal(dreamFilteredRes.body.colleges[0].dreamEligible, true);

  const ineligibleDreamRes = await invoke(predictCtrl.getPredictions, {
    body: {
      examName: 'NEET',
      course: 'MBBS',
      mode: 'rank',
      value: 9800,
      category: 'General',
      quota: 'Home State',
      dreamCollegeIds: [cutoffStore[0]._id],
      safetyFilter: 'Dream',
    },
  });
  assert.equal(ineligibleDreamRes.statusCode, 200);
  assert.equal(ineligibleDreamRes.body.summary.dreamCount, 0);
  assert.equal(ineligibleDreamRes.body.colleges.length, 0, 'Ineligible Dream college must not be listed in Dream');

  // 3d. Edit & recalculate average + trend
  const targetId = cutoffStore[0]._id;
  const editRes = await invoke(cutoffCtrl.updateCollegeCutoff, {
    params: { id: targetId },
    body: {
      ...MGM_SAMPLE,
      yearlyCutoffs: [
        { year: 2026, categoryCutoffs: [{ category: 'General', quota: 'Home State', openingRank: 5000, closingRank: 15000, closingMarks: 595 }] },
        { year: 2022, categoryCutoffs: [{ category: 'General', quota: 'Home State', openingRank: 2400, closingRank: 7800, closingMarks: 618 }] },
      ],
    },
  });
  assert.equal(editRes.statusCode, 200);
  assert.equal(editRes.body.college.averageCutoff.rank, 11400);
  assert.equal(editRes.body.college.trend, 'EASIER');

  // 3e. Delete
  const delRes = await invoke(cutoffCtrl.deleteCollegeCutoff, { params: { id: targetId } });
  assert.equal(delRes.statusCode, 200);
  assert.equal(cutoffStore.length, 0);

  console.log('PASS | 3. Bulk JSON upsert, edit auto-recalculation, delete & v2 Rank/Marks Predict API verified');
  console.log('\nALL_COLLEGECUTOFF_V2_TESTS_PASSED');
}

runControllerSuite().catch((err) => {
  console.error('V2_TEST_FAILED:', err);
  process.exit(1);
});
