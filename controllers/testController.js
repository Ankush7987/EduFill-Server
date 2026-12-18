'use strict';

const Question = require('../models/Question');
const { BoundedTtlCache } = require('../middleware/securityMiddleware');

// Bounded TTL cache prevents DB crash and cache-flood memory exhaustion
const testCache = new BoundedTtlCache({ ttlMs: 60 * 60 * 1000, maxEntries: 200 });

exports.getMockTest = async (req, res) => {
  try {
    const subject = typeof req.query?.subject === 'string' ? req.query.subject.trim().slice(0, 60) : 'All';
    const rawYear = typeof req.query?.year === 'string' ? req.query.year.trim() : 'All';
    const parsedLimit = Math.min(180, Math.max(1, Number.parseInt(String(req.query?.limit || '10'), 10) || 10));

    const cacheKey = `${subject || 'All'}-${rawYear || 'All'}-${parsedLimit}`;
    const cached = testCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const query = { exam: 'NEET' };

    if (subject && subject !== 'All') query.subject = subject;
    if (rawYear && rawYear !== 'All') {
      const yr = Number.parseInt(rawYear, 10);
      if (!Number.isInteger(yr) || yr < 1990 || yr > 2100) {
        return res.status(400).json({ success: false, message: 'Invalid year parameter.' });
      }
      query.year = yr;
    }

    const questions = await Question.aggregate([
      { $match: query },
      { $sample: { size: parsedLimit } },
      { $project: { _id: 0, __v: 0, createdAt: 0, updatedAt: 0 } },
    ]);

    const response = { success: true, count: questions.length, questions };
    testCache.set(cacheKey, response);

    return res.status(200).json(response);
  } catch (error) {
    console.error('Test Generation Error:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Server Error' });
  }
};
