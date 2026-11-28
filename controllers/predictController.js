'use strict';

const College = require('../models/College');

const CATEGORIES = new Set(['General', 'OBC', 'EWS', 'SC', 'ST']);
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

const predictionCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 5_000 });
const dropdownCache = new BoundedTtlCache({ ttlMs: 10 * 60_000, maxEntries: 2_000 });

const sanitizeText = (value, maxLength = 100) => String(value ?? '')
  .replace(/[\u0000-\u001F\u007F]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, maxLength);

const escapeRegex = (value) => String(value).replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
const exactRegex = (value) => new RegExp('^' + escapeRegex(value) + '$', 'i');

function parsePredictionRequest(body = {}) {
  const exam = sanitizeText(body.exam || 'NEET', 20);
  const category = sanitizeText(body.category || 'General', 20);
  const rank = Number(body.rank);
  const course = sanitizeText(body.course || 'All', 120);
  const dream = sanitizeText(body.dream || 'All Colleges', 200);
  const state = sanitizeText(body.state || ALL_INDIA, 120);
  const district = sanitizeText(body.district || ALL_DISTRICTS, 120);

  if (!EXAMS.has(exam)) throw Object.assign(new Error('Unsupported exam.'), { status: 400 });
  if (!CATEGORIES.has(category)) throw Object.assign(new Error('Unsupported category.'), { status: 400 });
  if (!Number.isFinite(rank) || rank <= 0 || rank > 10_000_000) {
    throw Object.assign(new Error('A valid rank or percentage is required.'), { status: 400 });
  }
  if (exam === '12th' && rank > 100) throw Object.assign(new Error('Percentage cannot exceed 100.'), { status: 400 });

  return { exam, category, rank, course, dream, state, district };
}

function buildQuery({ exam, category, rank, course, dream, state, district }, { includeDream = true, includeDistrict = true } = {}) {
  const cutoffField = 'cutoffs.' + category;
  const query = {
    exam,
    [cutoffField]: exam === '12th' ? { $lte: rank, $gt: 0 } : { $gte: rank, $gt: 0 },
  };

  if (state !== ALL_INDIA) query.state = exactRegex(state);
  if (course !== 'All') {
    if (course === 'AIIMS') query.name = { $regex: 'AIIMS', $options: 'i' };
    else query.course = exactRegex(course);
  }
  if (includeDream && dream !== 'All Colleges') query.name = dream;
  else if (includeDistrict && district !== ALL_DISTRICTS) query.name = { $regex: escapeRegex(district), $options: 'i' };

  return query;
}

async function findBestMatches(query, exam, category) {
  const sortDirection = exam === '12th' ? -1 : 1;
  return College.find(query)
    .select('name state course cutoffs')
    .sort({ ['cutoffs.' + category]: sortDirection, name: 1 })
    .limit(30)
    .lean();
}

exports.getPredictions = async (req, res) => {
  try {
    const input = parsePredictionRequest(req.body);
    const cacheKey = JSON.stringify(input);
    const cached = predictionCache.get(cacheKey);
    if (cached) return res.status(200).json(cached);

    let isFallback = false;
    let colleges = await findBestMatches(buildQuery(input), input.exam, input.category);

    if (!colleges.length) {
      isFallback = true;
      colleges = await findBestMatches(buildQuery(input, { includeDream: false }), input.exam, input.category);
    }
    if (!colleges.length) {
      colleges = await findBestMatches(buildQuery(input, { includeDream: false, includeDistrict: false }), input.exam, input.category);
    }

    const collegesWithProbability = colleges.map((college) => {
      const cutoff = Number(college.cutoffs?.[input.category] || 0);
      const safe = input.exam === '12th'
        ? input.rank - cutoff >= 2
        : cutoff - input.rank > cutoff * 0.05;
      return {
        id: String(college._id),
        name: college.name,
        state: college.state || 'India',
        course: college.course,
        category: input.category,
        currentCutoff: cutoff,
        probability: safe ? 'Safe Zone 🟢' : 'Borderline 🟡',
        tags: [college.course, input.category],
      };
    });

    const response = {
      success: true,
      isFallback: isFallback && collegesWithProbability.length > 0,
      totalFound: collegesWithProbability.length,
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

    const colleges = await College.find(query).select('name -_id').limit(1_500).lean();
    const response = { success: true, names: [...new Set(colleges.map((college) => college.name))].sort() };
    dropdownCache.set(cacheKey, response);
    return res.status(200).json(response);
  } catch (error) {
    const status = error.status || 500;
    return res.status(status).json({ success: false, message: status === 400 ? error.message : 'Unable to load colleges.' });
  }
};

exports.clearPredictorCaches = () => {
  predictionCache.clear();
  dropdownCache.clear();
};
