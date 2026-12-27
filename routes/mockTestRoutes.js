'use strict';

const express = require('express');
const router = express.Router();
const { BoundedTtlCache } = require('../middleware/securityMiddleware');

const MOCK_LIST_CACHE = new BoundedTtlCache({ ttlMs: 5 * 60 * 1000, maxEntries: 5 });

function slugifyMock(text = '') {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '');
}

function toIsoDate(val) {
  if (!val) return null;
  if (typeof val.toDate === 'function') {
    const d = val.toDate();
    return d ? d.toISOString() : null;
  }
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function serializeMockTestSummary(docSnap) {
  const data = typeof docSnap.data === 'function' ? docSnap.data() || {} : docSnap || {};
  const title = String(data.title || '').trim();
  const slug = slugifyMock(data.slug || title || docSnap.id);
  if (!slug || !title) return null;

  const questions = Array.isArray(data.questions) ? data.questions : [];
  return {
    id: docSnap.id || slug,
    slug,
    title,
    category: String(data.category || data.exam || 'Entrance Exam').trim(),
    year: data.year || null,
    questionCount: Number(data.questionCount || questions.length || 0),
    durationMinutes: Number(data.durationMinutes || data.duration || 180),
    language: data.isBilingual || data.bilingual ? 'English & Hindi' : 'English',
    updatedAt: toIsoDate(data.updatedAt) || toIsoDate(data.createdAt),
  };
}

async function loadActiveMockTests(firestore) {
  const cached = MOCK_LIST_CACHE.get('active');
  if (cached) return cached;

  if (!firestore) return null;
  const snap = await firestore.collection('MockTests').where('status', '==', 'active').get();
  const list = [];
  snap.forEach((docSnap) => {
    const summary = serializeMockTestSummary(docSnap);
    if (summary) list.push(summary);
  });

  list.sort((a, b) => {
    const da = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const db = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return db - da;
  });

  MOCK_LIST_CACHE.set('active', list);
  return list;
}

// Public read-only listing for SSR/SEO and mock directory
router.get('/', async (req, res) => {
  try {
    const firestore = req.app?.locals?.firestore || null;
    const tests = await loadActiveMockTests(firestore);
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    return res.status(200).json({
      success: true,
      count: Array.isArray(tests) ? tests.length : 0,
      tests: Array.isArray(tests) ? tests : [],
      sourceAvailable: tests !== null,
    });
  } catch (err) {
    console.error('GET /api/mock-tests error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load mock tests.' });
  }
});

// Public read-only single mock test lookup (returns 404 when slug does not exist)
router.get('/:slug', async (req, res) => {
  try {
    const rawSlug = String(req.params.slug || '').trim().toLowerCase();
    const normalized = slugifyMock(rawSlug);
    const firestore = req.app?.locals?.firestore || null;

    const tests = await loadActiveMockTests(firestore);
    if (tests === null) {
      return res.status(503).json({ success: false, message: 'Mock test store unavailable.' });
    }

    const match = tests.find(
      (t) =>
        t.slug.toLowerCase() === rawSlug ||
        t.slug === normalized ||
        String(t.id || '').toLowerCase() === rawSlug
    );

    if (!match) {
      return res.status(404).json({ success: false, message: 'Mock test not found.' });
    }

    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    return res.status(200).json({ success: true, test: match });
  } catch (err) {
    console.error('GET /api/mock-tests/:slug error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to look up mock test.' });
  }
});

module.exports = router;
module.exports.slugifyMock = slugifyMock;
module.exports._clearCache = () => MOCK_LIST_CACHE.clear();
