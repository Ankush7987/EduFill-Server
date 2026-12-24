'use strict';

const College = require('../models/College');
const CollegeCutoff = require('../models/CollegeCutoff');
const {
  inferCollegeCourse,
  estimateRankFromMarks,
  estimateRankFromMarksUsingDb,
  evaluateCollegePrediction,
} = require('../utils/collegeCutoffAnalytics');
const { applyPublicEdgeCache } = require('../utils/cacheHeaders');

const CATEGORIES = new Set(['General', 'OBC', 'EWS', 'SC', 'ST']);
const CATEGORY_KEYS = ['General', 'OBC', 'EWS', 'SC', 'ST'];
const EXAMS = new Set(['NEET', '12th']);
const ALL_INDIA = 'All India (Any State)';
const ALL_DISTRICTS = 'All Districts';

class BoundedTtlCache {
  constructor({ ttlMs, maxEntries }) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }

    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this.store.size >= this.maxEntries) this.store.delete(this.store.keys().next().value);
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  clear() {
    this.store.clear();
  }
}

const predictionCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 800 });
const collegeDetailCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 500 });
const directoryCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 20 });
const dropdownCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 600 });
const metaCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 10 });
const PREDICT_SELECT_FIELDS =
  '_id collegeName state district city examName course officialWebsiteUrl yearlyCutoffs averageCutoff trend';
const PREDICT_QUERY_LIMIT = 2_500;
const isValidObjectId = (v) => /^[0-9a-fA-F]{24}$/.test(String(v || ''));

const sanitizeText = (value, maxLength = 100) =>
  String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);

const escapeRegex = (value) => String(value).replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
const exactRegex = (value) => new RegExp('^' + escapeRegex(value) + '$', 'i');

function buildFlexibleExamRegex(examName = '') {
  const s = sanitizeText(examName, 40).toLowerCase();
  if (!s || s === 'all') return null;
  if (s === 'neet' || s === 'neet ug' || s === 'neet-ug') {
    return /^neet(?:\s*-?\s*ug)?$/i;
  }
  if (s === 'jee' || s === 'jee main' || s === 'jee-main') {
    return /^jee(?:\s*-?\s*main)?$/i;
  }
  if (s === 'cuet' || s === 'cuet ug' || s === 'cuet-ug') {
    return /^cuet(?:\s*-?\s*ug)?$/i;
  }
  return new RegExp('^' + escapeRegex(examName), 'i');
}

// ============================================================================
// NEW 5-YEAR COLLEGECUTOFF PREDICTION PIPELINE (Safe / Target / Dream)
// ============================================================================
function isV2PredictRequest(body = {}) {
  return (
    body.mode === 'rank' ||
    body.mode === 'marks' ||
    body.examName !== undefined ||
    body.value !== undefined ||
    body.quota !== undefined
  );
}

function parseV2PredictRequest(body = {}) {
  const examName = sanitizeText(body.examName || body.exam || 'NEET', 40) || 'NEET';
  const course = sanitizeText(body.course || 'All Courses', 60) || 'All Courses';
  const mode = body.mode === 'marks' ? 'marks' : 'rank';
  const value = Number(body.value ?? body.rank);
  const category = sanitizeText(body.category || 'General', 40) || 'General';
  const quota = sanitizeText(body.quota || 'All Quotas', 60) || 'All Quotas';
  const state = sanitizeText(body.state || '', 120);
  const district = sanitizeText(body.district || '', 120);
  const city = sanitizeText(body.city || '', 120);
  const rawPage = Number(body.page || 1);
  const page = Number.isFinite(rawPage) ? Math.min(500, Math.max(1, Math.round(rawPage))) : 1;
  const rawLimit = Number(body.limit || 100);
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 100;
  const rawSafety = sanitizeText(body.safetyFilter || 'All', 20);
  const safetyFilter = ['All', 'Safe', 'Target', 'Dream', 'MyDream'].includes(rawSafety)
    ? rawSafety
    : 'All';
  const rawSort = sanitizeText(body.sortBy || 'safety', 20).toLowerCase();
  const sortBy = ['safety', 'closest', 'rank', 'marks'].includes(rawSort) ? rawSort : 'safety';
  const search = sanitizeText(body.search || '', 80).toLowerCase();
  const compact = Boolean(body.compact);
  const dreamCollegeIds = Array.isArray(body.dreamCollegeIds)
    ? Array.from(
        new Set(
          body.dreamCollegeIds
            .map((id) => sanitizeText(id, 40))
            .filter((id) => isValidObjectId(id))
        )
      ).slice(0, 200)
    : [];

  if (!Number.isFinite(value) || value <= 0 || value > 10_000_000) {
    throw Object.assign(
      new Error(
        mode === 'marks'
          ? 'Please enter valid marks greater than 0.'
          : 'Please enter a valid positive rank.'
      ),
      { status: 400 }
    );
  }

  return {
    examName,
    course,
    mode,
    value,
    category,
    quota,
    state,
    district,
    city,
    page,
    limit,
    safetyFilter,
    sortBy,
    search,
    compact,
    dreamCollegeIds,
  };
}

function isAllCourseFilter(course = '') {
  return !course || /^all(?:\s+courses?)?$/i.test(String(course).trim());
}

function filterDocsByCourse(docs = [], course = '') {
  if (isAllCourseFilter(course)) return docs;
  const target = String(course).trim().toLowerCase();
  return docs.filter(
    (d) => inferCollegeCourse(d.collegeName, d.examName, d.course).toLowerCase() === target
  );
}

function isWildcardLocation(val = '') {
  return !val || /^all(?:\s+(?:india(?:\s*\(any\s*state\))?|states?|districts?|cit(?:y|ies).*))?$/i.test(val.trim());
}

function buildCollegeCutoffQuery(
  { examName, state, district, city },
  { includeState = true, includeLocation = true } = {}
) {
  const query = {};
  const examRegex = buildFlexibleExamRegex(examName);
  if (examRegex) query.examName = examRegex;

  if (includeState && !isWildcardLocation(state)) {
    query.state = { $regex: `^${escapeRegex(state)}$`, $options: 'i' };
  }

  if (includeLocation) {
    const hasDist = !isWildcardLocation(district);
    const hasCity = !isWildcardLocation(city);
    if (hasDist && hasCity && district.toLowerCase() === city.toLowerCase()) {
      const safe = escapeRegex(city);
      query.$or = [
        { city: { $regex: safe, $options: 'i' } },
        { district: { $regex: safe, $options: 'i' } },
      ];
    } else {
      if (hasDist) query.district = { $regex: escapeRegex(district), $options: 'i' };
      if (hasCity) {
        const safe = escapeRegex(city);
        query.$or = [
          { city: { $regex: safe, $options: 'i' } },
          { district: { $regex: safe, $options: 'i' } },
        ];
      }
    }
  }
  return query;
}

function scoreCutoffsList(docs, evalOpts) {
  const matched = [];
  let safeCount = 0;
  let targetCount = 0;
  let dreamCount = 0;

  for (const doc of docs) {
    const evaluation = evaluateCollegePrediction(doc, evalOpts);
    if (!evaluation.included) continue;

    if (evaluation.safetyCategory === 'Safe') safeCount++;
    else if (evaluation.safetyCategory === 'Target') targetCount++;
    else dreamCount++;

    matched.push({
      id: String(doc._id),
      collegeName: doc.collegeName,
      state: doc.state || '',
      district: doc.district || '',
      city: doc.city || '',
      examName: doc.examName || evalOpts.examName,
      course: inferCollegeCourse(doc.collegeName, doc.examName || evalOpts.examName, doc.course),
      officialWebsiteUrl: doc.officialWebsiteUrl || '',
      yearlyCutoffs: Array.isArray(doc.yearlyCutoffs)
        ? [...doc.yearlyCutoffs].sort((a, b) => Number(b.year || 0) - Number(a.year || 0))
        : [],
      matchedYearlyCutoffs: evaluation.matchedYearlyCutoffs,
      averageCutoff: doc.averageCutoff || evaluation.categoryAverageCutoff,
      categoryAverageCutoff: evaluation.categoryAverageCutoff,
      latestCutoff: evaluation.latestCutoff,
      trend: evaluation.trend,
      safetyCategory: evaluation.safetyCategory,
      margin: evaluation.margin,
    });
  }

  return { matched, safeCount, targetCount, dreamCount };
}

/**
 * Fallback adapter when CollegeCutoff collection has zero matches and records exist in legacy `College`.
 */
async function fallbackLegacyCollegeMatches(input) {
  if (typeof College?.find !== 'function') return [];
  const mappedExam = /12/i.test(input.examName) ? '12th' : 'NEET';
  const query = { exam: mappedExam };
  if (input.district && !/^all/i.test(input.district)) {
    query.$or = [
      { name: { $regex: escapeRegex(input.district), $options: 'i' } },
      { state: { $regex: escapeRegex(input.district), $options: 'i' } },
    ];
  } else if (input.city && !/^all/i.test(input.city)) {
    query.name = { $regex: escapeRegex(input.city), $options: 'i' };
  }

  let docs = await College.find(query).select('name state course exam cutoffs').limit(150).lean();
  if (!docs.length && query.$or) {
    docs = await College.find({ exam: mappedExam })
      .select('name state course exam cutoffs')
      .limit(150)
      .lean();
  }

  const effectiveRank =
    input.mode === 'marks' && mappedExam === 'NEET'
      ? estimateRankFromMarks(input.value)
      : input.value;

  const syntheticCutoffDocs = docs.map((d) => {
    const rankCutoff = Number(d.cutoffs?.[input.category] || d.cutoffs?.General || 0);
    return {
      _id: d._id,
      collegeName: `${d.name}${d.course ? ` (${d.course})` : ''}`,
      district: d.state || 'India',
      city: d.state || 'India',
      examName: d.exam || mappedExam,
      officialWebsiteUrl: '',
      yearlyCutoffs: [
        {
          year: 2025,
          categoryCutoffs: [
            {
              category: input.category,
              quota: 'All India',
              openingRank: rankCutoff > 0 ? Math.max(1, Math.round(rankCutoff * 0.4)) : 0,
              closingRank: mappedExam === 'NEET' ? rankCutoff : 0,
              closingMarks: mappedExam === '12th' ? rankCutoff : 0,
            },
          ],
        },
      ],
      averageCutoff: {
        rank: mappedExam === 'NEET' ? rankCutoff : 0,
        marks: mappedExam === '12th' ? rankCutoff : 0,
      },
      trend: 'STABLE',
    };
  });

  const scored = scoreCutoffsList(syntheticCutoffDocs, {
    mode: mappedExam === '12th' ? 'marks' : 'rank',
    value: effectiveRank,
    originalMode: input.mode,
    originalValue: input.value,
    category: input.category,
    quota: 'All Quotas',
    allowQuotaFallback: true,
    allowCategoryFallback: false,
  });

  return scored;
}

async function handleV2Prediction(req, res) {
  const input = parseV2PredictRequest(req.body);
  const baseCacheKey = `v2_base::${JSON.stringify({
    examName: input.examName,
    course: input.course,
    mode: input.mode,
    value: input.value,
    category: input.category,
    quota: input.quota,
    state: input.state,
    district: input.district,
    city: input.city,
  })}`;

  let baseResult = predictionCache.get(baseCacheKey);

  if (!baseResult) {
    const strictQuery = buildCollegeCutoffQuery(input, { includeState: true, includeLocation: true });
    let docs = filterDocsByCourse(
      await CollegeCutoff.find(strictQuery)
        .select(PREDICT_SELECT_FIELDS)
        .limit(PREDICT_QUERY_LIMIT)
        .lean(),
      input.course
    );
    let isFallback = false;
    let fallbackReason = null;

    // For rank-based exams (like NEET) searched in Marks-wise mode:
    // First calculate student's estimated Rank using DB 5-year marks-to-rank averages, then predict Rank-wise!
    const isPercentageExam = /12th|board|percent/i.test(input.examName);
    let effectiveMode = input.mode;
    let effectiveValue = input.value;
    let calculatedRank = null;
    let rankCalculationSource = null;

    if (input.mode === 'marks' && !isPercentageExam) {
      let calibrationDocs = docs;
      if (calibrationDocs.length < 15) {
        try {
          const examQuery = buildCollegeCutoffQuery(input, { includeState: false, includeLocation: false });
          const examDocs = await CollegeCutoff.find(examQuery)
            .select('yearlyCutoffs')
            .limit(1_000)
            .lean();
          if (Array.isArray(examDocs) && examDocs.length > calibrationDocs.length) {
            calibrationDocs = examDocs;
          }
        } catch {}
      }
      const calibrated = estimateRankFromMarksUsingDb(input.value, calibrationDocs, input.category);
      calculatedRank = calibrated.estimatedRank;
      rankCalculationSource = calibrated.source;
      effectiveMode = 'rank';
      effectiveValue = calculatedRank;
    }

    // 1st pass: strict match on state, city/district, course, category & quota
    let result = scoreCutoffsList(docs, {
      mode: effectiveMode,
      value: effectiveValue,
      originalMode: input.mode,
      originalValue: input.value,
      category: input.category,
      quota: input.quota,
      examName: input.examName,
    });

    // 2nd pass: if 0 matches and location had 0 docs, relax city->state->all or quota ONLY for qualifying cutoffs
    if (result.matched.length === 0) {
      if (!docs.length && !isWildcardLocation(input.state) && (!isWildcardLocation(input.district) || !isWildcardLocation(input.city))) {
        docs = filterDocsByCourse(
          await CollegeCutoff.find(
            buildCollegeCutoffQuery(input, { includeState: true, includeLocation: false })
          )
            .select(PREDICT_SELECT_FIELDS)
            .limit(PREDICT_QUERY_LIMIT)
            .lean(),
          input.course
        );
        if (docs.length) {
          isFallback = true;
          fallbackReason = 'city_expanded_to_state';
        }
      }

      if (!docs.length && (!isWildcardLocation(input.state) || !isWildcardLocation(input.district) || !isWildcardLocation(input.city))) {
        docs = filterDocsByCourse(
          await CollegeCutoff.find(
            buildCollegeCutoffQuery(input, { includeState: false, includeLocation: false })
          )
            .select(PREDICT_SELECT_FIELDS)
            .limit(PREDICT_QUERY_LIMIT)
            .lean(),
          input.course
        );
        if (docs.length) {
          isFallback = true;
          fallbackReason = 'location_expanded';
        }
      }

      if (docs.length) {
        result = scoreCutoffsList(docs, {
          mode: effectiveMode,
          value: effectiveValue,
          originalMode: input.mode,
          originalValue: input.value,
          category: input.category,
          quota: input.quota,
          examName: input.examName,
          allowQuotaFallback: true,
          allowCategoryFallback: false,
        });
        if (result.matched.length) {
          isFallback = true;
          fallbackReason = fallbackReason || 'quota_expanded';
        }
      }
    }

    // 3rd pass: only if CollegeCutoff collection has zero docs for this exam/filter, bridge legacy `College` docs seamlessly
    if (result.matched.length === 0 && docs.length === 0) {
      const legacyResult = await fallbackLegacyCollegeMatches({
        ...input,
        mode: effectiveMode,
        value: effectiveValue,
      });
      if (legacyResult?.matched?.length) {
        result = legacyResult;
        isFallback = true;
        fallbackReason = 'legacy_colleges';
      }
    }

    // High-to-Low sorting:
    // 1. Target & Safe sorted highest prestige -> lowest (best cutoff rank / highest marks first)
    //    so Target highlights the best colleges student should aim for, and Safe lists easy confirmed seats High to Low.
    const tierOrder = { Safe: 0, Target: 1, Dream: 2 };
    result.matched.sort((a, b) => {
      const tDiff = (tierOrder[a.safetyCategory] ?? 3) - (tierOrder[b.safetyCategory] ?? 3);
      if (tDiff !== 0) return tDiff;
      if (effectiveMode === 'marks') {
        return (
          Number(b.categoryAverageCutoff?.marks || 0) -
          Number(a.categoryAverageCutoff?.marks || 0)
        );
      }
      return (
        (Number(a.categoryAverageCutoff?.rank) || Number.MAX_SAFE_INTEGER) -
        (Number(b.categoryAverageCutoff?.rank) || Number.MAX_SAFE_INTEGER)
      );
    });

    baseResult = {
      isFallback,
      fallbackReason,
      effectiveMode,
      calculatedRank,
      rankCalculationSource,
      effectiveValue,
      safeCount: result.safeCount,
      targetCount: result.targetCount,
      dreamCount: result.dreamCount,
      matched: result.matched,
    };
    predictionCache.set(baseCacheKey, baseResult);
  }

  // Dream College selection rule:
  // If student selected Dream Colleges, evaluate them against their rank/marks (same exam only):
  // ONLY selected colleges achievable at their rank (Safe or Target cutoff) are placed in Dream!
  let workingMatched = baseResult.matched;
  let myDreamCount = 0;
  let safeCount = baseResult.safeCount;
  let targetCount = baseResult.targetCount;
  let dreamCount = baseResult.dreamCount;

  if (input.dreamCollegeIds.length > 0) {
    const dreamSet = new Set(input.dreamCollegeIds);
    const examRegex = buildFlexibleExamRegex(input.examName);

    // Exclude unpicked stretch-Dream colleges so Dream tab strictly reflects student's rank-qualified Dream picks
    const withoutAutoDream = workingMatched.filter((c) => c.safetyCategory !== 'Dream' || dreamSet.has(c.id));
    safeCount = 0;
    targetCount = 0;
    dreamCount = 0;

    const rebuilt = [];
    const seenIds = new Set();

    for (const c of withoutAutoDream) {
      seenIds.add(c.id);
      if (dreamSet.has(c.id) && (!examRegex || examRegex.test(c.examName || ''))) {
        const eligible = c.safetyCategory === 'Safe' || c.safetyCategory === 'Target';
        if (eligible) {
          myDreamCount++;
          dreamCount++;
          rebuilt.push({
            ...c,
            eligibleTier: c.safetyCategory,
            safetyCategory: 'Dream',
            isUserDream: true,
            dreamEligible: true,
          });
        }
        // Selected Dream colleges that student's rank CANNOT get are NOT kept in Dream
        continue;
      }

      if (c.safetyCategory === 'Safe') safeCount++;
      else if (c.safetyCategory === 'Target') targetCount++;
      else if (c.safetyCategory === 'Dream') dreamCount++;
      rebuilt.push(c);
    }

    const missingDreamIds = input.dreamCollegeIds.filter((id) => !seenIds.has(id));
    if (missingDreamIds.length > 0 && typeof CollegeCutoff?.find === 'function') {
      try {
        const extraQuery = { _id: { $in: missingDreamIds } };
        if (examRegex) extraQuery.examName = examRegex;
        const extraDocs = await CollegeCutoff.find(extraQuery).lean();
        const extraEvaluated = scoreCutoffsList(extraDocs, {
          mode: baseResult.effectiveMode,
          value: baseResult.effectiveValue,
          originalMode: input.mode,
          originalValue: input.value,
          category: input.category,
          quota: input.quota,
          examName: input.examName,
          allowQuotaFallback: true,
          allowCategoryFallback: false,
        });
        for (const item of extraEvaluated.matched) {
          const eligible = item.safetyCategory === 'Safe' || item.safetyCategory === 'Target';
          if (eligible) {
            myDreamCount++;
            dreamCount++;
            rebuilt.push({
              ...item,
              eligibleTier: item.safetyCategory,
              safetyCategory: 'Dream',
              isUserDream: true,
              dreamEligible: true,
            });
          }
        }
      } catch {}
    }

    // Re-sort High to Low cleanly
    const tierOrder = { Safe: 0, Target: 1, Dream: 2 };
    rebuilt.sort((a, b) => {
      const tDiff = (tierOrder[a.safetyCategory] ?? 3) - (tierOrder[b.safetyCategory] ?? 3);
      if (tDiff !== 0) return tDiff;
      if (baseResult.effectiveMode === 'marks') {
        return (
          Number(b.categoryAverageCutoff?.marks || 0) -
          Number(a.categoryAverageCutoff?.marks || 0)
        );
      }
      return (
        (Number(a.categoryAverageCutoff?.rank) || Number.MAX_SAFE_INTEGER) -
        (Number(b.categoryAverageCutoff?.rank) || Number.MAX_SAFE_INTEGER)
      );
    });

    workingMatched = rebuilt;
  }

  let filtered = workingMatched;
  if (input.safetyFilter === 'MyDream') {
    filtered = filtered.filter((c) => c.safetyCategory === 'Dream');
  } else if (input.safetyFilter !== 'All') {
    filtered = filtered.filter((c) => c.safetyCategory === input.safetyFilter);
  }
  if (input.search) {
    filtered = filtered.filter((c) =>
      `${c.collegeName} ${c.course || ''} ${c.state} ${c.city} ${c.district} ${c.examName}`
        .toLowerCase()
        .includes(input.search)
    );
  }

  if (input.sortBy === 'closest') {
    filtered = [...filtered].sort(
      (a, b) => Math.abs(Number(a.margin || 0)) - Math.abs(Number(b.margin || 0))
    );
  } else if (input.sortBy === 'rank') {
    filtered = [...filtered].sort(
      (a, b) =>
        (Number(a.categoryAverageCutoff?.rank) || Number.MAX_SAFE_INTEGER) -
        (Number(b.categoryAverageCutoff?.rank) || Number.MAX_SAFE_INTEGER)
    );
  } else if (input.sortBy === 'marks') {
    filtered = [...filtered].sort(
      (a, b) =>
        Number(b.categoryAverageCutoff?.marks || 0) -
        Number(a.categoryAverageCutoff?.marks || 0)
    );
  }

  const totalFiltered = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / input.limit));
  const offset = (input.page - 1) * input.limit;
  const pagedRaw = filtered.slice(offset, offset + input.limit);

  const colleges = input.compact
    ? pagedRaw.map(({ yearlyCutoffs: _yc, ...rest }) => ({
        ...rest,
        hasFullCutoffs: Array.isArray(_yc) && _yc.length > 0,
      }))
    : pagedRaw;

  return res.status(200).json({
    success: true,
    schemaVersion: 'v2_5yr',
    isFallback: baseResult.isFallback,
    fallbackReason: baseResult.fallbackReason,
    mode: input.mode,
    effectiveMode: baseResult.effectiveMode,
    calculatedRank: baseResult.calculatedRank,
    rankCalculationSource: baseResult.rankCalculationSource,
    examName: input.examName,
    course: input.course,
    value: input.value,
    state: input.state || '',
    category: input.category,
    quota: input.quota,
    totalFound: workingMatched.length,
    summary: {
      totalFound: workingMatched.length,
      filteredFound: totalFiltered,
      returnedCount: colleges.length,
      safeCount,
      targetCount,
      dreamCount,
      myDreamCount,
    },
    pagination: {
      page: input.page,
      limit: input.limit,
      totalItems: totalFiltered,
      totalPages,
      hasMore: offset + colleges.length < totalFiltered,
    },
    colleges,
  });
}

// ============================================================================
// LEGACY PREDICTION HELPERS (Preserved for existing tests & legacy data)
// ============================================================================
function classifyInstitute(name = '', exam = 'NEET') {
  const n = String(name || '');
  if (/\bAIIMS\b/i.test(n) || /ALL INDIA INSTITUTE OF MEDICAL SCIENCES/i.test(n)) {
    return 'AIIMS';
  }
  if (/\b(GOVT|GOVERNMENT|GMC|STATE MEDICAL|ESIC|AFMC|JIPMER|BHU|AMU|IMS|PGIMER|MAULANA AZAD|KING GEORGE|SETH GS|GRANT MEDICAL)\b/i.test(n)) {
    return 'Govt / Premier';
  }
  if (/\b(DEEMED|PRIVATE|TRUST|SOCIETY|VIDYAPEETH|INSTITUTE OF MEDICAL SCIENCES|FOUNDATION)\b/i.test(n)) {
    return 'Deemed / Private';
  }
  return exam === '12th' ? 'UG Institute' : 'Medical Institute';
}

function normalizeCutoffs(raw = {}) {
  const out = {};
  for (const cat of CATEGORY_KEYS) {
    out[cat] = Number(raw?.[cat] || 0);
  }
  return out;
}

function computeAdmissionMetrics(exam, rank, cutoff) {
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    return {
      chanceTier: 'borderline',
      chancePercent: 50,
      probability: 'Borderline',
      rankMargin: 0,
    };
  }

  if (exam === '12th') {
    const margin = Number((rank - cutoff).toFixed(2));
    if (margin >= 5) {
      const pct = Math.min(98, Math.round(88 + Math.min(10, margin - 5)));
      return {
        chanceTier: 'high',
        chancePercent: pct,
        probability: 'High Chance',
        rankMargin: margin,
      };
    }
    if (margin >= 2) {
      const pct = Math.round(74 + ((margin - 2) / 3) * 12);
      return {
        chanceTier: 'good',
        chancePercent: pct,
        probability: 'Good Chance',
        rankMargin: margin,
      };
    }
    const pct = Math.max(52, Math.round(54 + Math.max(0, margin) * 9));
    return {
      chanceTier: 'borderline',
      chancePercent: pct,
      probability: 'Borderline',
      rankMargin: margin,
    };
  }

  const rankMargin = Math.round(cutoff - rank);
  const ratio = rank / cutoff;
  if (ratio <= 0.72) {
    const pct = Math.min(98, Math.round(90 + ((0.72 - ratio) / 0.72) * 8));
    return {
      chanceTier: 'high',
      chancePercent: pct,
      probability: 'High Chance',
      rankMargin,
    };
  }
  if (ratio <= 0.9) {
    const pct = Math.round(74 + ((0.9 - ratio) / 0.18) * 14);
    return {
      chanceTier: 'good',
      chancePercent: pct,
      probability: 'Good Chance',
      rankMargin,
    };
  }
  const pct = Math.max(52, Math.round(52 + Math.max(0, (1.0 - ratio) / 0.1) * 20));
  return {
    chanceTier: 'borderline',
    chancePercent: pct,
    probability: 'Borderline',
    rankMargin,
  };
}

function parsePredictionRequest(body = {}) {
  const exam = sanitizeText(body.exam || 'NEET', 20);
  const category = sanitizeText(body.category || 'General', 20);
  const rank = Number(body.rank);
  const course = sanitizeText(body.course || 'All', 120);
  const dream = sanitizeText(body.dream || 'All Colleges', 200);
  const state = sanitizeText(body.state || ALL_INDIA, 120);
  const district = sanitizeText(body.district || ALL_DISTRICTS, 120);
  const rawLimit = Number(body.limit || 60);
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(10, Math.round(rawLimit))) : 60;

  if (!EXAMS.has(exam)) throw Object.assign(new Error('Unsupported exam.'), { status: 400 });
  if (!CATEGORIES.has(category)) throw Object.assign(new Error('Unsupported category.'), { status: 400 });
  if (!Number.isFinite(rank) || rank <= 0 || rank > 10_000_000) {
    throw Object.assign(new Error('A valid rank or percentage is required.'), { status: 400 });
  }
  if (exam === '12th' && rank > 100) throw Object.assign(new Error('Percentage cannot exceed 100.'), { status: 400 });

  return { exam, category, rank, course, dream, state, district, limit };
}

function buildQuery({ exam, category, rank, course, dream, state, district }, { includeDream = true, includeDistrict = true, includeState = true } = {}) {
  const cutoffField = 'cutoffs.' + category;
  const query = {
    exam,
    [cutoffField]: exam === '12th' ? { $lte: rank, $gt: 0 } : { $gte: rank, $gt: 0 },
  };

  if (includeState && state !== ALL_INDIA) query.state = exactRegex(state);
  if (course !== 'All') {
    if (course === 'AIIMS') query.name = { $regex: 'AIIMS', $options: 'i' };
    else query.course = exactRegex(course);
  }
  if (includeDream && dream !== 'All Colleges') query.name = dream;
  else if (includeDistrict && district !== ALL_DISTRICTS) query.name = { $regex: escapeRegex(district), $options: 'i' };

  return query;
}

async function findBestMatches(query, exam, category, limit = 60) {
  const sortDirection = exam === '12th' ? -1 : 1;
  return College.find(query)
    .select('name state course exam cutoffs')
    .sort({ ['cutoffs.' + category]: sortDirection, name: 1 })
    .limit(limit)
    .lean();
}

async function countMatches(query, fallbackLen) {
  if (typeof College.countDocuments === 'function') {
    try {
      return await College.countDocuments(query);
    } catch {
      return fallbackLen;
    }
  }
  return fallbackLen;
}

async function checkDreamCollege(input) {
  if (!input.dream || input.dream === 'All Colleges') return null;
  if (typeof College.findOne !== 'function') return null;

  try {
    const q = { exam: input.exam, name: input.dream };
    if (input.course !== 'All' && input.course !== 'AIIMS') {
      q.course = exactRegex(input.course);
    }
    const doc = await College.findOne(q)
      .select('name state course exam cutoffs')
      .lean();
    if (!doc) return null;

    const cutoffs = normalizeCutoffs(doc.cutoffs);
    const cutoff = cutoffs[input.category] || 0;
    const qualified =
      cutoff > 0 &&
      (input.exam === '12th' ? input.rank >= cutoff : input.rank <= cutoff);
    const gap =
      cutoff <= 0
        ? null
        : qualified
        ? 0
        : input.exam === '12th'
        ? Number((cutoff - input.rank).toFixed(2))
        : Math.round(input.rank - cutoff);

    return {
      found: true,
      id: String(doc._id),
      name: doc.name,
      state: doc.state || 'India',
      course: doc.course,
      exam: doc.exam || input.exam,
      category: input.category,
      currentCutoff: cutoff,
      cutoffs,
      qualified,
      gap,
    };
  } catch {
    return null;
  }
}

exports.getPredictions = async (req, res) => {
  try {
    if (isV2PredictRequest(req.body)) {
      return await handleV2Prediction(req, res);
    }

    const input = parsePredictionRequest(req.body);
    const cacheKey = JSON.stringify(input);
    const cached = predictionCache.get(cacheKey);
    if (cached) return res.status(200).json(cached);

    let isFallback = false;
    let fallbackReason = null;
    let activeQuery = buildQuery(input);
    let colleges = await findBestMatches(activeQuery, input.exam, input.category, input.limit);

    if (!colleges.length && input.dream !== 'All Colleges') {
      isFallback = true;
      fallbackReason = 'dream_unavailable';
      activeQuery = buildQuery(input, { includeDream: false });
      colleges = await findBestMatches(activeQuery, input.exam, input.category, input.limit);
    }
    if (!colleges.length && input.district !== ALL_DISTRICTS) {
      isFallback = true;
      fallbackReason = fallbackReason || 'district_expanded';
      activeQuery = buildQuery(input, { includeDream: false, includeDistrict: false });
      colleges = await findBestMatches(activeQuery, input.exam, input.category, input.limit);
    }
    if (!colleges.length && input.state !== ALL_INDIA) {
      isFallback = true;
      fallbackReason = fallbackReason || 'state_expanded';
      activeQuery = buildQuery(input, { includeDream: false, includeDistrict: false, includeState: false });
      colleges = await findBestMatches(activeQuery, input.exam, input.category, input.limit);
    }

    const [totalMatched, dreamCheck] = await Promise.all([
      countMatches(activeQuery, colleges.length),
      checkDreamCollege(input),
    ]);

    let highCount = 0;
    let goodCount = 0;
    let borderlineCount = 0;

    const collegesWithProbability = colleges.map((college) => {
      const cutoffs = normalizeCutoffs(college.cutoffs);
      const cutoff = cutoffs[input.category] || 0;
      const metrics = computeAdmissionMetrics(input.exam, input.rank, cutoff);
      const instituteType = classifyInstitute(college.name, college.exam || input.exam);

      if (metrics.chanceTier === 'high') highCount += 1;
      else if (metrics.chanceTier === 'good') goodCount += 1;
      else borderlineCount += 1;

      return {
        id: String(college._id),
        name: college.name,
        state: college.state || 'India',
        course: college.course,
        exam: college.exam || input.exam,
        instituteType,
        category: input.category,
        currentCutoff: cutoff,
        cutoffs,
        chanceTier: metrics.chanceTier,
        chancePercent: metrics.chancePercent,
        probability: metrics.probability,
        rankMargin: metrics.rankMargin,
        tags: [college.course, input.category, instituteType],
      };
    });

    const cutoffsList = collegesWithProbability
      .map((c) => c.currentCutoff)
      .filter((v) => v > 0);

    const response = {
      success: true,
      isFallback: isFallback && collegesWithProbability.length > 0,
      fallbackReason: isFallback && collegesWithProbability.length > 0 ? fallbackReason : null,
      totalFound: totalMatched,
      returnedCount: collegesWithProbability.length,
      summary: {
        totalMatched,
        returnedCount: collegesWithProbability.length,
        highCount,
        goodCount,
        borderlineCount,
        bestCutoff: cutoffsList.length
          ? input.exam === '12th'
            ? Math.max(...cutoffsList)
            : Math.min(...cutoffsList)
          : null,
        widestCutoff: cutoffsList.length
          ? input.exam === '12th'
            ? Math.min(...cutoffsList)
            : Math.max(...cutoffsList)
          : null,
      },
      dreamCheck,
      colleges: collegesWithProbability,
    };
    predictionCache.set(cacheKey, response);
    return res.status(200).json(response);
  } catch (error) {
    const status = error.status || 500;
    if (status === 500) console.error('Prediction error:', error);
    return res.status(status).json({ success: false, message: status === 400 ? error.message : 'Server error.' });
  }
};

exports.getDropdownOptions = async (req, res) => {
  try {
    const input = parsePredictionRequest({ ...req.body, rank: req.body?.rank || 1 });
    const cacheKey = JSON.stringify({ exam: input.exam, course: input.course, state: input.state, district: input.district });
    const cached = dropdownCache.get(cacheKey);
    if (cached) return res.status(200).json(cached);

    const query = { exam: input.exam };
    if (input.state !== ALL_INDIA) query.state = exactRegex(input.state);
    if (input.course !== 'All') {
      if (input.course === 'AIIMS') query.name = { $regex: 'AIIMS', $options: 'i' };
      else query.course = exactRegex(input.course);
    }
    if (input.district !== ALL_DISTRICTS) query.name = { $regex: escapeRegex(input.district), $options: 'i' };

    const colleges = await College.find(query).select('name -_id').sort({ name: 1 }).limit(1_500).lean();
    const response = { success: true, names: [...new Set(colleges.map((college) => college.name))].sort() };
    dropdownCache.set(cacheKey, response);
    return res.status(200).json(response);
  } catch (error) {
    const status = error.status || 500;
    return res.status(status).json({ success: false, message: status === 400 ? error.message : 'Unable to load colleges.' });
  }
};

exports.getPredictorMeta = async (req, res) => {
  try {
    const cached = metaCache.get('meta');
    if (cached) {
      applyPublicEdgeCache(req, res, { maxAgeSec: 180, sMaxAgeSec: 600, swrSec: 3600 });
      return res.status(200).json(cached);
    }

    const byExam = { NEET: 0, '12th': 0 };
    const coursesByExam = { NEET: [], '12th': [] };
    const statesByExam = { NEET: [], '12th': [] };

    if (typeof College.aggregate === 'function' && (!College.db || College.db.readyState === 1)) {
      const grouped = await College.aggregate([
        {
          $group: {
            _id: '$exam',
            count: { $sum: 1 },
            courses: { $addToSet: '$course' },
            states: { $addToSet: '$state' },
          },
        },
      ]);

      for (const row of grouped) {
        const key = EXAMS.has(row._id) ? row._id : null;
        if (!key) continue;
        byExam[key] = Number(row.count || 0);
        coursesByExam[key] = (row.courses || []).filter(Boolean).sort();
        statesByExam[key] = (row.states || []).filter((s) => s && s !== 'India').sort();
      }
    }

    let cutoffStats = {
      totalCollegeCutoffs: 0,
      exams: ['NEET'],
      categories: ['General', 'OBC', 'EWS', 'SC', 'ST'],
      quotas: ['All India', 'Home State'],
      states: [],
      statesByExam: {},
      citiesByState: {},
      citiesByExamAndState: {},
      districts: [],
      cities: [],
    };

    try {
      if (typeof CollegeCutoff?.find === 'function') {
        const cutoffDocs = await CollegeCutoff.find({})
          .select('collegeName examName course state district city yearlyCutoffs')
          .limit(5_000)
          .lean();

        if (Array.isArray(cutoffDocs) && cutoffDocs.length > 0) {
          const examSet = new Set();
          const courseSet = new Set();
          const coursesByExamMap = new Map();
          const stateSet = new Set();
          const districtSet = new Set();
          const citySet = new Set();
          const statesByExamMap = new Map();
          const citiesByStateMap = new Map();
          const citiesByExamStateMap = new Map();
          const categorySet = new Set(['General', 'OBC', 'EWS', 'SC', 'ST']);
          const quotaSet = new Set(['All India', 'Home State']);

          for (const d of cutoffDocs) {
            const ex = d.examName || 'NEET';
            const cr = inferCollegeCourse(d.collegeName, ex, d.course);
            const st = d.state ? String(d.state).trim() : '';
            const cty = d.city ? String(d.city).trim() : '';
            const dst = d.district ? String(d.district).trim() : '';

            examSet.add(ex);
            if (cr) {
              courseSet.add(cr);
              if (!coursesByExamMap.has(ex)) coursesByExamMap.set(ex, new Set());
              coursesByExamMap.get(ex).add(cr);
            }
            if (dst) districtSet.add(dst);
            if (cty) citySet.add(cty);
            if (st) {
              stateSet.add(st);
              if (!statesByExamMap.has(ex)) statesByExamMap.set(ex, new Set());
              statesByExamMap.get(ex).add(st);

              if (!citiesByStateMap.has(st)) citiesByStateMap.set(st, new Set());
              if (cty) citiesByStateMap.get(st).add(cty);
              else if (dst) citiesByStateMap.get(st).add(dst);

              if (!citiesByExamStateMap.has(ex)) citiesByExamStateMap.set(ex, new Map());
              const exMap = citiesByExamStateMap.get(ex);
              if (!exMap.has(st)) exMap.set(st, new Set());
              if (cty) exMap.get(st).add(cty);
              else if (dst) exMap.get(st).add(dst);
            }

            for (const y of d.yearlyCutoffs || []) {
              for (const c of y.categoryCutoffs || []) {
                if (c.category) categorySet.add(c.category);
                if (c.quota) quotaSet.add(c.quota);
              }
            }
          }

          const coursesByExamObj = {};
          for (const [ex, set] of coursesByExamMap.entries()) {
            coursesByExamObj[ex] = [...set].sort();
          }
          const statesByExamObj = {};
          for (const [ex, set] of statesByExamMap.entries()) {
            statesByExamObj[ex] = [...set].sort();
          }
          const citiesByStateObj = {};
          for (const [st, set] of citiesByStateMap.entries()) {
            citiesByStateObj[st] = [...set].sort();
          }
          const citiesByExamAndStateObj = {};
          for (const [ex, stMap] of citiesByExamStateMap.entries()) {
            citiesByExamAndStateObj[ex] = {};
            for (const [st, cSet] of stMap.entries()) {
              citiesByExamAndStateObj[ex][st] = [...cSet].sort();
            }
          }

          cutoffStats = {
            totalCollegeCutoffs: cutoffDocs.length,
            exams: [...examSet].sort(),
            courses: [...courseSet].sort(),
            coursesByExam: coursesByExamObj,
            categories: [...categorySet],
            quotas: [...quotaSet].sort(),
            states: [...stateSet].sort(),
            statesByExam: statesByExamObj,
            citiesByState: citiesByStateObj,
            citiesByExamAndState: citiesByExamAndStateObj,
            districts: [...districtSet].sort(),
            cities: [...citySet].sort(),
          };
        }
      }
    } catch {}

    const totalColleges = cutoffStats.totalCollegeCutoffs > 0
      ? cutoffStats.totalCollegeCutoffs
      : byExam.NEET + byExam['12th'];

    const response = {
      success: true,
      totalColleges,
      byExam,
      coursesByExam,
      statesByExam,
      cutoffFacets: cutoffStats,
    };
    metaCache.set('meta', response);
    applyPublicEdgeCache(req, res, { maxAgeSec: 180, sMaxAgeSec: 600, swrSec: 3600 });
    return res.status(200).json(response);
  } catch (error) {
    console.error('Meta error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load predictor metadata.' });
  }
};

exports.getCollegeCutoffDetail = async (req, res) => {
  try {
    const id = sanitizeText(req.params?.id || '', 40);
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid college identifier.' });
    }

    const cached = collegeDetailCache.get(id);
    if (cached) {
      applyPublicEdgeCache(req, res, { maxAgeSec: 300, sMaxAgeSec: 900, swrSec: 3600 });
      return res.status(200).json(cached);
    }

    const doc = await CollegeCutoff.findById(id)
      .select('collegeName state district city examName officialWebsiteUrl yearlyCutoffs averageCutoff trend')
      .lean();

    if (!doc) {
      return res.status(404).json({ success: false, message: 'College cutoff record not found.' });
    }

    const payload = {
      success: true,
      college: {
        id: String(doc._id),
        collegeName: doc.collegeName,
        state: doc.state || '',
        district: doc.district || '',
        city: doc.city || '',
        examName: doc.examName || 'NEET',
        officialWebsiteUrl: doc.officialWebsiteUrl || '',
        yearlyCutoffs: Array.isArray(doc.yearlyCutoffs)
          ? [...doc.yearlyCutoffs].sort((a, b) => Number(b.year || 0) - Number(a.year || 0))
          : [],
        averageCutoff: doc.averageCutoff || { rank: 0, marks: 0 },
        trend: doc.trend || 'STABLE',
      },
    };

    collegeDetailCache.set(id, payload);
    applyPublicEdgeCache(req, res, { maxAgeSec: 300, sMaxAgeSec: 900, swrSec: 3600 });
    return res.status(200).json(payload);
  } catch (error) {
    console.error('College detail error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load college cutoff details.' });
  }
};

exports.getCollegeDirectory = async (req, res) => {
  try {
    const search = sanitizeText(req.query?.search || '', 80).toLowerCase();
    const courseFilter = sanitizeText(req.query?.course || 'All Courses', 60);
    const stateFilter = sanitizeText(req.query?.state || '', 120).toLowerCase();
    const examFilter = sanitizeText(req.query?.examName || '', 40);

    let fullDirectory = directoryCache.get('all');
    if (!fullDirectory) {
      const docs = await CollegeCutoff.find({})
        .select('collegeName examName course state district city averageCutoff officialWebsiteUrl')
        .sort({ 'averageCutoff.rank': 1, collegeName: 1 })
        .limit(2_500)
        .lean();

      fullDirectory = docs.map((d) => ({
        id: String(d._id),
        collegeName: d.collegeName,
        examName: d.examName || 'NEET',
        course: inferCollegeCourse(d.collegeName, d.examName || 'NEET', d.course),
        state: d.state || '',
        district: d.district || '',
        city: d.city || '',
        averageCutoff: d.averageCutoff || { rank: 0, marks: 0 },
        officialWebsiteUrl: d.officialWebsiteUrl || '',
      }));
      directoryCache.set('all', fullDirectory);
    }

    let items = fullDirectory;
    if (examFilter && !/^all/i.test(examFilter)) {
      const re = buildFlexibleExamRegex(examFilter);
      if (re) items = items.filter((c) => re.test(c.examName));
    }
    if (!isAllCourseFilter(courseFilter)) {
      const cTarget = courseFilter.toLowerCase();
      items = items.filter((c) => c.course.toLowerCase() === cTarget);
    }
    if (stateFilter && !isWildcardLocation(stateFilter)) {
      items = items.filter((c) => String(c.state || '').toLowerCase() === stateFilter);
    }
    if (search) {
      items = items.filter((c) =>
        `${c.collegeName} ${c.course} ${c.state} ${c.city} ${c.district}`
          .toLowerCase()
          .includes(search)
      );
    }

    applyPublicEdgeCache(req, res, { maxAgeSec: 300, sMaxAgeSec: 900, swrSec: 3600 });
    return res.status(200).json({
      success: true,
      total: items.length,
      colleges: items,
    });
  } catch (error) {
    console.error('Directory error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load college directory.' });
  }
};

exports.clearPredictorCaches = () => {
  predictionCache.clear();
  collegeDetailCache.clear();
  directoryCache.clear();
  dropdownCache.clear();
  metaCache.clear();
};
