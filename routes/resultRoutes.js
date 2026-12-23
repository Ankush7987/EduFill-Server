'use strict';

const express = require('express');
const ExamResult = require('../models/ExamResult');
const { RESULT_CATEGORIES, RESULT_STATUSES } = require('../models/ExamResult');
const SavedResult = require('../models/SavedResult');
const { optionalUserAuth, requireUserAuth } = require('../middleware/firebaseAuth');
const { verifyAdminAccess } = require('../middleware/adminAuth');
const { BoundedTtlCache } = require('../middleware/securityMiddleware');
const { handleResultNotification } = require('../services/autoNotificationService');
const { applyPublicEdgeCache } = require('../utils/cacheHeaders');

const publicRouter = express.Router();
const adminRouter = express.Router();

const CACHE_TTL_MS = 3 * 60 * 1000;
const IS_PROD = process.env.NODE_ENV === 'production';
const publicCache = new BoundedTtlCache({ ttlMs: CACHE_TTL_MS, maxEntries: 300 });

function getCached(key) {
  return publicCache.get(key);
}

function setCached(key, val) {
  return publicCache.set(key, val);
}

function invalidateResultsCache() {
  publicCache.clear();
}

const isObjectId = (val) => /^[0-9a-fA-F]{24}$/.test(String(val || ''));

const sanitizeText = (val, maxLen = 500) =>
  String(val ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);

const slugify = (val = '') =>
  sanitizeText(val, 220)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '');

const escapeRegex = (val) => String(val || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function validateHttpsUrl(rawUrl) {
  const clean = sanitizeText(rawUrl, 1200);
  if (!clean) return { ok: false, message: 'Official link URL is required.' };
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:') {
      return { ok: false, message: `Only https:// URLs are allowed (${clean}).` };
    }
    if (!parsed.hostname || !parsed.hostname.includes('.')) {
      return { ok: false, message: `Invalid official domain in URL (${clean}).` };
    }
    return { ok: true, url: parsed.toString(), hostname: parsed.hostname.toLowerCase().replace(/^www\./, '') };
  } catch (_) {
    return { ok: false, message: `Malformed official URL (${clean}).` };
  }
}

function normalizeLinks(rawLinks) {
  if (!Array.isArray(rawLinks)) return { ok: true, links: [], primaryHost: '' };
  const links = [];
  let primaryHost = '';

  for (let i = 0; i < Math.min(rawLinks.length, 15); i += 1) {
    const item = rawLinks[i] || {};
    const label = sanitizeText(item.label, 80) || `Server ${i + 1}`;
    const check = validateHttpsUrl(item.url);
    if (!check.ok) return { ok: false, message: check.message };

    const isPrimary = Boolean(item.isPrimary);
    if (isPrimary && !primaryHost) primaryHost = check.hostname;

    links.push({
      label,
      url: check.url,
      isPrimary,
      isWorking: item.isWorking !== false,
    });
  }

  if (links.length > 0 && !links.some((l) => l.isPrimary)) {
    links[0].isPrimary = true;
    const firstParsed = new URL(links[0].url);
    primaryHost = firstParsed.hostname.toLowerCase().replace(/^www\./, '');
  }

  return { ok: true, links, primaryHost };
}

function normalizeStringList(rawList, maxItemLen = 200, maxItems = 30) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .map((item) => sanitizeText(item, maxItemLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

async function getUniqueSlug(baseSlug, excludeId = null) {
  const seed = baseSlug || `result-${Date.now()}`;
  let candidate = seed;
  let counter = 2;
  while (true) {
    const query = { slug: candidate };
    if (excludeId) query._id = { $ne: excludeId };
    const existing = await ExamResult.findOne(query).select('_id').lean();
    if (!existing) return candidate;
    candidate = `${seed}-${counter}`;
    counter += 1;
  }
}

// Helper replaced cleanly by optionalUserAuth middleware in ../middleware/firebaseAuth

function buildResultPayload(body = {}) {
  const title = sanitizeText(body.title, 220);
  const board = sanitizeText(body.board, 140);
  const category = RESULT_CATEGORIES.includes(body.category) ? body.category : '';
  const status = RESULT_STATUSES.includes(body.status) ? body.status : 'Expected';
  const slug = slugify(body.slug || title);

  if (!title) return { error: 'Result title is required.' };
  if (!board) return { error: 'Board / authority name is required.' };
  if (!category) return { error: `Category must be one of: ${RESULT_CATEGORIES.join(', ')}.` };
  if (!slug) return { error: 'Valid slug is required.' };

  const linksCheck = normalizeLinks(body.officialLinks);
  if (!linksCheck.ok) return { error: linksCheck.message };

  const explicitDomain = sanitizeText(body.officialSourceDomain, 200)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0];
  const officialSourceDomain = explicitDomain || linksCheck.primaryHost;

  if (!officialSourceDomain) {
    return { error: 'Please add at least one official https:// link or official source domain.' };
  }

  let resultDate = null;
  if (body.resultDate) {
    const d = new Date(body.resultDate);
    if (!Number.isNaN(d.getTime())) resultDate = d;
  }

  return {
    payload: {
      title,
      slug,
      board,
      category,
      status,
      resultDate,
      tentativeDateText: sanitizeText(body.tentativeDateText, 120),
      officialSourceDomain,
      officialLinks: linksCheck.links,
      requiredCredentials: normalizeStringList(body.requiredCredentials, 80, 20),
      stepsToCheck: normalizeStringList(body.stepsToCheck, 350, 20),
      shortNote: sanitizeText(body.shortNote, 1000),
      isPinned: Boolean(body.isPinned),
      isPublished: Boolean(body.isPublished),
      isArchived: Boolean(body.isArchived),
    },
  };
}

// ==========================================
// PUBLIC ROUTES (/api/results)
// ==========================================

publicRouter.get('/', optionalUserAuth, async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));
    const category = sanitizeText(req.query.category, 40);
    const status = sanitizeText(req.query.status, 40);
    const search = sanitizeText(req.query.search, 100);

    const cacheKey = JSON.stringify({ page, limit, category, status, search });
    let cachedPayload = getCached(cacheKey);

    if (!cachedPayload) {
      const filter = { isPublished: true, isArchived: { $ne: true } };
      if (category && category !== 'All' && RESULT_CATEGORIES.includes(category)) {
        filter.category = category;
      }
      if (status && status !== 'All' && RESULT_STATUSES.includes(status)) {
        filter.status = status;
      }
      if (search) {
        const rx = new RegExp(escapeRegex(search), 'i');
        filter.$or = [{ title: rx }, { board: rx }, { officialSourceDomain: rx }];
      }

      const skip = (page - 1) * limit;
      const [items, total] = await Promise.all([
        ExamResult.find(filter)
          .sort({ isPinned: -1, resultDate: -1, updatedAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        ExamResult.countDocuments(filter),
      ]);

      const totalPages = Math.max(1, Math.ceil(total / limit));
      cachedPayload = setCached(cacheKey, {
        results: items,
        total,
        page,
        limit,
        totalPages,
        hasMore: page < totalPages,
      });
    }

    const userId = req.user?.uid ? String(req.user.uid) : null;
    let savedSet = new Set();
    if (userId && cachedPayload.results.length > 0) {
      const ids = cachedPayload.results.map((r) => r._id);
      const savedDocs = await SavedResult.find({ userId, resultId: { $in: ids } })
        .select('resultId')
        .lean();
      savedSet = new Set(savedDocs.map((s) => String(s.resultId)));
    }

    const resultsWithSaved = cachedPayload.results.map((item) => ({
      ...item,
      isSaved: savedSet.has(String(item._id)),
    }));

    applyPublicEdgeCache(req, res, {
      maxAgeSec: 60,
      sMaxAgeSec: 300,
      swrSec: 1800,
      varyAuth: true,
    });
    return res.status(200).json({
      success: true,
      ...cachedPayload,
      items: resultsWithSaved,
      results: resultsWithSaved,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load exam results.' });
  }
});

publicRouter.get('/:idOrSlug', optionalUserAuth, async (req, res) => {
  try {
    const key = sanitizeText(req.params.idOrSlug, 220);
    if (!key) return res.status(400).json({ success: false, message: 'Result identifier is required.' });

    const cacheKey = `detail:${key.toLowerCase()}`;
    let result = getCached(cacheKey);

    if (!result) {
      const baseFilter = { isPublished: true, isArchived: { $ne: true } };
      result = isObjectId(key)
        ? await ExamResult.findOne({ _id: key, ...baseFilter }).lean()
        : await ExamResult.findOne({ slug: key.toLowerCase(), ...baseFilter }).lean();

      if (!result) {
        return res.status(404).json({ success: false, message: 'Exam result not found.' });
      }
      setCached(cacheKey, result);
    }

    const userId = req.user?.uid ? String(req.user.uid) : null;
    let isSaved = false;
    if (userId) {
      const existingSave = await SavedResult.findOne({ userId, resultId: result._id })
        .select('_id')
        .lean();
      isSaved = Boolean(existingSave);
    }

    const enriched = { ...result, isSaved };
    applyPublicEdgeCache(req, res, {
      maxAgeSec: 60,
      sMaxAgeSec: 300,
      swrSec: 1800,
      varyAuth: true,
    });
    return res.status(200).json({
      success: true,
      data: enriched,
      result: enriched,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch exam result.' });
  }
});

publicRouter.post('/:resultId/save', requireUserAuth, async (req, res) => {
  try {
    const { resultId } = req.params;
    if (!isObjectId(resultId)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }
    const result = await ExamResult.findOne({ _id: resultId, isPublished: true, isArchived: { $ne: true } })
      .select('status')
      .lean();
    if (!result) {
      return res.status(404).json({ success: false, message: 'Exam result not found.' });
    }

    const userId = String(req.user.uid);
    const update = {
      $setOnInsert: { userId, resultId, lastSeenStatus: result.status },
      ...(typeof req.body?.notifyOnOut === 'boolean'
        ? { $set: { notifyOnOut: req.body.notifyOnOut } }
        : {}),
    };

    await SavedResult.findOneAndUpdate({ userId, resultId }, update, { upsert: true, returnDocument: 'after' });
    const savedResultsCount = await SavedResult.countDocuments({ userId });

    return res.status(200).json({ success: true, isSaved: true, savedResultsCount });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not save result.' });
  }
});

publicRouter.delete('/:resultId/save', requireUserAuth, async (req, res) => {
  try {
    const { resultId } = req.params;
    if (!isObjectId(resultId)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }
    const userId = String(req.user.uid);
    await SavedResult.deleteOne({ userId, resultId });
    const savedResultsCount = await SavedResult.countDocuments({ userId });

    return res.status(200).json({ success: true, isSaved: false, savedResultsCount });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not remove saved result.' });
  }
});

publicRouter.patch('/:resultId/seen', requireUserAuth, async (req, res) => {
  try {
    const { resultId } = req.params;
    if (!isObjectId(resultId)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }
    const result = await ExamResult.findById(resultId).select('status').lean();
    if (!result) {
      return res.status(404).json({ success: false, message: 'Exam result not found.' });
    }
    const userId = String(req.user.uid);
    await SavedResult.updateOne({ userId, resultId }, { $set: { lastSeenStatus: result.status } });
    return res.status(200).json({ success: true, lastSeenStatus: result.status });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not mark result as seen.' });
  }
});

// ==========================================
// ADMIN ROUTES (/api/admin/results)
// ==========================================

adminRouter.use(verifyAdminAccess);

adminRouter.get('/', async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '20', 10) || 20));
    const category = sanitizeText(req.query.category, 40);
    const status = sanitizeText(req.query.status, 40);
    const state = sanitizeText(req.query.state, 40).toLowerCase();
    const search = sanitizeText(req.query.search, 120);

    const filter = {};
    if (category && category !== 'All' && RESULT_CATEGORIES.includes(category)) {
      filter.category = category;
    }
    if (status && status !== 'All' && RESULT_STATUSES.includes(status)) {
      filter.status = status;
    }
    if (state === 'published') {
      filter.isPublished = true;
      filter.isArchived = { $ne: true };
    } else if (state === 'draft') {
      filter.isPublished = false;
      filter.isArchived = { $ne: true };
    } else if (state === 'archived') {
      filter.isArchived = true;
    } else {
      filter.isArchived = { $ne: true };
    }

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ title: rx }, { board: rx }, { officialSourceDomain: rx }];
    }

    const skip = (page - 1) * limit;

    const [
      results,
      total,
      totalActive,
      outNowCount,
      expectedCount,
      serverSlowOrDraftsCount,
      publishedCount,
      draftCount,
      archivedCount,
    ] = await Promise.all([
      ExamResult.find(filter)
        .sort({ isPinned: -1, updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ExamResult.countDocuments(filter),
      ExamResult.countDocuments({ isArchived: { $ne: true } }),
      ExamResult.countDocuments({ isArchived: { $ne: true }, status: 'Out Now' }),
      ExamResult.countDocuments({ isArchived: { $ne: true }, status: 'Expected' }),
      ExamResult.countDocuments({
        isArchived: { $ne: true },
        $or: [{ status: 'Server Slow' }, { isPublished: false }],
      }),
      ExamResult.countDocuments({ isArchived: { $ne: true }, isPublished: true }),
      ExamResult.countDocuments({ isArchived: { $ne: true }, isPublished: false }),
      ExamResult.countDocuments({ isArchived: true }),
    ]);

    const resultIds = results.map((r) => r._id);
    const savedCounts = resultIds.length > 0
      ? await SavedResult.aggregate([
          { $match: { resultId: { $in: resultIds } } },
          { $group: { _id: '$resultId', count: { $sum: 1 } } },
        ])
      : [];
    const savedCountMap = new Map(savedCounts.map((row) => [String(row._id), row.count]));

    const enrichedResults = results.map((r) => ({
      ...r,
      savedCount: savedCountMap.get(String(r._id)) || 0,
    }));

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const countsSummary = {
      total: totalActive,
      outNow: outNowCount,
      expected: expectedCount,
      serverSlowOrDrafts: serverSlowOrDraftsCount,
      published: publishedCount,
      draft: draftCount,
      archived: archivedCount,
    };

    return res.status(200).json({
      success: true,
      items: enrichedResults,
      results: enrichedResults,
      total,
      page,
      limit,
      totalPages,
      hasMore: page < totalPages,
      counts: countsSummary,
      stats: countsSummary,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load admin results.' });
  }
});

adminRouter.post('/', async (req, res) => {
  try {
    const built = buildResultPayload(req.body);
    if (built.error) {
      return res.status(400).json({ success: false, message: built.error });
    }

    const payload = built.payload;
    payload.slug = await getUniqueSlug(payload.slug);
    payload.lastStatusChangedAt = new Date();

    const created = await ExamResult.create(payload);
    invalidateResultsCache();

    const sendAutoNotification = req.body?.sendAutoNotification;
    const firestore = req.app.locals.firestore || null;
    setImmediate(() => {
      handleResultNotification({
        action: 'created',
        prevResult: null,
        nextResult: created,
        sendAutoNotification,
        firestore,
      }).catch((err) => console.error('Result create auto-notification error:', err.message));
    });

    return res.status(201).json({ success: true, message: 'Exam result created.', result: created });
  } catch (error) {
    return res.status(500).json({ success: false, message: IS_PROD ? 'Failed to create exam result.' : (error.message || 'Failed to create exam result.') });
  }
});

adminRouter.put('/:id', async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }

    const existing = await ExamResult.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Exam result not found.' });
    }

    const built = buildResultPayload(req.body);
    if (built.error) {
      return res.status(400).json({ success: false, message: built.error });
    }

    const payload = built.payload;
    payload.slug = await getUniqueSlug(payload.slug, existing._id);

    const statusChanged = existing.status !== payload.status;
    const linksChanged = JSON.stringify(existing.officialLinks || []) !== JSON.stringify(payload.officialLinks || []);
    if (statusChanged || linksChanged) {
      payload.lastStatusChangedAt = new Date();
    }

    const updated = await ExamResult.findByIdAndUpdate(existing._id, payload, { returnDocument: 'after', runValidators: true });
    invalidateResultsCache();

    const sendAutoNotification = req.body?.sendAutoNotification;
    const firestore = req.app.locals.firestore || null;
    setImmediate(() => {
      handleResultNotification({
        action: 'updated',
        prevResult: existing,
        nextResult: updated,
        sendAutoNotification,
        firestore,
      }).catch((err) => console.error('Result update auto-notification error:', err.message));
    });

    return res.status(200).json({ success: true, message: 'Exam result updated.', result: updated });
  } catch (error) {
    return res.status(500).json({ success: false, message: IS_PROD ? 'Failed to update exam result.' : (error.message || 'Failed to update exam result.') });
  }
});

adminRouter.patch('/:id/status', async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }

    const existing = await ExamResult.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Exam result not found.' });
    }

    const updates = {};
    let shouldBumpTimestamp = false;

    if (req.body.status !== undefined) {
      if (!RESULT_STATUSES.includes(req.body.status)) {
        return res.status(400).json({ success: false, message: 'Invalid result status.' });
      }
      if (existing.status !== req.body.status) shouldBumpTimestamp = true;
      updates.status = req.body.status;
    }

    if (req.body.shortNote !== undefined) {
      updates.shortNote = sanitizeText(req.body.shortNote, 1000);
    }

    if (req.body.isPinned !== undefined) {
      updates.isPinned = Boolean(req.body.isPinned);
    }

    if (req.body.isPublished !== undefined) {
      updates.isPublished = Boolean(req.body.isPublished);
    }

    if (req.body.isArchived !== undefined) {
      updates.isArchived = Boolean(req.body.isArchived);
    }

    if (Array.isArray(req.body.officialLinks)) {
      const linksCheck = normalizeLinks(req.body.officialLinks);
      if (!linksCheck.ok) {
        return res.status(400).json({ success: false, message: linksCheck.message });
      }
      updates.officialLinks = linksCheck.links;
      if (linksCheck.primaryHost) updates.officialSourceDomain = linksCheck.primaryHost;
      shouldBumpTimestamp = true;
    } else if (req.body.linkUpdates && Array.isArray(existing.officialLinks)) {
      const patchedLinks = existing.officialLinks.map((lnk, idx) => {
        const plain = typeof lnk.toObject === 'function' ? lnk.toObject() : { ...lnk };
        if (Array.isArray(req.body.linkUpdates)) {
          const match = req.body.linkUpdates.find(
            (u) =>
              (u._id && String(u._id) === String(plain._id)) ||
              (typeof u.index === 'number' && u.index === idx) ||
              (u.url && u.url === plain.url)
          );
          if (match && typeof match.isWorking === 'boolean') {
            plain.isWorking = match.isWorking;
          }
        } else if (typeof req.body.linkUpdates === 'object') {
          const keyVal = req.body.linkUpdates[String(idx)] ?? req.body.linkUpdates[String(plain._id)];
          if (typeof keyVal === 'boolean') {
            plain.isWorking = keyVal;
          }
        }
        return plain;
      });
      updates.officialLinks = patchedLinks;
      shouldBumpTimestamp = true;
    }

    if (shouldBumpTimestamp) {
      updates.lastStatusChangedAt = new Date();
    }

    const updated = await ExamResult.findByIdAndUpdate(
      existing._id,
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    );
    invalidateResultsCache();

    const sendAutoNotification = req.body?.sendAutoNotification;
    const firestore = req.app.locals.firestore || null;
    setImmediate(() => {
      handleResultNotification({
        action: 'status_patched',
        prevResult: existing,
        nextResult: updated,
        sendAutoNotification,
        firestore,
      }).catch((err) => console.error('Result status auto-notification error:', err.message));
    });

    return res.status(200).json({ success: true, message: 'Result status updated.', result: updated });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to update status.' });
  }
});

adminRouter.post('/:id/duplicate', async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }

    const source = await ExamResult.findById(req.params.id).lean();
    if (!source) {
      return res.status(404).json({ success: false, message: 'Source exam result not found.' });
    }

    const cloneSlug = await getUniqueSlug(`${source.slug}-copy`);
    const cloned = await ExamResult.create({
      title: `${source.title} (Copy)`,
      slug: cloneSlug,
      board: source.board,
      category: source.category,
      status: source.status,
      resultDate: source.resultDate,
      tentativeDateText: source.tentativeDateText,
      officialSourceDomain: source.officialSourceDomain,
      officialLinks: source.officialLinks || [],
      requiredCredentials: source.requiredCredentials || [],
      stepsToCheck: source.stepsToCheck || [],
      shortNote: source.shortNote || '',
      isPinned: false,
      isPublished: false,
      isArchived: false,
      lastStatusChangedAt: new Date(),
    });

    invalidateResultsCache();
    return res.status(201).json({ success: true, message: 'Result duplicated as Draft.', result: cloned });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to duplicate result.' });
  }
});

adminRouter.delete('/:id', async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid result ID.' });
    }

    const permanent = req.query.hard === 'true' || req.query.permanent === 'true';

    if (permanent) {
      const deleted = await ExamResult.findByIdAndDelete(req.params.id);
      if (!deleted) return res.status(404).json({ success: false, message: 'Exam result not found.' });
      await SavedResult.deleteMany({ resultId: deleted._id });
      invalidateResultsCache();
      return res.status(200).json({ success: true, message: 'Exam result permanently deleted.' });
    }

    const archived = await ExamResult.findByIdAndUpdate(
      req.params.id,
      { $set: { isArchived: true, isPublished: false, isPinned: false } },
      { returnDocument: 'after' }
    );
    if (!archived) return res.status(404).json({ success: false, message: 'Exam result not found.' });
    invalidateResultsCache();

    return res.status(200).json({ success: true, message: 'Exam result archived.', result: archived });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to delete/archive result.' });
  }
});

module.exports = {
  publicRouter,
  adminRouter,
  invalidateResultsCache,
};
