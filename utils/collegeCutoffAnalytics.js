'use strict';

const SUPPORTED_YEARS = [2026, 2025, 2024, 2023, 2022];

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

function pickPrimarySliceRows(yearlyCutoffs = [], preferredCategory = null, preferredQuota = null) {
  const rows = [];
  const sortedYears = [...(Array.isArray(yearlyCutoffs) ? yearlyCutoffs : [])].sort(
    (a, b) => Number(b.year || 0) - Number(a.year || 0)
  );

  for (const yrBlock of sortedYears) {
    const year = Number(yrBlock?.year);
    if (!Number.isFinite(year)) continue;
    const entries = Array.isArray(yrBlock?.categoryCutoffs) ? yrBlock.categoryCutoffs : [];
    if (!entries.length) continue;

    let chosen = null;
    if (preferredCategory) {
      const catMatches = entries.filter(
        (e) => String(e.category || '').toLowerCase() === String(preferredCategory).toLowerCase()
      );
      if (catMatches.length) {
        if (preferredQuota && !/^all(?:\s+quotas?)?$/i.test(preferredQuota)) {
          chosen =
            catMatches.find(
              (e) => String(e.quota || '').toLowerCase() === String(preferredQuota).toLowerCase()
            ) || null;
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
            String(e.category || '').toLowerCase() === 'general' &&
            /home\s*state/i.test(String(e.quota || ''))
        ) ||
        entries.find((e) => String(e.category || '').toLowerCase() === 'general') ||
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
function computeAverageAndTrend(yearlyCutoffs = [], preferredCategory = null, preferredQuota = null) {
  const rows = pickPrimarySliceRows(yearlyCutoffs, preferredCategory, preferredQuota);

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
      // Lower closing rank = tougher competition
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
  const district = sanitizeStr(raw.district || '', 120);
  const city = sanitizeStr(raw.city || '', 120);
  const examName = sanitizeStr(raw.examName || 'NEET', 40) || 'NEET';
  const officialWebsiteUrl = sanitizeStr(raw.officialWebsiteUrl, 500);

  if (!collegeName) errors.push(`Item #${idx + 1}: "collegeName" is required.`);
  if (!isValidHttpUrl(officialWebsiteUrl)) {
    errors.push(
      `Item #${idx + 1} (${collegeName || 'Unnamed'}): "officialWebsiteUrl" must be a valid URL starting with http:// or https://.`
    );
  }

  const rawYearly = Array.isArray(raw.yearlyCutoffs) ? raw.yearlyCutoffs : [];
  if (rawYearly.length === 0) {
    errors.push(`Item #${idx + 1} (${collegeName || 'Unnamed'}): "yearlyCutoffs" must contain at least one year entry.`);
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
    errors.push(`Item #${idx + 1} (${collegeName || 'Unnamed'}): No valid closingRank or closingMarks values found in yearlyCutoffs.`);
  }

  if (errors.length > 0) {
    return { valid: false, errors, record: null };
  }

  const { averageCutoff, trend } = computeAverageAndTrend(yearlyCutoffs);
  const record = {
    collegeName,
    district,
    city,
    examName,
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
function evaluateCollegePrediction(doc, { mode = 'rank', value, category = 'General', quota = 'All Quotas' }) {
  const { averageCutoff, trend, rows } = computeAverageAndTrend(
    doc.yearlyCutoffs,
    category,
    quota
  );

  // If college has no cutoffs matching exact category/quota filter, skip it
  if (!rows.length) {
    return { included: false };
  }

  const latest = rows[0];
  if (mode === 'marks') {
    const validMarks = rows.map((r) => r.closingMarks).filter((v) => v > 0);
    if (!validMarks.length) return { included: false };

    const avgMarks = averageCutoff.marks;
    const latestMarks = latest.closingMarks || avgMarks;
    const lowestYearMarks = Math.min(...validMarks);
    const highestSafeBar = Math.max(avgMarks, latestMarks);
    const targetFloor = Math.min(avgMarks, lowestYearMarks) - 12;
    const dreamFloor = targetFloor - 45;

    let safetyCategory = null;
    if (value >= highestSafeBar) safetyCategory = 'Safe';
    else if (value >= targetFloor) safetyCategory = 'Target';
    else if (value >= dreamFloor) safetyCategory = 'Dream';
    else return { included: false };

    return {
      included: true,
      safetyCategory,
      categoryAverageCutoff: averageCutoff,
      latestCutoff: { year: latest.year, rank: latest.closingRank, marks: latest.closingMarks },
      matchedYearlyCutoffs: rows,
      trend: trend || doc.trend || 'STABLE',
      margin: Number((value - avgMarks).toFixed(1)),
    };
  }

  // mode === 'rank' (lower AIR is better)
  const validRanks = rows.map((r) => r.closingRank).filter((v) => v > 0);
  if (!validRanks.length) return { included: false };

  const avgRank = averageCutoff.rank;
  const latestRank = latest.closingRank || avgRank;
  const widestYearRank = Math.max(...validRanks, avgRank);

  // Safe: student's rank is at or better than BOTH 5-year avg & latest closing rank (or >= 8% cushion)
  const safeCeiling = Math.min(avgRank, latestRank);
  // Target: within historical widest closing rank + 10% buffer
  const targetCeiling = Math.max(widestYearRank * 1.1, avgRank + 800);
  // Dream: aspirational reach up to 1.55x widest rank (or +3500 for ultra-low top ranks)
  const dreamCeiling = Math.max(widestYearRank * 1.55, avgRank + 3500);

  let safetyCategory = null;
  if (value <= safeCeiling || value <= avgRank * 0.92) safetyCategory = 'Safe';
  else if (value <= targetCeiling) safetyCategory = 'Target';
  else if (value <= dreamCeiling) safetyCategory = 'Dream';
  else return { included: false };

  return {
    included: true,
    safetyCategory,
    categoryAverageCutoff: averageCutoff,
    latestCutoff: { year: latest.year, rank: latest.closingRank, marks: latest.closingMarks },
    matchedYearlyCutoffs: rows,
    trend: trend || doc.trend || 'STABLE',
    margin: Math.round(avgRank - value),
  };
}

module.exports = {
  SUPPORTED_YEARS,
  sanitizeStr,
  isValidHttpUrl,
  buildCollegeCutoffKey,
  pickPrimarySliceRows,
  computeAverageAndTrend,
  validateCollegeCutoffRecord,
  evaluateCollegePrediction,
};
