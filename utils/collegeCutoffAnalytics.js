'use strict';

const SUPPORTED_YEARS = [2026, 2025, 2024, 2023, 2022];

// Piecewise NEET marks -> AIR estimator used when a college only provides closingRank
const MARKS_TO_RANK_TABLE = [
  [720, 1],
  [715, 20],
  [710, 90],
  [705, 350],
  [700, 950],
  [690, 2200],
  [680, 4200],
  [670, 7200],
  [660, 11500],
  [650, 17500],
  [640, 25000],
  [630, 35000],
  [620, 46000],
  [610, 58000],
  [600, 72000],
  [580, 102000],
  [560, 138000],
  [540, 178000],
  [520, 225000],
  [500, 280000],
  [450, 430000],
  [400, 610000],
  [350, 820000],
  [300, 1050000],
  [200, 1520000],
  [100, 2050000],
  [1, 2350000],
];

function estimateRankFromMarks(rawMarks) {
  const score = Math.max(1, Math.min(720, Number(rawMarks) || 0));
  for (let i = 0; i < MARKS_TO_RANK_TABLE.length - 1; i++) {
    const [m1, r1] = MARKS_TO_RANK_TABLE[i];
    const [m2, r2] = MARKS_TO_RANK_TABLE[i + 1];
    if (score >= m2 && score <= m1) {
      const ratio = (m1 - score) / Math.max(1, m1 - m2);
      return Math.max(1, Math.round(r1 + ratio * (r2 - r1)));
    }
  }
  return 2350000;
}

/**
 * Computes an estimated AIR from student marks by first calibrating against
 * (closingMarks, closingRank) 5-year averages in MongoDB CollegeCutoff records,
 * falling back smoothly to MARKS_TO_RANK_TABLE where DB anchor coverage ends.
 */
function estimateRankFromMarksUsingDb(rawMarks, docs = [], category = 'General') {
  const score = Math.max(1, Math.min(720, Number(rawMarks) || 0));
  const byBucket = new Map();

  for (const doc of Array.isArray(docs) ? docs : []) {
    const rows = pickPrimarySliceRows(doc?.yearlyCutoffs, category, null, {
      allowQuotaFallback: true,
      allowCategoryFallback: true,
    });
    for (const r of rows) {
      const rk = Number(r.closingRank || 0);
      const mk = Number(r.closingMarks || 0);
      if (mk >= 100 && mk <= 720 && rk >= 1) {
        const bucketKey = Math.round(mk);
        if (!byBucket.has(bucketKey)) byBucket.set(bucketKey, []);
        byBucket.get(bucketKey).push(rk);
      }
    }
  }

  const dbPoints = Array.from(byBucket.entries())
    .map(([m, rankArr]) => {
      const sorted = [...rankArr].sort((a, b) => a - b);
      const mid = sorted[Math.floor(sorted.length / 2)];
      return [m, Math.round(mid)];
    })
    .sort((a, b) => b[0] - a[0]);

  if (dbPoints.length === 0) {
    return {
      estimatedRank: estimateRankFromMarks(score),
      source: 'calibration_table',
      anchorCount: 0,
    };
  }

  // Keep monotone decreasing marks -> increasing rank sequence across DB anchors
  const cleanPoints = [];
  for (const pt of dbPoints) {
    if (!cleanPoints.length || pt[1] >= cleanPoints[cleanPoints.length - 1][1]) {
      cleanPoints.push(pt);
    }
  }

  const topDb = cleanPoints[0];
  const bottomDb = cleanPoints[cleanPoints.length - 1];

  let calculated = null;
  if (score >= topDb[0]) {
    if (cleanPoints.length === 1 && topDb[0] < 600) {
      calculated = estimateRankFromMarks(score);
    } else {
      const delta = score - topDb[0];
      calculated = Math.max(1, Math.round(topDb[1] * Math.max(0.08, 1 - delta * 0.015)));
    }
  } else if (score <= bottomDb[0]) {
    const delta = bottomDb[0] - score;
    const tableRank = estimateRankFromMarks(score);
    const tableDiff = Math.max(0, tableRank - estimateRankFromMarks(bottomDb[0]));
    calculated = Math.max(tableRank, Math.round(bottomDb[1] + Math.max(delta * 1000, tableDiff)));
  } else {
    for (let i = 0; i < cleanPoints.length - 1; i++) {
      const [m1, r1] = cleanPoints[i];
      const [m2, r2] = cleanPoints[i + 1];
      if (score >= m2 && score <= m1) {
        const ratio = (m1 - score) / Math.max(1, m1 - m2);
        calculated = Math.max(1, Math.round(r1 + ratio * (r2 - r1)));
        break;
      }
    }
  }

  return {
    estimatedRank: calculated ?? estimateRankFromMarks(score),
    source: 'database_5yr_average',
    anchorCount: cleanPoints.length,
  };
}

const sanitizeStr = (v, max = 200) =>
  String(v ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

function isValidHttpUrl(rawUrl) {
  const s = sanitizeStr(rawUrl, 500);
  if (!/^https?:\/\/.+/i.test(s)) return false;
  try {
    const parsed = new URL(s);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function buildCollegeCutoffKey(doc = {}) {
  const norm = (val) =>
    sanitizeStr(val, 220)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  return [
    norm(doc.examName || 'NEET'),
    norm(doc.collegeName),
    norm(doc.city || doc.district),
    norm(doc.district || doc.city),
  ].join('::');
}

function normalizeCategoryLabel(val = '') {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'gen' || s === 'general' || s === 'open' || s === 'ur') return 'general';
  if (s.includes('obc')) return 'obc';
  if (s.includes('ews')) return 'ews';
  if (s === 'sc' || s.includes('scheduled caste')) return 'sc';
  if (s === 'st' || s.includes('scheduled tribe')) return 'st';
  return s;
}

function pickPrimarySliceRows(
  yearlyCutoffs = [],
  preferredCategory = null,
  preferredQuota = null,
  { allowQuotaFallback = false, allowCategoryFallback = false } = {}
) {
  const rows = [];
  const sortedYears = [...(Array.isArray(yearlyCutoffs) ? yearlyCutoffs : [])].sort(
    (a, b) => Number(b.year || 0) - Number(a.year || 0)
  );

  const normPrefCat = preferredCategory ? normalizeCategoryLabel(preferredCategory) : null;
  const hasSpecificQuota = preferredQuota && !/^all(?:\s+quotas?)?$/i.test(preferredQuota);

  for (const yrBlock of sortedYears) {
    const year = Number(yrBlock?.year);
    if (!Number.isFinite(year)) continue;
    const entries = Array.isArray(yrBlock?.categoryCutoffs) ? yrBlock.categoryCutoffs : [];
    if (!entries.length) continue;

    let chosen = null;
    if (normPrefCat) {
      let catMatches = entries.filter(
        (e) => normalizeCategoryLabel(e.category) === normPrefCat
      );
      if (!catMatches.length && allowCategoryFallback) {
        catMatches = entries.filter((e) => normalizeCategoryLabel(e.category) === 'general');
        if (!catMatches.length) catMatches = entries;
      }

      if (catMatches.length) {
        if (hasSpecificQuota) {
          chosen =
            catMatches.find(
              (e) => String(e.quota || '').trim().toLowerCase() === String(preferredQuota).trim().toLowerCase()
            ) ||
            catMatches.find((e) =>
              String(e.quota || '').toLowerCase().includes(String(preferredQuota).trim().toLowerCase())
            ) ||
            (allowQuotaFallback ? catMatches[0] : null);
        } else {
          chosen =
            catMatches.find((e) => /home\s*state/i.test(String(e.quota || ''))) ||
            catMatches.find((e) => /all\s*india/i.test(String(e.quota || ''))) ||
            catMatches[0];
        }
      }
    } else {
      chosen =
        entries.find(
          (e) =>
            normalizeCategoryLabel(e.category) === 'general' &&
            /home\s*state/i.test(String(e.quota || ''))
        ) ||
        entries.find((e) => normalizeCategoryLabel(e.category) === 'general') ||
        entries[0];
    }

    if (chosen) {
      rows.push({
        year,
        category: sanitizeStr(chosen.category || 'General', 40),
        quota: sanitizeStr(chosen.quota || 'All India', 60),
        openingRank: Math.max(0, Number(chosen.openingRank) || 0),
        closingRank: Math.max(0, Number(chosen.closingRank) || 0),
        closingMarks: Math.max(0, Number(chosen.closingMarks) || 0),
      });
    }
  }

  return rows;
}

/**
 * Computes 5-year averageCutoff { rank, marks } and competition trend
 * ('TOUGHER' | 'EASIER' | 'STABLE') comparing recent years vs older years.
 */
function computeAverageAndTrend(
  yearlyCutoffs = [],
  preferredCategory = null,
  preferredQuota = null,
  sliceOpts = {}
) {
  const rows = pickPrimarySliceRows(yearlyCutoffs, preferredCategory, preferredQuota, sliceOpts);

  const validRanks = rows.map((r) => r.closingRank).filter((v) => v > 0);
  const validMarks = rows.map((r) => r.closingMarks).filter((v) => v > 0);

  const avgRank = validRanks.length
    ? Math.round(validRanks.reduce((sum, v) => sum + v, 0) / validRanks.length)
    : 0;
  const avgMarks = validMarks.length
    ? Number((validMarks.reduce((sum, v) => sum + v, 0) / validMarks.length).toFixed(1))
    : 0;

  let trend = 'STABLE';
  if (rows.length >= 2) {
    const desc = [...rows].sort((a, b) => b.year - a.year);
    const splitIdx = Math.max(1, Math.floor(desc.length / 2));
    const recent = desc.slice(0, splitIdx);
    const older = desc.slice(splitIdx);

    const recentRanks = recent.map((r) => r.closingRank).filter((v) => v > 0);
    const olderRanks = older.map((r) => r.closingRank).filter((v) => v > 0);

    if (recentRanks.length && olderRanks.length) {
      const rAvg = recentRanks.reduce((s, v) => s + v, 0) / recentRanks.length;
      const oAvg = olderRanks.reduce((s, v) => s + v, 0) / olderRanks.length;
      const pctDelta = (rAvg - oAvg) / Math.max(1, oAvg);
      if (pctDelta <= -0.04) trend = 'TOUGHER';
      else if (pctDelta >= 0.04) trend = 'EASIER';
    }

    if (trend === 'STABLE') {
      const recentMarks = recent.map((r) => r.closingMarks).filter((v) => v > 0);
      const olderMarks = older.map((r) => r.closingMarks).filter((v) => v > 0);
      if (recentMarks.length && olderMarks.length) {
        const rmAvg = recentMarks.reduce((s, v) => s + v, 0) / recentMarks.length;
        const omAvg = olderMarks.reduce((s, v) => s + v, 0) / olderMarks.length;
        const markDelta = rmAvg - omAvg;
        if (markDelta >= 4 || markDelta / Math.max(1, omAvg) >= 0.015) trend = 'TOUGHER';
        else if (markDelta <= -4 || markDelta / Math.max(1, omAvg) <= -0.015) trend = 'EASIER';
      }
    }
  }

  return {
    averageCutoff: { rank: avgRank, marks: avgMarks },
    trend,
    rows,
  };
}

/**
 * Validates and normalizes one incoming JSON college record according to the
 * 5-year CollegeCutoff schema.
 */
function validateCollegeCutoffRecord(raw, idx = 0) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: [`Item #${idx + 1} must be a JSON object.`], record: null };
  }

  const collegeName = sanitizeStr(raw.collegeName, 260);
  const state = sanitizeStr(raw.state || '', 120);
  const district = sanitizeStr(raw.district || '', 120);
  const city = sanitizeStr(raw.city || '', 120);
  const examName = sanitizeStr(raw.examName || 'NEET', 40) || 'NEET';
  const course = inferCollegeCourse(collegeName, examName, raw.course);
  const officialWebsiteUrl = sanitizeStr(raw.officialWebsiteUrl, 500);

  if (!collegeName) errors.push(`Item #${idx + 1}: "collegeName" is required.`);
  if (!isValidHttpUrl(officialWebsiteUrl)) {
    errors.push(
      `Item #${idx + 1} (${collegeName || 'Unnamed'}): "officialWebsiteUrl" must be a valid URL starting with http:// or https://.`
    );
  }

  const rawYearly = Array.isArray(raw.yearlyCutoffs) ? raw.yearlyCutoffs : [];
  if (rawYearly.length === 0) {
    errors.push(
      `Item #${idx + 1} (${collegeName || 'Unnamed'}): "yearlyCutoffs" must contain at least one year entry.`
    );
  }

  const cleanYearlyMap = new Map();
  for (const yrObj of rawYearly) {
    const yr = Number(yrObj?.year);
    if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) {
      errors.push(`Item #${idx + 1} (${collegeName || 'Unnamed'}): Invalid year "${yrObj?.year}".`);
      continue;
    }

    const cats = Array.isArray(yrObj?.categoryCutoffs) ? yrObj.categoryCutoffs : [];
    const cleanCats = [];
    for (const c of cats) {
      const category = sanitizeStr(c?.category || 'General', 40);
      const quota = sanitizeStr(c?.quota || 'All India', 60);
      const openingRank = Math.max(0, Number(c?.openingRank) || 0);
      const closingRank = Math.max(0, Number(c?.closingRank) || 0);
      const closingMarks = Math.max(0, Number(c?.closingMarks) || 0);
      if (closingRank <= 0 && closingMarks <= 0) continue;
      cleanCats.push({
        category,
        quota,
        openingRank: Math.round(openingRank),
        closingRank: Math.round(closingRank),
        closingMarks: Number(closingMarks.toFixed(2)),
      });
    }

    if (cleanCats.length > 0) {
      cleanYearlyMap.set(yr, { year: yr, categoryCutoffs: cleanCats });
    }
  }

  const yearlyCutoffs = Array.from(cleanYearlyMap.values()).sort((a, b) => b.year - a.year);
  if (yearlyCutoffs.length === 0 && rawYearly.length > 0) {
    errors.push(
      `Item #${idx + 1} (${collegeName || 'Unnamed'}): No valid closingRank or closingMarks values found in yearlyCutoffs.`
    );
  }

  if (errors.length > 0) {
    return { valid: false, errors, record: null };
  }

  const { averageCutoff, trend } = computeAverageAndTrend(yearlyCutoffs);
  const record = {
    collegeName,
    state,
    district,
    city,
    examName,
    course,
    officialWebsiteUrl,
    yearlyCutoffs,
    averageCutoff,
    trend,
    normalizedKey: buildCollegeCutoffKey({ collegeName, district, city, examName }),
  };

  return { valid: true, errors: [], record };
}

/**
 * Classifies one CollegeCutoff document against a student's rank or marks value.
 * Compares against both the 5-year average and the 2022-2026 yearly cutoffs.
 */
function evaluateCollegePrediction(
  doc,
  {
    mode = 'rank',
    value,
    originalMode = null,
    originalValue = null,
    category = 'General',
    quota = 'All Quotas',
    allowQuotaFallback = false,
    allowCategoryFallback = false,
  }
) {
  const { averageCutoff, trend, rows } = computeAverageAndTrend(
    doc.yearlyCutoffs,
    category,
    quota,
    { allowQuotaFallback, allowCategoryFallback }
  );

  if (!rows.length) {
    return { included: false };
  }

  const latest = rows[0];
  let effectiveMode = mode;
  let effectiveValue = Number(value);

  const validMarks = rows.map((r) => r.closingMarks).filter((v) => v > 0);
  const validRanks = rows.map((r) => r.closingRank).filter((v) => v > 0);

  // If the user searched by Marks/Score and this college stores closingMarks,
  // never suggest a college whose closing marks are higher than the student's score.
  if ((effectiveMode === 'marks' || originalMode === 'marks') && validMarks.length > 0) {
    const studentMarks =
      effectiveMode === 'marks' ? effectiveValue : Number(originalValue);
    const lowestYearMarks = Math.min(...validMarks);
    const marksFloor =
      lowestYearMarks > 0 ? lowestYearMarks : Number(averageCutoff.marks || 0);
    if (
      Number.isFinite(studentMarks) &&
      studentMarks > 0 &&
      marksFloor > 0 &&
      studentMarks < marksFloor
    ) {
      return { included: false };
    }
  }

  // If student searched Marks-wise on a record that only stores Rank, estimate AIR cleanly
  if (effectiveMode === 'marks' && validMarks.length === 0 && validRanks.length > 0) {
    effectiveMode = 'rank';
    effectiveValue = estimateRankFromMarks(effectiveValue);
  }

  if (effectiveMode === 'marks') {
    if (!validMarks.length) return { included: false };

    const avgMarks = averageCutoff.marks;
    const latestMarks = latest.closingMarks || avgMarks;
    const lowestYearMarks = Math.min(...validMarks);
    const safeCushion = avgMarks <= 100 ? 1 : 2;
    const highestSafeBar = Math.max(avgMarks, latestMarks) + safeCushion;
    const targetFloor = avgMarks > 0 ? Math.min(avgMarks, latestMarks) : lowestYearMarks;
    const dreamFloor = lowestYearMarks;

    let safetyCategory = null;
    if (effectiveValue >= highestSafeBar) safetyCategory = 'Safe';
    else if (effectiveValue >= targetFloor) safetyCategory = 'Target';
    else if (effectiveValue >= dreamFloor) safetyCategory = 'Dream';
    else return { included: false };

    return {
      included: true,
      safetyCategory,
      categoryAverageCutoff: averageCutoff,
      latestCutoff: { year: latest.year, rank: latest.closingRank, marks: latest.closingMarks },
      matchedYearlyCutoffs: rows,
      trend: trend || doc.trend || 'STABLE',
      margin: Number((effectiveValue - avgMarks).toFixed(1)),
    };
  }

  // Safe = comfortable cushion below strictest closing rank
  // Target = meets 5-year average / latest closing rank
  // Dream = within historical 5-year widest closing rank (never worse than all cutoffs)
  if (!validRanks.length) return { included: false };

  const avgRank = averageCutoff.rank;
  const latestRank = latest.closingRank || avgRank;
  const widestYearRank = Math.max(...validRanks, avgRank);

  const strictestCutoff = latestRank > 0 ? Math.min(avgRank, latestRank) : avgRank;
  const safeCeiling = strictestCutoff <= 250 ? strictestCutoff : Math.round(strictestCutoff * 0.9);
  const targetCeiling = Math.max(avgRank, latestRank);
  const dreamCeiling = widestYearRank;

  let safetyCategory = null;
  if (effectiveValue <= safeCeiling) safetyCategory = 'Safe';
  else if (effectiveValue <= targetCeiling) safetyCategory = 'Target';
  else if (effectiveValue <= dreamCeiling) safetyCategory = 'Dream';
  else return { included: false };

  return {
    included: true,
    safetyCategory,
    categoryAverageCutoff: averageCutoff,
    latestCutoff: { year: latest.year, rank: latest.closingRank, marks: latest.closingMarks },
    matchedYearlyCutoffs: rows,
    trend: trend || doc.trend || 'STABLE',
    margin: Math.round(avgRank - effectiveValue),
  };
}

function inferCollegeCourse(collegeName = '', examName = '', explicitCourse = '') {
  const cleanExplicit = sanitizeStr(explicitCourse || '', 60);
  if (cleanExplicit && !/^all(?:\s+courses?)?$/i.test(cleanExplicit)) {
    return cleanExplicit;
  }
  const n = String(collegeName || '').toLowerCase();
  const e = String(examName || '').toLowerCase();
  if (/\b(bams|ayurved|ayurvedic)\b/.test(n)) return 'BAMS';
  if (/\b(bhms|homoeo|homeopath)\b/.test(n)) return 'BHMS';
  if (/\b(bums|unani)\b/.test(n)) return 'BUMS';
  if (/\b(bds|dental)\b/.test(n)) return 'BDS';
  if (/\b(nursing|b\.?sc\.?\s*nurs)\b/.test(n)) return 'B.Sc Nursing';
  if (/\b(b\.?pharm|pharmacy)\b/.test(n)) return 'B.Pharm';
  if (/\b(mbbs|medical|aiims|jipmer|esic|afmc|gmc|medical\s+college)\b/.test(n)) {
    return /12|board|cuet/.test(e) ? 'UG Degree / 12th' : 'MBBS';
  }
  if (/12|board|cuet|ug/.test(e)) return 'UG Degree / 12th';
  return 'MBBS';
}

module.exports = {
  SUPPORTED_YEARS,
  inferCollegeCourse,
  estimateRankFromMarks,
  estimateRankFromMarksUsingDb,
  sanitizeStr,
  isValidHttpUrl,
  buildCollegeCutoffKey,
  normalizeCategoryLabel,
  pickPrimarySliceRows,
  computeAverageAndTrend,
  validateCollegeCutoffRecord,
  evaluateCollegePrediction,
};
