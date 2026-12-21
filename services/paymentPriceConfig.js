'use strict';

const EXAM_FEE_CATEGORIES = ['General', 'OBC', 'EWS', 'SC', 'ST', 'Female / PwD'];

// Legacy fallback catalog (total paise) when no specific Exam schedule is set in Admin Dashboard.
const SERVICE_PRICE_CATALOG_PAISE = {
  neet: 23000,
  'neet ug': 23000,
  jee: 23000,
  'jee main': 23000,
  'jee main/adv': 23000,
  cuet: 20000,
  'cuet ug': 20000,
  'college admission': 15000,
  '12th admission': 15000,
  'govt college': 15000,
  'mp board': 15000,
  ssc: 15000,
  railway: 15000,
  banking: 15000,
  'scholarship form': 15000,
  'live form': 23000,
  'other form': 23000,
  default: Number(process.env.DEFAULT_FORM_FEE_PAISE || 23000),
};

const DEFAULT_EMPLOYEE_PAYOUT_PAISE = Number(process.env.EMPLOYEE_PAYOUT_PAISE || 5000); // Rs 50
const DEFAULT_FILLUP_CHARGE_PAISE = Number(process.env.DEFAULT_FILLUP_CHARGE_PAISE || 5000); // Rs 50

const CORE_PORTAL_EXAMS = [
  {
    key: 'neet',
    examId: 'core:neet',
    slug: 'neet-ug',
    title: 'NEET UG',
    conductingBody: 'NTA',
    category: 'Entrance',
    defaultFormFeePaise: 170000,
    categoryDefaults: {
      General: 170000,
      OBC: 160000,
      EWS: 160000,
      SC: 100000,
      ST: 100000,
      'Female / PwD': 100000,
    },
  },
  {
    key: 'jee',
    examId: 'core:jee',
    slug: 'jee-main',
    title: 'JEE Main',
    conductingBody: 'NTA',
    category: 'Entrance',
    defaultFormFeePaise: 100000,
    categoryDefaults: {
      General: 100000,
      OBC: 90000,
      EWS: 90000,
      SC: 50000,
      ST: 50000,
      'Female / PwD': 50000,
    },
  },
  {
    key: 'cuet',
    examId: 'core:cuet',
    slug: 'cuet-ug',
    title: 'CUET UG',
    conductingBody: 'NTA',
    category: 'Entrance',
    defaultFormFeePaise: 100000,
    categoryDefaults: {
      General: 100000,
      OBC: 90000,
      EWS: 90000,
      SC: 80000,
      ST: 80000,
      'Female / PwD': 80000,
    },
  },
  {
    key: 'govt-college',
    examId: 'core:govt-college',
    slug: 'govt-college-admission',
    title: 'Govt College Admission',
    conductingBody: 'Higher Education',
    category: 'University',
    defaultFormFeePaise: 15000,
    categoryDefaults: {
      General: 15000,
      OBC: 15000,
      EWS: 15000,
      SC: 10000,
      ST: 10000,
      'Female / PwD': 10000,
    },
  },
];

function getIstDateKey(date = new Date()) {
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(parsed);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function isExamExpiredBySchedule(examDoc = null, now = new Date()) {
  if (!examDoc) return true;
  if (examDoc.isPublished === false) return true;
  const rawStatus = String(examDoc.status || '').trim().toLowerCase();
  const rawDisplay = String(examDoc.displayStatus || '').trim().toLowerCase();
  const rawStage = String(examDoc.stageStatus || '').trim().toLowerCase();
  if (rawStatus === 'expired' || rawDisplay === 'closed' || rawStage === 'closed') {
    return true;
  }
  const rawLastDate = examDoc.lastDate || examDoc.lastDateToApply;
  if (rawLastDate) {
    const parsed = new Date(rawLastDate);
    if (!Number.isNaN(parsed.getTime())) {
      const lastKey = getIstDateKey(parsed);
      const todayKey = getIstDateKey(now);
      if (lastKey && todayKey && lastKey < todayKey) {
        return true;
      }
    }
  }
  return false;
}

function normalizeServiceKey(raw = '') {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCategoryLabel(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'gen' || s === 'general' || s === 'ur' || s === 'unreserved') return 'General';
  if (s.includes('obc')) return 'OBC';
  if (s.includes('ews')) return 'EWS';
  if (s === 'sc' || s.includes('scheduled caste')) return 'SC';
  if (s === 'st' || s.includes('scheduled tribe')) return 'ST';
  if (s.includes('female') || s.includes('pwd') || s.includes('divyang') || s.includes('ph')) {
    return 'Female / PwD';
  }
  return 'General';
}

function toCategoryMapObj(rawMap) {
  if (!rawMap) return {};
  const src = rawMap instanceof Map ? Object.fromEntries(rawMap.entries()) : rawMap;
  const out = {};
  for (const cat of EXAM_FEE_CATEGORIES) {
    const val = Number(src[cat]);
    if (Number.isFinite(val) && val >= 0) {
      out[cat] = Math.round(val);
    }
  }
  return out;
}

function parseFeePaiseFromBreakdownRows(feeBreakdown = [], feesText = '', category = 'General') {
  const targetCat = normalizeCategoryLabel(category).toLowerCase();
  const rows = Array.isArray(feeBreakdown) ? feeBreakdown : [];

  for (const row of rows) {
    const label = String(row?.label || '').toLowerCase();
    const amountMatch = String(row?.amount || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
    if (!amountMatch) continue;
    const paise = Math.round(Number(amountMatch[1]) * 100);
    if (label.includes(targetCat) || (targetCat === 'general' && (label.includes('gen') || label.includes('ur')))) {
      return paise;
    }
    if (targetCat === 'female / pwd' && (label.includes('female') || label.includes('pwd') || label.includes('ph'))) {
      return paise;
    }
  }

  if (rows.length > 0) {
    const firstMatch = String(rows[0]?.amount || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
    if (firstMatch) return Math.round(Number(firstMatch[1]) * 100);
  }

  if (typeof feesText === 'string' && feesText.trim()) {
    const numMatch = feesText.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
    if (numMatch) return Math.round(Number(numMatch[1]) * 100);
  }

  return null;
}

function getEffectiveFillupChargePaise(configDoc = null) {
  const val = Number(configDoc?.defaultFillupChargePaise);
  if (Number.isFinite(val) && val >= 0) return Math.round(val);
  return DEFAULT_FILLUP_CHARGE_PAISE;
}

function getEffectivePayoutPerFormPaise(configDoc = null) {
  const val = Number(configDoc?.payoutPerFormPaise);
  if (Number.isFinite(val) && val >= 0) return Math.round(val);
  return DEFAULT_EMPLOYEE_PAYOUT_PAISE;
}

function findExamPricingSchedule(configDoc = null, { examId = '', serviceType = '', exam = '', examDoc = null } = {}) {
  const schedules = Array.isArray(configDoc?.examPricingConfigs) ? configDoc.examPricingConfigs : [];
  if (!schedules.length) return null;

  const idCandidates = [examId, examDoc?._id].map((v) => String(v || '').trim()).filter(Boolean);
  for (const idVal of idCandidates) {
    const byId = schedules.find((s) => String(s.examId || '') === idVal);
    if (byId) return byId;
  }

  const textCandidates = [
    examDoc?.slug,
    examDoc?.title,
    examDoc?.examName,
    serviceType,
    exam,
  ]
    .map(normalizeServiceKey)
    .filter(Boolean);

  for (const text of textCandidates) {
    const matched = schedules.find(
      (s) =>
        normalizeServiceKey(s.slug) === text ||
        normalizeServiceKey(s.title) === text ||
        (text.length >= 3 && normalizeServiceKey(s.title).includes(text))
    );
    if (matched) return matched;
  }

  return null;
}

/**
 * Resolves authoritative Fee Breakdown in PAISE strictly on the server:
 *   totalPaise = formFeePaise + fillupChargePaise
 */
function resolveServerAmountPaise({
  serviceType = '',
  exam = '',
  examId = '',
  category = 'General',
  examDoc = null,
  configDoc = null,
} = {}) {
  const cleanCategory = normalizeCategoryLabel(category);
  const schedule = findExamPricingSchedule(configDoc, { examId, serviceType, exam, examDoc });
  const defaultFillup = getEffectiveFillupChargePaise(configDoc);

  if (schedule) {
    const catMap = toCategoryMapObj(schedule.categoryFeesPaise);
    const fillupChargePaise = Number.isFinite(Number(schedule.fillupChargePaise))
      ? Math.round(Number(schedule.fillupChargePaise))
      : defaultFillup;

    let formFeePaise = catMap[cleanCategory];
    if (!Number.isFinite(formFeePaise)) {
      formFeePaise = catMap.General;
    }
    if (!Number.isFinite(formFeePaise) && examDoc) {
      formFeePaise = parseFeePaiseFromBreakdownRows(examDoc.feeBreakdown, examDoc.fees, cleanCategory);
    }
    if (!Number.isFinite(formFeePaise)) {
      formFeePaise = Math.max(0, Number(configDoc?.defaultFormFeePaise || 0));
    }

    const totalPaise = Math.max(100, formFeePaise + fillupChargePaise);
    return {
      amountPaise: totalPaise,
      formFeePaise,
      fillupChargePaise,
      category: cleanCategory,
      examId: String(schedule.examId || examId || examDoc?._id || ''),
      examTitle: schedule.title || examDoc?.title || exam || serviceType,
      resolvedKey: normalizeServiceKey(schedule.title || serviceType || exam) || 'exam_schedule',
    };
  }

  // If exam doc exists without an explicit PaymentConfig schedule, inspect exam's feeBreakdown
  if (examDoc) {
    const parsedExamFee = parseFeePaiseFromBreakdownRows(examDoc.feeBreakdown, examDoc.fees, cleanCategory);
    if (Number.isFinite(parsedExamFee) && parsedExamFee >= 0) {
      const fillupChargePaise = defaultFillup;
      const totalPaise = Math.max(100, parsedExamFee + fillupChargePaise);
      return {
        amountPaise: totalPaise,
        formFeePaise: parsedExamFee,
        fillupChargePaise,
        category: cleanCategory,
        examId: String(examDoc._id || examId || ''),
        examTitle: examDoc.title || examDoc.examName || exam || serviceType,
        resolvedKey: normalizeServiceKey(examDoc.title || serviceType || exam) || 'exam_doc',
      };
    }
  }

  if (!schedule && String(examId || '').startsWith('core:')) {
    const coreMatch = CORE_PORTAL_EXAMS.find((c) => c.examId === String(examId));
    if (coreMatch) {
      const formFeePaise = coreMatch.categoryDefaults?.[cleanCategory] ?? coreMatch.defaultFormFeePaise;
      return {
        amountPaise: Math.max(100, formFeePaise + defaultFillup),
        formFeePaise,
        fillupChargePaise: defaultFillup,
        category: cleanCategory,
        examId: coreMatch.examId,
        examTitle: coreMatch.title,
        resolvedKey: coreMatch.key,
      };
    }
  }

  // Fallback to serviceFeesPaise / SERVICE_PRICE_CATALOG_PAISE split cleanly into formFee + fillupCharge
  const candidates = [serviceType, exam].map(normalizeServiceKey).filter(Boolean);
  let totalFallback = null;
  let resolvedKey = 'default';

  if (configDoc?.serviceFeesPaise) {
    const mapObj =
      configDoc.serviceFeesPaise instanceof Map
        ? Object.fromEntries(configDoc.serviceFeesPaise.entries())
        : configDoc.serviceFeesPaise;
    for (const candidate of candidates) {
      if (Number.isFinite(Number(mapObj?.[candidate])) && Number(mapObj[candidate]) >= 100) {
        totalFallback = Math.round(Number(mapObj[candidate]));
        resolvedKey = candidate;
        break;
      }
    }
  }

  if (totalFallback === null) {
    for (const candidate of candidates) {
      if (SERVICE_PRICE_CATALOG_PAISE[candidate]) {
        totalFallback = SERVICE_PRICE_CATALOG_PAISE[candidate];
        resolvedKey = candidate;
        break;
      }
    }
  }

  if (totalFallback === null) {
    for (const candidate of candidates) {
      for (const [key, price] of Object.entries(SERVICE_PRICE_CATALOG_PAISE)) {
        if (key !== 'default' && candidate.includes(key)) {
          totalFallback = price;
          resolvedKey = key;
          break;
        }
      }
      if (totalFallback !== null) break;
    }
  }

  if (totalFallback === null) {
    totalFallback = SERVICE_PRICE_CATALOG_PAISE.default;
  }

  const fillupChargePaise = Math.min(defaultFillup, totalFallback);
  const formFeePaise = Math.max(0, totalFallback - fillupChargePaise);

  return {
    amountPaise: Math.max(100, totalFallback),
    formFeePaise,
    fillupChargePaise,
    category: cleanCategory,
    examId: String(examId || ''),
    examTitle: exam || serviceType || 'Exam Form',
    resolvedKey,
  };
}

function matchCorePortalKey({ examId = '', slug = '', title = '', key = '' } = {}) {
  const idLower = String(examId || '').trim().toLowerCase();
  const slugLower = String(slug || '').trim().toLowerCase();
  const titleNorm = normalizeServiceKey(title || '');
  const keyLower = String(key || '').trim().toLowerCase();

  for (const core of CORE_PORTAL_EXAMS) {
    if (idLower === core.examId || slugLower === core.slug || keyLower === core.key) {
      return core.key;
    }
    if (core.key === 'neet' && (/\bneet\b/.test(titleNorm) || titleNorm.includes('neet ug'))) {
      return 'neet';
    }
    if (core.key === 'jee' && (/\bjee\b/.test(titleNorm) || titleNorm.includes('jee main'))) {
      return 'jee';
    }
    if (core.key === 'cuet' && (/\bcuet\b/.test(titleNorm) || titleNorm.includes('cuet ug'))) {
      return 'cuet';
    }
    if (
      core.key === 'govt-college' &&
      (titleNorm.includes('govt college') || titleNorm.includes('government college'))
    ) {
      return 'govt-college';
    }
  }
  return null;
}

function isCoreExamAllowedByFlags({ examId = '', slug = '', title = '', key = '', liveExamFlags = null, respectLiveFlags = true } = {}) {
  if (!respectLiveFlags || !liveExamFlags) return true;
  const matchedCoreKey = matchCorePortalKey({ examId, slug, title, key });
  if (!matchedCoreKey) return true;
  return liveExamFlags[matchedCoreKey] === true;
}

/**
 * Joins live website Exam records with Admin-saved PaymentConfig examPricingConfigs.
 */
function buildAllExamPricingCatalog({
  exams = [],
  configDoc = null,
  liveExamFlags = null,
  respectLiveFlags = true,
  includeExpired = false,
} = {}) {
  const defaultFillup = getEffectiveFillupChargePaise(configDoc);
  const items = [];
  const seenKeys = new Set();
  const seenNormalizedTitles = new Set();

  for (const examDoc of exams) {
    if (!includeExpired && isExamExpiredBySchedule(examDoc)) continue;
    const idStr = String(examDoc._id || examDoc.id || '');
    const title = String(examDoc.title || examDoc.examName || '').trim();
    if (!title) continue;
    if (
      !isCoreExamAllowedByFlags({
        examId: idStr,
        slug: examDoc.slug || '',
        title,
        liveExamFlags,
        respectLiveFlags,
      })
    ) {
      continue;
    }
    seenKeys.add(idStr);
    seenNormalizedTitles.add(normalizeServiceKey(title));

    const schedule = findExamPricingSchedule(configDoc, {
      examId: idStr,
      exam: title,
      examDoc,
    });
    const savedCatFees = toCategoryMapObj(schedule?.categoryFeesPaise);
    const fillupChargePaise = Number.isFinite(Number(schedule?.fillupChargePaise))
      ? Math.round(Number(schedule.fillupChargePaise))
      : defaultFillup;

    const categoryFeesPaise = {};
    for (const cat of EXAM_FEE_CATEGORIES) {
      if (Number.isFinite(savedCatFees[cat])) {
        categoryFeesPaise[cat] = savedCatFees[cat];
      } else {
        const parsed = parseFeePaiseFromBreakdownRows(examDoc.feeBreakdown, examDoc.fees, cat);
        categoryFeesPaise[cat] = Number.isFinite(parsed)
          ? parsed
          : Math.max(0, Number(configDoc?.defaultFormFeePaise ?? 0));
      }
    }

    items.push({
      examId: idStr,
      slug: examDoc.slug || '',
      title,
      conductingBody: examDoc.conductingBody || examDoc.board || examDoc.department || '',
      category: examDoc.category || 'Exam',
      displayStatus: examDoc.displayStatus || examDoc.stageStatus || 'Open',
      lastDate: examDoc.lastDate || null,
      examDate: examDoc.examDate || '',
      fillupChargePaise,
      categoryFeesPaise,
      hasCustomConfig: Boolean(schedule),
    });
  }

  for (const core of CORE_PORTAL_EXAMS) {
    const normCoreTitle = normalizeServiceKey(core.title);
    const alreadyInMongo =
      seenKeys.has(core.examId) ||
      Array.from(seenNormalizedTitles).some((t) => t === normCoreTitle || t.includes(core.key));
    if (alreadyInMongo) continue;

    const schedule = findExamPricingSchedule(configDoc, {
      examId: core.examId,
      exam: core.title,
      serviceType: core.key,
    });
    const isEnabledInSettings = liveExamFlags ? liveExamFlags[core.key] === true : core.key === 'neet';
    if (respectLiveFlags) {
      if (!isEnabledInSettings) continue;
    } else if (!isEnabledInSettings && !schedule) {
      continue;
    }

    seenKeys.add(core.examId);
    seenNormalizedTitles.add(normCoreTitle);

    const savedCatFees = toCategoryMapObj(schedule?.categoryFeesPaise);
    const fillupChargePaise = Number.isFinite(Number(schedule?.fillupChargePaise))
      ? Math.round(Number(schedule.fillupChargePaise))
      : defaultFillup;

    const categoryFeesPaise = {};
    for (const cat of EXAM_FEE_CATEGORIES) {
      categoryFeesPaise[cat] = Number.isFinite(savedCatFees[cat])
        ? savedCatFees[cat]
        : (core.categoryDefaults?.[cat] ?? core.defaultFormFeePaise);
    }

    items.push({
      examId: core.examId,
      slug: core.slug,
      title: core.title,
      conductingBody: core.conductingBody,
      category: core.category,
      displayStatus: 'Live Portal',
      lastDate: null,
      examDate: '',
      fillupChargePaise,
      categoryFeesPaise,
      hasCustomConfig: Boolean(schedule),
      isCorePortalExam: true,
    });
  }

  const customSchedules = Array.isArray(configDoc?.examPricingConfigs) ? configDoc.examPricingConfigs : [];
  for (const sched of customSchedules) {
    const sid = String(sched?.examId || '').trim();
    const stitle = String(sched?.title || '').trim();
    if (!sid || !stitle) continue;
    // Database-backed Exam schedules (non-'custom:' IDs) MUST NOT be resurrected
    // once the Exam document has expired or been deleted from MongoDB.
    if (!sid.startsWith('custom:')) continue;
    if (
      !isCoreExamAllowedByFlags({
        examId: sid,
        slug: sched.slug || '',
        title: stitle,
        liveExamFlags,
        respectLiveFlags,
      })
    ) {
      continue;
    }
    if (seenKeys.has(sid) || seenNormalizedTitles.has(normalizeServiceKey(stitle))) continue;
    seenKeys.add(sid);

    const savedCatFees = toCategoryMapObj(sched.categoryFeesPaise);
    const categoryFeesPaise = {};
    for (const cat of EXAM_FEE_CATEGORIES) {
      categoryFeesPaise[cat] = Number.isFinite(savedCatFees[cat]) ? savedCatFees[cat] : 0;
    }

    items.push({
      examId: sid,
      slug: sched.slug || '',
      title: stitle,
      conductingBody: 'Custom Exam',
      category: 'Custom',
      displayStatus: 'Open',
      lastDate: null,
      examDate: '',
      fillupChargePaise: Number.isFinite(Number(sched.fillupChargePaise))
        ? Math.round(Number(sched.fillupChargePaise))
        : defaultFillup,
      categoryFeesPaise,
      hasCustomConfig: true,
    });
  }

  return items;
}

function findOrphanExamScheduleIds({ configDoc = null, existingExamIds = [] } = {}) {
  const schedules = Array.isArray(configDoc?.examPricingConfigs) ? configDoc.examPricingConfigs : [];
  if (!schedules.length) return [];
  const validIds = new Set((existingExamIds || []).map((id) => String(id || '').trim()).filter(Boolean));
  const orphanIds = [];
  for (const sched of schedules) {
    const sid = String(sched?.examId || '').trim();
    if (!sid || sid.startsWith('core:') || sid.startsWith('custom:')) continue;
    if (!validIds.has(sid)) {
      orphanIds.push(sid);
    }
  }
  return orphanIds;
}

/**
 * Removes orphaned DB-backed schedules from PaymentConfig when their Exam document
 * has been deleted (manually or via MongoDB TTL).
 */
async function pruneOrphanExamConfigsSafe({ ExamModel, PaymentConfigModel, configDoc } = {}) {
  try {
    if (!configDoc || !Array.isArray(configDoc.examPricingConfigs) || !configDoc.examPricingConfigs.length) {
      return [];
    }
    if (!ExamModel || typeof ExamModel.find !== 'function') return [];
    const candidateIds = configDoc.examPricingConfigs
      .map((s) => String(s?.examId || '').trim())
      .filter((sid) => sid && !sid.startsWith('core:') && !sid.startsWith('custom:'));
    if (!candidateIds.length) return [];

    const existingDocs = await ExamModel.find({ _id: { $in: candidateIds } })
      .select('_id')
      .lean();
    const existingIds = (Array.isArray(existingDocs) ? existingDocs : [])
      .map((d) => String(d?._id || d?.id || '').trim())
      .filter(Boolean);
    const orphanIds = findOrphanExamScheduleIds({ configDoc, existingExamIds: existingIds });

    if (orphanIds.length > 0 && PaymentConfigModel && typeof PaymentConfigModel.updateOne === 'function') {
      await PaymentConfigModel.updateOne(
        { key: 'default' },
        { $pull: { examPricingConfigs: { examId: { $in: orphanIds } } } }
      ).catch(() => null);
    }
    return orphanIds;
  } catch {
    return [];
  }
}

module.exports = {
  EXAM_FEE_CATEGORIES,
  SERVICE_PRICE_CATALOG_PAISE,
  DEFAULT_EMPLOYEE_PAYOUT_PAISE,
  DEFAULT_FILLUP_CHARGE_PAISE,
  getIstDateKey,
  isExamExpiredBySchedule,
  findOrphanExamScheduleIds,
  pruneOrphanExamConfigsSafe,
  normalizeServiceKey,
  normalizeCategoryLabel,
  getEffectiveFillupChargePaise,
  getEffectivePayoutPerFormPaise,
  resolveServerAmountPaise,
  buildAllExamPricingCatalog,
  matchCorePortalKey,
  isCoreExamAllowedByFlags,
};
