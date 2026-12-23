'use strict';

const express = require('express');
const Exam = require('../models/Exam');
const { DISPLAY_STATUSES } = require('../models/Exam');
const PaymentConfig = require('../models/PaymentConfig');
const SavedExam = require('../models/SavedExam');
const { optionalUserAuth, requireUserAuth } = require('../middleware/firebaseAuth');
const { verifyAdminAccess } = require('../middleware/adminAuth');
const { BoundedTtlCache, publicHeavyLimiter } = require('../middleware/securityMiddleware');
const { handleExamNotification } = require('../services/autoNotificationService');
const { getIstDateKey } = require('../services/paymentPriceConfig');
const { applyPublicEdgeCache } = require('../utils/cacheHeaders');

const router = express.Router();

const MAX_TEXT = 1000;
const MAX_LONG_TEXT = 8000;
const MAX_URL = 1200;
const MAX_SLUG = 220;
const EXAM_CACHE_TTL_MS = 2 * 60 * 1000;
const IS_PROD = process.env.NODE_ENV === 'production';

const publicExamCache = new BoundedTtlCache({ ttlMs: EXAM_CACHE_TTL_MS, maxEntries: 300 });

function getCachedExamPayload(key) {
  return publicExamCache.get(key);
}

function setCachedExamPayload(key, val) {
  return publicExamCache.set(key, val);
}

function invalidateExamsCache() {
  publicExamCache.clear();
}

const isMongoId = (value) => /^[0-9a-fA-F]{24}$/.test(String(value || ''));

const sanitizeText = (value, maxLength = MAX_TEXT) =>
  String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const slugify = (value = '') =>
  sanitizeText(value, MAX_SLUG)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '');

const cleanDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const cleanDateString = (value) => {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().split('T')[0];
  }
  return sanitizeText(value, 120);
};

function validateHttpsUrl(rawUrl, fieldLabel = 'URL', required = false) {
  const clean = sanitizeText(rawUrl, MAX_URL);
  if (!clean) {
    return required ? { ok: false, message: `${fieldLabel} is required.` } : { ok: true, url: '' };
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:') {
      return { ok: false, message: `${fieldLabel} must start with https:// (http/javascript links rejected).` };
    }
    if (!parsed.hostname || !parsed.hostname.includes('.')) {
      return { ok: false, message: `${fieldLabel} must include a valid domain.` };
    }
    return {
      ok: true,
      url: clean,
      host: parsed.hostname.toLowerCase().replace(/^www\./, ''),
    };
  } catch {
    return { ok: false, message: `${fieldLabel} is malformed. Must be a valid https:// URL.` };
  }
}

const extractHostDomain = (...urls) => {
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const parsed = new URL(String(raw).trim());
      if (parsed.protocol === 'https:' && parsed.hostname) {
        return parsed.hostname.toLowerCase().replace(/^www\./, '');
      }
    } catch (_) {
      // ignore malformed URL
    }
  }
  return '';
};

const normalizeStringArray = (value, maxItems = 40, maxLen = 400) => {
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeText(item, maxLen))
      .filter(Boolean)
      .slice(0, maxItems);
  }
  if (typeof value === 'string') {
    return value
      .replace(/\r/g, '')
      .split(/\n|\||;|•|\u2022/)
      .map((item) => sanitizeText(item.replace(/^\d+[.)]\s*/, ''), maxLen))
      .filter(Boolean)
      .slice(0, maxItems);
  }
  return [];
};

const normalizeImportantDates = (rows) => {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({
      label: sanitizeText(r?.label, 120),
      date: sanitizeText(r?.date, 120),
    }))
    .filter((r) => r.label && r.date)
    .slice(0, 30);
};

const normalizeFeeBreakdown = (rows, legacyFeeText = '') => {
  if (Array.isArray(rows) && rows.length > 0) {
    const cleaned = rows
      .map((r) => ({
        label: sanitizeText(r?.label, 120),
        amount: sanitizeText(r?.amount ?? r?.value, 120),
      }))
      .filter((r) => r.label || r.amount)
      .slice(0, 20);
    if (cleaned.length > 0) return cleaned;
  }

  if (typeof legacyFeeText === 'string' && legacyFeeText.trim()) {
    return legacyFeeText
      .split(/\n|\||;/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((row) => {
        const idx = row.indexOf(':');
        if (idx > 0) {
          return {
            label: sanitizeText(row.slice(0, idx), 120),
            amount: sanitizeText(row.slice(idx + 1), 120),
          };
        }
        return { label: 'Application Fee', amount: sanitizeText(row, 120) };
      });
  }

  return [];
};

const normalizeCategory = (category) => {
  if (Array.isArray(category)) {
    return category.map((item) => sanitizeText(item, 80)).filter(Boolean).join(', ');
  }
  return sanitizeText(category, 200) || 'Sarkari';
};

function computeExamDisplayStatus(exam = {}) {
  if (exam.status === 'Expired') return 'Closed';
  if (exam.displayStatus === 'Closed' || exam.stageStatus === 'Closed') return 'Closed';

  const now = new Date();
  const todayIst = getIstDateKey(now);

  const lastRaw = exam.lastDate;
  if (lastRaw) {
    const last = new Date(lastRaw);
    if (!Number.isNaN(last.getTime())) {
      const lastIst = getIstDateKey(last);
      if (lastIst && todayIst && lastIst < todayIst) {
        if (exam.displayStatus === 'Admit Card' || exam.stageStatus === 'Admit Card' || exam.admitCardDate) {
          return 'Admit Card';
        }
        return 'Closed';
      }
      const todayDay = new Date(`${todayIst}T00:00:00.000Z`);
      const lastDay = new Date(`${lastIst}T00:00:00.000Z`);
      const diffDays = Math.ceil((lastDay.getTime() - todayDay.getTime()) / (1000 * 60 * 60 * 24));
      if (diffDays <= 5) return 'Closing Soon';
    }
  }

  if (exam.displayStatus && DISPLAY_STATUSES.includes(exam.displayStatus)) {
    return exam.displayStatus;
  }
  if (exam.stageStatus && DISPLAY_STATUSES.includes(exam.stageStatus)) {
    return exam.stageStatus;
  }

  const startRaw = exam.startDate || exam.applicationStartDate;
  if (startRaw) {
    const start = new Date(startRaw);
    if (!Number.isNaN(start.getTime()) && start.getTime() > now.getTime()) {
      return 'Upcoming';
    }
  }

  return 'Open';
}

function serializeExam(doc = {}, isSaved = false) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const title = plain.title || plain.examName || 'Untitled Exam';
  const conductingBody = plain.conductingBody || plain.board || plain.department || '';
  const officialUrl =
    plain.officialUrl || plain.applyOnlineLink || plain.officialLink || plain.officialWebsite || '';
  const officialSourceDomain =
    plain.officialSourceDomain ||
    extractHostDomain(officialUrl, plain.officialWebsite, plain.officialLink, plain.applyOnlineLink, plain.notificationLink);
  const displayStatus = computeExamDisplayStatus(plain);

  const feeBreakdown = normalizeFeeBreakdown(plain.feeBreakdown, plain.applicationFee || plain.fees);
  const feeSummary =
    plain.fees ||
    plain.applicationFee ||
    feeBreakdown.map((f) => `${f.label}: ${f.amount}`).join(' | ');

  const selectionProcess = normalizeStringArray(plain.selectionProcess, 25, 400);
  const examPattern = normalizeStringArray(plain.examPattern, 25, 400);
  const syllabusHighlights = normalizeStringArray(plain.syllabusHighlights, 30, 400);
  const documentsRequired = normalizeStringArray(plain.documentsRequired, 30, 200);
  const keyInstructions = normalizeStringArray(
    Array.isArray(plain.keyInstructions) && plain.keyInstructions.length
      ? plain.keyInstructions
      : plain.importantInstructions,
    30,
    400
  );

  const description = plain.description || plain.shortDescription || plain.overview || plain.shortInfo || '';
  const qualification = plain.qualification || plain.eligibility || '';
  const vacancy = plain.vacancy || plain.totalVacancies || plain.seats || '';

  return {
    ...plain,
    title,
    examName: plain.examName || title,
    conductingBody,
    board: plain.board || conductingBody,
    department: plain.department || conductingBody,
    displayStatus,
    stageStatus: plain.stageStatus || displayStatus,
    description,
    shortDescription: plain.shortDescription || description,
    overview: plain.overview || description,
    shortInfo: plain.shortInfo || description,
    notificationDate: plain.notificationDate || cleanDateString(plain.postDate),
    applicationStartDate: plain.applicationStartDate || cleanDateString(plain.startDate),
    lastDateToApply: plain.lastDate || null,
    feeLastDate: plain.feeLastDate || cleanDateString(plain.payFeeLastDate),
    correctionWindow: plain.correctionWindow || '',
    importantDates: Array.isArray(plain.importantDates) ? plain.importantDates : [],
    qualification,
    eligibility: plain.eligibility || qualification,
    minMarksOrStream: plain.minMarksOrStream || '',
    ageLimit: plain.ageLimit || '',
    ageRelaxation: plain.ageRelaxation || '',
    fees: feeSummary,
    applicationFee: plain.applicationFee || feeSummary,
    feeBreakdown,
    paymentMode: plain.paymentMode || '',
    vacancy,
    totalVacancies: plain.totalVacancies || vacancy,
    seats: plain.seats || vacancy,
    selectionProcess,
    examPattern,
    syllabusHighlights,
    documentsRequired,
    keyInstructions,
    officialUrl,
    officialLink: plain.officialLink || officialUrl,
    officialSourceDomain,
    isFeatured: Boolean(plain.isFeatured),
    isPublished: plain.isPublished !== false,
    isSaved: Boolean(isSaved),
  };
}

const generateGoogleSchema = (payload) => {
  const domain = (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://edufills.com').replace(/\/$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'EducationEvent',
    name: payload.title,
    description: payload.metaDescription || String(payload.description || payload.shortInfo || '').slice(0, 200),
    organizer: {
      '@type': 'Organization',
      name: payload.conductingBody || payload.department || 'Official Exam Body',
      url: payload.officialWebsite || payload.officialUrl || domain,
    },
    eventStatus:
      payload.status === 'Expired' || payload.displayStatus === 'Closed'
        ? 'https://schema.org/EventCancelled'
        : 'https://schema.org/EventScheduled',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'INR',
      url: `${domain}/exam/${payload.slug}`,
    },
    startDate: payload.startDate || payload.postDate || new Date(),
    endDate: payload.lastDate || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  };
};

const buildPayload = (body = {}) => {
  const title = sanitizeText(body.title || body.examName, 220);
  const slug = slugify(body.slug || title);
  const conductingBody = sanitizeText(body.conductingBody || body.board || body.department, 160);

  const rawDescription = sanitizeText(
    body.description || body.shortDescription || body.overview || body.shortInfo,
    MAX_LONG_TEXT
  );

  // Links validation (strict https://)
  const rawPrimaryUrl = body.officialUrl || body.officialLink || body.applyOnlineLink || body.officialWebsite || '';
  const urlChecks = [
    ['Official URL', rawPrimaryUrl, false],
    ['Official Link', body.officialLink, false],
    ['Apply Online Link', body.applyOnlineLink, false],
    ['Notification Link', body.notificationLink, false],
    ['Syllabus Link', body.syllabusLink, false],
    ['Official Website', body.officialWebsite, false],
  ];

  for (const [label, val, reqFlag] of urlChecks) {
    if (val) {
      const check = validateHttpsUrl(val, label, reqFlag);
      if (!check.ok) return { error: check.message };
    }
  }

  const officialUrl = sanitizeText(rawPrimaryUrl, MAX_URL);
  const applyOnlineLink = sanitizeText(body.applyOnlineLink, MAX_URL) || officialUrl;
  const officialLink = sanitizeText(body.officialLink, MAX_URL) || officialUrl;
  const notificationLink = sanitizeText(body.notificationLink, MAX_URL);
  const syllabusLink = sanitizeText(body.syllabusLink, MAX_URL);
  const officialWebsite = sanitizeText(body.officialWebsite, MAX_URL);

  const officialSourceDomain =
    sanitizeText(body.officialSourceDomain, 200).toLowerCase().replace(/^www\./, '') ||
    extractHostDomain(officialUrl, officialWebsite, applyOnlineLink, officialLink, notificationLink);

  // Status mapping
  let displayStatus = DISPLAY_STATUSES.includes(body.displayStatus)
    ? body.displayStatus
    : DISPLAY_STATUSES.includes(body.stageStatus)
      ? body.stageStatus
      : body.status === 'Expired'
        ? 'Closed'
        : 'Open';
  const status = body.status === 'Expired' || displayStatus === 'Closed' ? 'Expired' : 'Active';

  // Fees normalization
  const feeBreakdown = normalizeFeeBreakdown(body.feeBreakdown, body.fees || body.applicationFee);
  const feesSummary =
    sanitizeText(body.fees, 500) ||
    sanitizeText(body.applicationFee, 1000) ||
    feeBreakdown.map((f) => `${f.label}: ${f.amount}`).join(' | ');

  // Dates
  const postDate = cleanDate(body.postDate || body.notificationDate);
  const startDate = cleanDate(body.startDate || body.applicationStartDate);
  const lastDate = cleanDate(body.lastDate || body.lastDateToApply);
  const payFeeLastDate = cleanDate(body.payFeeLastDate || body.feeLastDate);

  const qualification = sanitizeText(body.qualification || body.eligibility, MAX_LONG_TEXT);
  const vacancy = sanitizeText(body.vacancy || body.totalVacancies || body.seats, MAX_LONG_TEXT);
  const selectionProcess = normalizeStringArray(body.selectionProcess, 25, 400);
  const examPattern = normalizeStringArray(body.examPattern, 25, 400);
  const syllabusHighlights = normalizeStringArray(body.syllabusHighlights, 30, 400);
  const documentsRequired = normalizeStringArray(body.documentsRequired, 30, 200);
  const keyInstructions = normalizeStringArray(body.keyInstructions || body.importantInstructions, 30, 400);
  const importantDates = normalizeImportantDates(body.importantDates);

  const domain = (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://edufills.com').replace(/\/$/, '');
  const optimizedSeoTitle = sanitizeText(body.seoTitle || `${title} 2026 | Exam Dates & Apply Online`, 70);
  const optimizedMetaDesc = sanitizeText(
    body.metaDescription ||
      rawDescription ||
      `${title} details: important dates, eligibility, fee breakdown, exam pattern & official link.`,
    160
  );

  const payload = {
    title,
    examName: title,
    department: conductingBody,
    conductingBody,
    board: sanitizeText(body.board || conductingBody, 160),
    category: normalizeCategory(body.category),
    displayStatus,
    stageStatus: displayStatus,
    status,
    shortInfo: rawDescription,
    shortDescription: rawDescription,
    overview: rawDescription,
    description: rawDescription,
    notificationNumber: sanitizeText(body.notificationNumber, 120),
    postDate: postDate || new Date(),
    notificationDate: cleanDateString(body.notificationDate || postDate),
    startDate,
    applicationStartDate: cleanDateString(body.applicationStartDate || startDate),
    lastDate,
    payFeeLastDate,
    feeLastDate: cleanDateString(body.feeLastDate || payFeeLastDate),
    correctionWindow: sanitizeText(body.correctionWindow, 200),
    admitCardDate: sanitizeText(body.admitCardDate, 160),
    examDate: sanitizeText(body.examDate, 160),
    importantDates,
    qualification,
    eligibility: sanitizeText(body.eligibility || qualification, MAX_LONG_TEXT),
    minMarksOrStream: sanitizeText(body.minMarksOrStream, 500),
    ageLimit: sanitizeText(body.ageLimit, MAX_LONG_TEXT),
    ageRelaxation: sanitizeText(body.ageRelaxation, 1000),
    fees: feesSummary,
    applicationFee: feesSummary,
    feeBreakdown,
    paymentMode: sanitizeText(body.paymentMode, 500),
    vacancy,
    totalVacancies: vacancy,
    seats: sanitizeText(body.seats || vacancy, 240),
    selectionProcess,
    examPattern,
    syllabusHighlights,
    documentsRequired,
    keyInstructions,
    howToApply: sanitizeText(body.howToApply, MAX_LONG_TEXT),
    importantInstructions: keyInstructions.join(' | ') || sanitizeText(body.importantInstructions, MAX_LONG_TEXT),
    officialUrl,
    officialLink,
    applyOnlineLink,
    notificationLink,
    syllabusLink,
    officialWebsite,
    officialSourceDomain,
    seoTitle: optimizedSeoTitle,
    metaDescription: optimizedMetaDesc,
    keywords: sanitizeText(body.keywords || `${title}, ${conductingBody}, exam alert, apply online`, 800),
    slug,
    ogImage: sanitizeText(body.ogImage, MAX_URL) || `${domain}/seo-banner.jpg`,
    canonicalUrl: sanitizeText(body.canonicalUrl, MAX_URL) || `${domain}/exam/${slug}`,
    robots: body.robots === 'noindex, nofollow' ? 'noindex, nofollow' : 'index, follow',
    isFeatured: Boolean(body.isFeatured),
    isPublished: body.isPublished === undefined ? true : Boolean(body.isPublished),
  };

  payload.structuredData = generateGoogleSchema(payload);
  return { payload };
};

const validatePayload = (payload) => {
  if (!payload.title) return 'Exam title is required.';
  if (!payload.conductingBody) return 'Conducting Body / Board is required.';
  if (!payload.slug) return 'Valid slug is required.';
  if (payload.officialUrl) {
    const check = validateHttpsUrl(payload.officialUrl, 'Official URL', false);
    if (!check.ok) return check.message;
  }
  return '';
};

const getUniqueSlug = async (baseSlug, excludeId = null) => {
  const fallbackSlug = baseSlug || `exam-${Date.now()}`;
  let slug = fallbackSlug;
  let counter = 2;
  while (true) {
    const query = { slug };
    if (excludeId) query._id = { $ne: excludeId };
    const exists = await Exam.findOne(query).select('_id').lean();
    if (!exists) return slug;
    slug = `${fallbackSlug}-${counter}`;
    counter += 1;
  }
};

const findExamByIdOrSlug = async (idOrSlug, options = {}) => {
  const { includeExpired = false, includeUnpublished = false } = options;
  const value = sanitizeText(idOrSlug, MAX_SLUG);
  if (!value) return null;

  const baseFilter = {
    ...(includeExpired ? {} : { status: { $ne: 'Expired' } }),
    ...(includeUnpublished ? {} : { isPublished: { $ne: false } }),
  };

  if (isMongoId(value)) return Exam.findOne({ _id: value, ...baseFilter }).lean();

  const normalizedSlug = value.toLowerCase();
  const exam = await Exam.findOne({ slug: normalizedSlug, ...baseFilter }).lean();
  if (exam) return exam;

  const allExams = await Exam.find(baseFilter).select('title examName slug').lean();
  const matched = allExams.find((item) => slugify(item.title || item.examName) === normalizedSlug);
  if (!matched) return null;

  return Exam.findOne({ _id: matched._id, ...baseFilter }).lean();
};

function setNoCacheHeaders(res) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

// SEO Sitemap sync feed
router.get('/seo-sitemap-feed', publicHeavyLimiter, async (req, res) => {
  try {
    const domain = (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://edufills.com').replace(/\/$/, '');
    const activeExams = await Exam.find({ status: 'Active', isPublished: { $ne: false } })
      .select('slug updatedAt canonicalUrl robots')
      .sort({ updatedAt: -1 })
      .lean();

    applyPublicEdgeCache(req, res, { maxAgeSec: 300, sMaxAgeSec: 1800, swrSec: 3600 });
    return res.status(200).json({
      success: true,
      count: activeExams.length,
      urls: activeExams.map((e) => ({
        loc: `${domain}/exam/${e.slug}`,
        lastmod: e.updatedAt,
        changefreq: 'daily',
        priority: 0.9,
        robots: e.robots,
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: IS_PROD ? 'Failed to load sitemap feed.' : error.message });
  }
});

// ADMIN LIST
router.get('/admin', verifyAdminAccess, async (req, res) => {
  try {
    const exams = await Exam.find({}).sort({ isFeatured: -1, createdAt: -1, lastDate: -1 }).lean();
    const serialized = exams.map((e) => serializeExam(e, false));
    return res.status(200).json({
      success: true,
      items: serialized,
      exams: serialized,
      data: serialized,
      total: serialized.length,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch exams.' });
  }
});

// PUBLIC LIST (Paginated, fresh, optional user isSaved merge; anonymous responses CDN-cacheable)
router.get('/', optionalUserAuth, async (req, res) => {
  applyPublicEdgeCache(req, res, {
    maxAgeSec: 60,
    sMaxAgeSec: 300,
    swrSec: 1800,
    varyAuth: true,
  });
  try {
    const category = sanitizeText(req.query.category, 80);
    const search = sanitizeText(req.query.search, 100);
    const statusParam = sanitizeText(req.query.status, 40);
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));

    const cacheKey = JSON.stringify({ category, search, statusParam, page, limit });
    let cached = getCachedExamPayload(cacheKey);

    if (!cached) {
      const filter = {
        status: { $ne: 'Expired' },
        isPublished: { $ne: false },
      };

      if (category && category !== 'All') {
        filter.category = { $regex: escapeRegex(category), $options: 'i' };
      }

      if (statusParam && statusParam !== 'All') {
        if (['Active', 'Expired'].includes(statusParam)) {
          filter.status = statusParam;
        }
      }

      if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        filter.$and = [
          ...(filter.$and || []),
          {
            $or: [
              { title: regex },
              { examName: regex },
              { conductingBody: regex },
              { department: regex },
              { board: regex },
              { category: regex },
              { keywords: regex },
              { shortInfo: regex },
            ],
          },
        ];
      }

      let rawExams = await Exam.find(filter)
        .sort({ isFeatured: -1, lastDate: -1, createdAt: -1, _id: -1 })
        .lean();

      if (statusParam && statusParam !== 'All' && DISPLAY_STATUSES.includes(statusParam)) {
        rawExams = rawExams.filter((item) => computeExamDisplayStatus(item) === statusParam);
      } else if (!['Expired', 'Closed', 'Admit Card'].includes(statusParam)) {
        rawExams = rawExams.filter((item) => computeExamDisplayStatus(item) !== 'Closed');
      }

      const total = rawExams.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const sliced = rawExams.slice((page - 1) * limit, page * limit);

      cached = setCachedExamPayload(cacheKey, {
        rawExams: sliced,
        total,
        totalPages,
      });
    }

    let savedSet = new Set();
    if (req.user?.uid && cached.rawExams.length > 0) {
      const savedDocs = await SavedExam.find({
        userId: String(req.user.uid),
        examId: { $in: cached.rawExams.map((e) => e._id) },
      })
        .select('examId')
        .lean();
      savedSet = new Set(savedDocs.map((doc) => String(doc.examId)));
    }

    const enrichedExams = cached.rawExams.map((exam) =>
      serializeExam(exam, savedSet.has(String(exam._id)))
    );

    return res.status(200).json({
      success: true,
      items: enrichedExams,
      exams: enrichedExams,
      data: enrichedExams,
      page,
      limit,
      total: cached.total,
      totalPages: cached.totalPages,
      hasMore: page < cached.totalPages,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch exams.' });
  }
});

// ADMIN CREATE
router.post('/', verifyAdminAccess, async (req, res) => {
  try {
    const built = buildPayload(req.body);
    if (built.error) return res.status(400).json({ success: false, message: built.error });

    const { payload } = built;
    const validationError = validatePayload(payload);
    if (validationError) return res.status(400).json({ success: false, message: validationError });

    payload.slug = await getUniqueSlug(payload.slug || slugify(payload.title));
    const exam = await Exam.create(payload);

    invalidateExamsCache();
    req.app.locals.invalidateSitemap?.();

    const sendAutoNotification = req.body?.sendAutoNotification;
    const firestore = req.app.locals.firestore || null;
    setImmediate(() => {
      handleExamNotification({
        action: 'created',
        prevExam: null,
        nextExam: exam,
        sendAutoNotification,
        firestore,
      }).catch((err) => console.error('Exam auto-notification error:', err.message));
    });

    const serialized = serializeExam(exam, false);
    return res.status(201).json({
      success: true,
      message: 'Exam created successfully.',
      data: serialized,
      exam: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: IS_PROD ? 'Failed to create exam.' : error.message });
  }
});

// ADMIN DUPLICATE
router.post('/:idOrSlug/duplicate', verifyAdminAccess, async (req, res) => {
  try {
    const source = await findExamByIdOrSlug(req.params.idOrSlug, {
      includeExpired: true,
      includeUnpublished: true,
    });
    if (!source) return res.status(404).json({ success: false, message: 'Source exam not found.' });

    const { _id, createdAt, updatedAt, ...rest } = source;
    const cloneSlug = await getUniqueSlug(`${source.slug || slugify(source.title)}-copy`);
    const cloned = await Exam.create({
      ...rest,
      title: `${source.title} (Copy)`,
      examName: `${source.title} (Copy)`,
      slug: cloneSlug,
      isFeatured: false,
      isPublished: false,
    });

    invalidateExamsCache();
    const serialized = serializeExam(cloned, false);
    return res.status(201).json({
      success: true,
      message: 'Exam duplicated as Draft.',
      data: serialized,
      exam: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to duplicate exam.' });
  }
});

// PUBLIC DETAIL
router.get('/:idOrSlug', optionalUserAuth, async (req, res) => {
  applyPublicEdgeCache(req, res, {
    maxAgeSec: 60,
    sMaxAgeSec: 300,
    swrSec: 1800,
    varyAuth: true,
  });
  try {
    const key = sanitizeText(req.params.idOrSlug, MAX_SLUG);
    const cacheKey = `detail:${key.toLowerCase()}`;
    let exam = getCachedExamPayload(cacheKey);

    if (!exam) {
      exam = await findExamByIdOrSlug(key, { includeExpired: false, includeUnpublished: false });
      if (!exam) return res.status(404).json({ success: false, message: 'Exam not found.' });
      setCachedExamPayload(cacheKey, exam);
    }

    let isSaved = false;
    if (req.user?.uid) {
      const existing = await SavedExam.findOne({
        userId: String(req.user.uid),
        examId: exam._id,
      })
        .select('_id')
        .lean();
      isSaved = Boolean(existing);
    }

    const enrichedExam = serializeExam(exam, isSaved);
    return res.status(200).json({
      success: true,
      data: enrichedExam,
      exam: enrichedExam,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch exam.' });
  }
});

// ADMIN FULL UPDATE
router.put('/:idOrSlug', verifyAdminAccess, async (req, res) => {
  try {
    const current = await findExamByIdOrSlug(req.params.idOrSlug, {
      includeExpired: true,
      includeUnpublished: true,
    });
    if (!current) return res.status(404).json({ success: false, message: 'Exam not found.' });

    const built = buildPayload(req.body);
    if (built.error) return res.status(400).json({ success: false, message: built.error });

    const { payload } = built;
    const validationError = validatePayload(payload);
    if (validationError) return res.status(400).json({ success: false, message: validationError });

    payload.slug = await getUniqueSlug(payload.slug || slugify(payload.title), current._id);
    const exam = await Exam.findByIdAndUpdate(current._id, payload, {
      returnDocument: 'after',
      runValidators: true,
    });

    invalidateExamsCache();
    req.app.locals.invalidateSitemap?.();

    const sendAutoNotification = req.body?.sendAutoNotification;
    const firestore = req.app.locals.firestore || null;
    setImmediate(() => {
      handleExamNotification({
        action: 'updated',
        prevExam: current,
        nextExam: exam,
        sendAutoNotification,
        firestore,
      }).catch((err) => console.error('Exam update auto-notification error:', err.message));
    });

    const serialized = serializeExam(exam, false);
    return res.status(200).json({
      success: true,
      message: 'Exam updated successfully.',
      data: serialized,
      exam: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: IS_PROD ? 'Failed to update exam.' : error.message });
  }
});

// ADMIN PARTIAL UPDATE (PATCH)
async function handleExamPatch(req, res) {
  try {
    const current = await findExamByIdOrSlug(req.params.idOrSlug, {
      includeExpired: true,
      includeUnpublished: true,
    });
    if (!current) return res.status(404).json({ success: false, message: 'Exam not found.' });

    const mergedBody = { ...current, ...req.body };
    const built = buildPayload(mergedBody);
    if (built.error) return res.status(400).json({ success: false, message: built.error });

    const { payload } = built;
    const validationError = validatePayload(payload);
    if (validationError) return res.status(400).json({ success: false, message: validationError });

    payload.slug = await getUniqueSlug(payload.slug || slugify(payload.title), current._id);
    const exam = await Exam.findByIdAndUpdate(current._id, payload, {
      returnDocument: 'after',
      runValidators: true,
    });

    invalidateExamsCache();
    req.app.locals.invalidateSitemap?.();

    const sendAutoNotification = req.body?.sendAutoNotification;
    const firestore = req.app.locals.firestore || null;
    setImmediate(() => {
      handleExamNotification({
        action: 'updated',
        prevExam: current,
        nextExam: exam,
        sendAutoNotification,
        firestore,
      }).catch((err) => console.error('Exam patch auto-notification error:', err.message));
    });

    const serialized = serializeExam(exam, false);
    return res.status(200).json({
      success: true,
      message: 'Exam updated successfully.',
      data: serialized,
      exam: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: IS_PROD ? 'Failed to update exam.' : error.message });
  }
}

router.patch('/:idOrSlug', verifyAdminAccess, handleExamPatch);
router.patch('/:idOrSlug/status', verifyAdminAccess, handleExamPatch);

// ADMIN DELETE
router.delete('/:idOrSlug', verifyAdminAccess, async (req, res) => {
  try {
    const current = await findExamByIdOrSlug(req.params.idOrSlug, {
      includeExpired: true,
      includeUnpublished: true,
    });
    if (!current) return res.status(404).json({ success: false, message: 'Exam not found.' });

    await Exam.findByIdAndDelete(current._id);
    if (typeof PaymentConfig.updateOne === 'function') {
      await PaymentConfig.updateOne(
        { key: 'default' },
        { $pull: { examPricingConfigs: { examId: String(current._id) } } }
      ).catch(() => null);
    }
    invalidateExamsCache();
    req.app.locals.invalidateSitemap?.();
    return res.status(200).json({ success: true, message: 'Exam deleted successfully.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to delete exam.' });
  }
});

// USER SAVE / UNSAVE BOOKMARK
router.post('/:examId/save', requireUserAuth, async (req, res) => {
  try {
    const { examId } = req.params;
    if (!isMongoId(examId)) {
      return res.status(400).json({ success: false, message: 'Invalid exam ID.' });
    }
    const exam = await Exam.findById(examId).select('_id').lean();
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found.' });

    const userId = String(req.user.uid);
    await SavedExam.findOneAndUpdate(
      { userId, examId },
      { $setOnInsert: { userId, examId } },
      { upsert: true, returnDocument: 'after' }
    );
    const savedExamsCount = await SavedExam.countDocuments({ userId });
    return res.status(200).json({ success: true, isSaved: true, savedExamsCount });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not save exam.' });
  }
});

router.delete('/:examId/save', requireUserAuth, async (req, res) => {
  try {
    const { examId } = req.params;
    if (!isMongoId(examId)) {
      return res.status(400).json({ success: false, message: 'Invalid exam ID.' });
    }
    const userId = String(req.user.uid);
    await SavedExam.deleteOne({ userId, examId });
    const savedExamsCount = await SavedExam.countDocuments({ userId });
    return res.status(200).json({ success: true, isSaved: false, savedExamsCount });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not remove saved exam.' });
  }
});

module.exports = router;
module.exports.invalidateExamsCache = invalidateExamsCache;
