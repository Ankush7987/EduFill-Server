'use strict';

const express = require('express');
const Exam = require('../models/Exam');
const SavedExam = require('../models/SavedExam');
const { optionalUserAuth, requireUserAuth } = require('../middleware/firebaseAuth');
const { verifyAdminAccess } = require('../middleware/adminAuth');
const { handleExamNotification } = require('../services/autoNotificationService');

const router = express.Router();

const MAX_TEXT = 1000;
const MAX_LONG_TEXT = 8000;
const MAX_URL = 1200;
const MAX_SLUG = 220;
const EXAM_CACHE_TTL_MS = 2 * 60 * 1000;

const publicExamCache = new Map();

function getCachedExamPayload(key) {
  const entry = publicExamCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    publicExamCache.delete(key);
    return null;
  }
  return entry.val;
}

function setCachedExamPayload(key, val) {
  publicExamCache.set(key, { val, exp: Date.now() + EXAM_CACHE_TTL_MS });
  return val;
}

function invalidateExamsCache() {
  publicExamCache.clear();
}

const isMongoId = (value) => /^[0-9a-fA-F]{24}$/.test(String(value || ''));

const sanitizeText = (value, maxLength = MAX_TEXT) =>
  String(value || '')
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
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const cleanUrl = (value) => sanitizeText(value, MAX_URL);

const extractHostDomain = (...urls) => {
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const parsed = new URL(String(raw).trim());
      if (parsed.hostname) return parsed.hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) {
      // ignore malformed URL
    }
  }
  return '';
};

const normalizeCategory = (category) => {
  if (Array.isArray(category)) {
    return category.map((item) => sanitizeText(item, 80)).filter(Boolean).join(', ');
  }
  return sanitizeText(category, 200) || 'Government';
};

const STAGE_STATUSES = ['Open', 'Closing Soon', 'Upcoming', 'Admit Card', 'Closed'];

function computeExamDisplayStatus(exam = {}) {
  if (exam.stageStatus && STAGE_STATUSES.includes(exam.stageStatus)) {
    return exam.stageStatus;
  }
  if (exam.status === 'Expired') return 'Closed';

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (exam.lastDate) {
    const last = new Date(exam.lastDate);
    if (!Number.isNaN(last.getTime())) {
      const lastDay = new Date(last.getFullYear(), last.getMonth(), last.getDate());
      const diffDays = Math.ceil((lastDay.getTime() - todayStart.getTime()) / (1000 * 60 * 60 * 24));
      if (diffDays < 0) {
        return exam.admitCardDate ? 'Admit Card' : 'Closed';
      }
      if (diffDays <= 5) return 'Closing Soon';
    }
  }

  if (exam.startDate) {
    const start = new Date(exam.startDate);
    if (!Number.isNaN(start.getTime()) && start.getTime() > now.getTime()) {
      return 'Upcoming';
    }
  }

  return 'Open';
}

function serializeExam(doc = {}, isSaved = false) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const conductingBody = plain.conductingBody || plain.board || plain.department || '';
  const officialUrl =
    plain.applyOnlineLink || plain.officialLink || plain.officialWebsite || plain.notificationLink || '';
  const officialSourceDomain =
    plain.officialSourceDomain ||
    extractHostDomain(plain.officialWebsite, plain.officialLink, plain.applyOnlineLink, plain.notificationLink);
  const displayStatus = computeExamDisplayStatus(plain);

  return {
    ...plain,
    conductingBody,
    board: plain.board || conductingBody,
    displayStatus,
    notificationDate: plain.postDate || null,
    applicationStartDate: plain.startDate || null,
    lastDateToApply: plain.lastDate || null,
    feeLastDate: plain.payFeeLastDate || null,
    correctionWindow: plain.correctionWindow || '',
    eligibility: plain.qualification || '',
    seats: plain.seats || plain.totalVacancies || '',
    selectionProcess: plain.selectionProcess || '',
    examPattern: plain.examPattern || '',
    shortDescription: plain.shortDescription || plain.shortInfo || '',
    overview: plain.overview || plain.shortInfo || '',
    officialUrl,
    officialSourceDomain,
    isPublished: plain.isPublished !== false,
    isSaved: Boolean(isSaved),
  };
}

// 🔥 AUTO GENERATE GOOGLE COMPLIANT SCHEMA.ORG JSON-LD STRUCTURED DATA
const generateGoogleSchema = (payload) => {
  const domain = (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://edufills.com').replace(/\/$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'EducationEvent',
    name: payload.title,
    description: payload.metaDescription || String(payload.shortInfo || '').slice(0, 200),
    organizer: {
      '@type': 'Organization',
      name: payload.conductingBody || payload.department || 'Government',
      url: payload.officialWebsite || domain,
    },
    eventStatus: payload.status === 'Active' ? 'https://schema.org/EventScheduled' : 'https://schema.org/EventCancelled',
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
  const title = sanitizeText(body.title, 220);
  const slug = slugify(body.slug || title);

  const rawShortInfo = sanitizeText(body.shortInfo || body.shortDescription || body.overview, MAX_LONG_TEXT);
  const optimizedSeoTitle = sanitizeText(body.seoTitle || `${title} Recruitment 2026 | Apply Online`, 60);
  const optimizedMetaDesc = sanitizeText(
    body.metaDescription ||
      rawShortInfo ||
      `${title} notification details, eligibility, criteria, and direct link to apply online.`,
    160
  );

  const domain = (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://edufills.com').replace(/\/$/, '');
  const department = sanitizeText(body.department || body.conductingBody || body.board, 160);
  const officialLink = cleanUrl(body.officialLink || body.officialUrl);
  const applyOnlineLink = cleanUrl(body.applyOnlineLink || body.officialUrl);
  const officialWebsite = cleanUrl(body.officialWebsite);
  const notificationLink = cleanUrl(body.notificationLink);

  let status = body.status === 'Expired' || body.stageStatus === 'Closed' ? 'Expired' : 'Active';
  let stageStatus = STAGE_STATUSES.includes(body.stageStatus) ? body.stageStatus : '';
  if (!stageStatus && STAGE_STATUSES.includes(body.status)) {
    stageStatus = body.status;
    if (body.status === 'Closed') status = 'Expired';
  }

  const basePayload = {
    title,
    department,
    conductingBody: sanitizeText(body.conductingBody || body.board || department, 160),
    board: sanitizeText(body.board || body.conductingBody || department, 160),
    category: normalizeCategory(body.category),
    shortInfo: rawShortInfo,
    shortDescription: sanitizeText(body.shortDescription || rawShortInfo, MAX_LONG_TEXT),
    overview: sanitizeText(body.overview || rawShortInfo, MAX_LONG_TEXT),
    notificationNumber: sanitizeText(body.notificationNumber, 120),
    postDate: cleanDate(body.postDate || body.notificationDate) || new Date(),
    startDate: cleanDate(body.startDate || body.applicationStartDate),
    lastDate: cleanDate(body.lastDate || body.lastDateToApply),
    payFeeLastDate: cleanDate(body.payFeeLastDate || body.feeLastDate),
    correctionWindow: sanitizeText(body.correctionWindow, 200),
    examDate: sanitizeText(body.examDate, 160),
    admitCardDate: sanitizeText(body.admitCardDate, 160),
    applicationFee: sanitizeText(body.applicationFee, MAX_LONG_TEXT),
    paymentMode: sanitizeText(body.paymentMode, 500),
    ageLimit: sanitizeText(body.ageLimit, MAX_LONG_TEXT),
    totalVacancies: sanitizeText(body.totalVacancies || body.seats, MAX_LONG_TEXT),
    seats: sanitizeText(body.seats || body.totalVacancies, 240),
    qualification: sanitizeText(body.qualification || body.eligibility, MAX_LONG_TEXT),
    selectionProcess: sanitizeText(body.selectionProcess, MAX_LONG_TEXT),
    examPattern: sanitizeText(body.examPattern, MAX_LONG_TEXT),
    howToApply: sanitizeText(body.howToApply, MAX_LONG_TEXT),
    importantInstructions: sanitizeText(body.importantInstructions, MAX_LONG_TEXT),
    officialLink,
    applyOnlineLink,
    notificationLink,
    syllabusLink: cleanUrl(body.syllabusLink),
    officialWebsite,
    officialSourceDomain:
      sanitizeText(body.officialSourceDomain, 200).toLowerCase() ||
      extractHostDomain(officialWebsite, officialLink, applyOnlineLink, notificationLink),

    seoTitle: optimizedSeoTitle,
    metaDescription: optimizedMetaDesc,
    keywords: sanitizeText(body.keywords || `${title}, recruitment, online form, exam date`, 800),
    slug,
    ogImage: cleanUrl(body.ogImage) || `${domain}/seo-banner.jpg`,
    canonicalUrl: cleanUrl(body.canonicalUrl) || `${domain}/exam/${slug}`,
    robots: body.robots === 'noindex, nofollow' ? 'noindex, nofollow' : 'index, follow',
    isPublished: body.isPublished === undefined ? true : Boolean(body.isPublished),
    stageStatus,
    status,
  };

  basePayload.structuredData = generateGoogleSchema(basePayload);
  return basePayload;
};

const validatePayload = (payload) => {
  if (!payload.title) return 'Title is required.';
  if (!payload.department) return 'Department / conducting body is required.';
  if (!payload.slug) return 'Slug is required.';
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

  const allExams = await Exam.find(baseFilter).select('title slug').lean();
  const matched = allExams.find((item) => slugify(item.title) === normalizedSlug);
  if (!matched) return null;

  return Exam.findOne({ _id: matched._id, ...baseFilter }).lean();
};

function setNoCacheHeaders(res) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

// 🔥 SEO SITEMAP SYNC FEED
router.get('/seo-sitemap-feed', async (req, res) => {
  try {
    const domain = (process.env.SITE_URL || process.env.FRONTEND_URL || 'https://edufills.com').replace(/\/$/, '');
    const activeExams = await Exam.find({ status: 'Active', isPublished: { $ne: false } })
      .select('slug updatedAt canonicalUrl robots')
      .sort({ updatedAt: -1 })
      .lean();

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
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ADMIN LIST
router.get('/admin', verifyAdminAccess, async (req, res) => {
  try {
    const exams = await Exam.find({}).sort({ createdAt: -1, lastDate: -1, _id: -1 }).lean();
    const serialized = exams.map((e) => serializeExam(e, false));
    return res.status(200).json({ success: true, exams: serialized, data: serialized, total: serialized.length });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch exams.' });
  }
});

// PUBLIC LIST (Supports both paginated mobile format & legacy array website format)
router.get('/', optionalUserAuth, async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const category = sanitizeText(req.query.category, 80);
    const search = sanitizeText(req.query.search, 80);
    const statusParam = sanitizeText(req.query.status, 40);
    const wantsPagination = Boolean(req.query.page || req.query.limit || req.query.paginated === 'true');
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));

    const cacheKey = JSON.stringify({ category, search, statusParam, wantsPagination, page, limit });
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
              { department: regex },
              { conductingBody: regex },
              { board: regex },
              { category: regex },
              { keywords: regex },
              { shortInfo: regex },
            ],
          },
        ];
      }

      let rawExams = await Exam.find(filter).sort({ lastDate: -1, createdAt: -1, _id: -1 }).lean();

      if (statusParam && statusParam !== 'All' && STAGE_STATUSES.includes(statusParam)) {
        rawExams = rawExams.filter((item) => computeExamDisplayStatus(item) === statusParam);
      }

      const total = rawExams.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const sliced = wantsPagination ? rawExams.slice((page - 1) * limit, page * limit) : rawExams;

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

    if (wantsPagination) {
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
    }

    return res.status(200).json(enrichedExams);
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch exams.' });
  }
});

// ADMIN CREATE
router.post('/', verifyAdminAccess, async (req, res) => {
  try {
    const payload = buildPayload(req.body);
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
      exam: serialized,
      data: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// PUBLIC DETAIL
router.get('/:idOrSlug', optionalUserAuth, async (req, res) => {
  setNoCacheHeaders(res);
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
      exam: enrichedExam,
      data: enrichedExam,
      ...enrichedExam,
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

    const payload = buildPayload(req.body);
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
      exam: serialized,
      data: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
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
    const payload = buildPayload(mergedBody);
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
      exam: serialized,
      data: serialized,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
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
