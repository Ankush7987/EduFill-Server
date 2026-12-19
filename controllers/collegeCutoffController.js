'use strict';

const CollegeCutoff = require('../models/CollegeCutoff');
const { clearPredictorCaches } = require('./predictController');
const {
  sanitizeStr,
  validateCollegeCutoffRecord,
} = require('../utils/collegeCutoffAnalytics');

const IS_PROD = process.env.NODE_ENV === 'production';
const isObjectId = (v) => /^[0-9a-fA-F]{24}$/.test(String(v || ''));

/**
 * GET /api/colleges/cutoffs
 * Clean structured listing & search of 5-year CollegeCutoff documents for Admin Panel.
 */
exports.getCutoffsAdmin = async (req, res) => {
  try {
    const search = sanitizeStr(req.query?.search || '', 120);
    const examName = sanitizeStr(req.query?.examName || 'All', 40);
    const state = sanitizeStr(req.query?.state || 'All', 120);
    const trend = sanitizeStr(req.query?.trend || 'All', 20).toUpperCase();
    const limit = Math.min(1000, Math.max(50, Number(req.query?.limit) || 750));

    const query = {};
    if (examName && examName !== 'All') {
      query.examName = new RegExp(`^${examName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    }
    if (state && state !== 'All') {
      query.state = new RegExp(`^${state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    }
    if (trend && trend !== 'ALL') {
      query.trend = trend;
    }
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { collegeName: { $regex: safe, $options: 'i' } },
        { state: { $regex: safe, $options: 'i' } },
        { district: { $regex: safe, $options: 'i' } },
        { city: { $regex: safe, $options: 'i' } },
        { examName: { $regex: safe, $options: 'i' } },
      ];
    }

    const docs = await CollegeCutoff.find(query)
      .sort({ examName: 1, 'averageCutoff.rank': 1, collegeName: 1 })
      .limit(limit)
      .lean();

    const colleges = docs.map((d) => ({
      id: String(d._id),
      collegeName: d.collegeName,
      state: d.state || '',
      district: d.district || '',
      city: d.city || '',
      examName: d.examName || 'NEET',
      officialWebsiteUrl: d.officialWebsiteUrl || '',
      yearlyCutoffs: Array.isArray(d.yearlyCutoffs) ? d.yearlyCutoffs : [],
      averageCutoff: d.averageCutoff || { rank: 0, marks: 0 },
      trend: d.trend || 'STABLE',
      updatedAt: d.updatedAt || null,
    }));

    return res.status(200).json({
      success: true,
      totalFound: colleges.length,
      colleges,
    });
  } catch (error) {
    console.error('Get Cutoffs Admin Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to load college cutoffs.' : error.message,
    });
  }
};

/**
 * POST /api/colleges/bulk-json
 * Validates uploaded JSON array, auto-computes 5-year averages & trends,
 * and upserts via bulkWrite on normalizedKey to prevent duplicates.
 */
exports.bulkJsonUpload = async (req, res) => {
  try {
    const rawList = Array.isArray(req.body) ? req.body : req.body?.colleges;
    if (!Array.isArray(rawList) || rawList.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'JSON payload must be a non-empty array of colleges.',
      });
    }

    const validRecords = [];
    const allErrors = [];

    for (let i = 0; i < rawList.length; i++) {
      const check = validateCollegeCutoffRecord(rawList[i], i);
      if (!check.valid) {
        allErrors.push(...check.errors);
      } else {
        validRecords.push(check.record);
      }
    }

    if (allErrors.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Validation failed for ${allErrors.length} item(s). Check required fields and http/https URLs.`,
        errors: allErrors.slice(0, 20),
      });
    }

    // Deduplicate intra-payload entries by normalizedKey before bulkWrite
    const uniqueByKey = new Map();
    for (const rec of validRecords) {
      uniqueByKey.set(rec.normalizedKey, rec);
    }
    const dedupedList = Array.from(uniqueByKey.values());

    const MAX_BATCH = 400;
    let upsertedCount = 0;
    let modifiedCount = 0;
    let matchedCount = 0;

    for (let i = 0; i < dedupedList.length; i += MAX_BATCH) {
      const chunk = dedupedList.slice(i, i + MAX_BATCH);
      const ops = chunk.map((rec) => ({
        updateOne: {
          filter: { normalizedKey: rec.normalizedKey },
          update: {
            $set: {
              collegeName: rec.collegeName,
              state: rec.state || '',
              district: rec.district,
              city: rec.city,
              examName: rec.examName,
              officialWebsiteUrl: rec.officialWebsiteUrl,
              yearlyCutoffs: rec.yearlyCutoffs,
              averageCutoff: rec.averageCutoff,
              trend: rec.trend,
              normalizedKey: rec.normalizedKey,
            },
          },
          upsert: true,
        },
      }));

      const bwRes = await CollegeCutoff.bulkWrite(ops, { ordered: false });
      upsertedCount += Number(bwRes?.upsertedCount || 0);
      modifiedCount += Number(bwRes?.modifiedCount || 0);
      matchedCount += Number(bwRes?.matchedCount || 0);
    }

    clearPredictorCaches();

    return res.status(200).json({
      success: true,
      totalProcessed: dedupedList.length,
      insertedCount: upsertedCount,
      updatedCount: matchedCount,
      modifiedCount,
      message: `Successfully processed ${dedupedList.length} colleges (Added: ${upsertedCount}, Updated: ${matchedCount}).`,
    });
  } catch (error) {
    console.error('Bulk JSON Upload Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to process JSON upload.' : error.message,
    });
  }
};

/**
 * POST /api/colleges/cutoffs
 */
exports.createCollegeCutoff = async (req, res) => {
  try {
    const check = validateCollegeCutoffRecord(req.body, 0);
    if (!check.valid) {
      return res.status(400).json({
        success: false,
        error: check.errors[0] || 'Invalid college cutoff data.',
        errors: check.errors,
      });
    }

    const updated = await CollegeCutoff.findOneAndUpdate(
      { normalizedKey: check.record.normalizedKey },
      { $set: check.record },
      { upsert: true, returnDocument: 'after', runValidators: true }
    ).lean();

    clearPredictorCaches();

    return res.status(201).json({
      success: true,
      message: 'College cutoff record saved with calculated 5-year average & trend.',
      college: { id: String(updated._id), ...updated },
    });
  } catch (error) {
    console.error('Create CollegeCutoff Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to save college cutoff record.' : error.message,
    });
  }
};

/**
 * PUT /api/colleges/cutoffs/:id
 * Saves edited college details + 2022-2026 cutoffs and auto-recalculates averageCutoff & trend.
 */
exports.updateCollegeCutoff = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid college ID.' });
    }

    const check = validateCollegeCutoffRecord(req.body, 0);
    if (!check.valid) {
      return res.status(400).json({
        success: false,
        error: check.errors[0] || 'Invalid college cutoff data.',
        errors: check.errors,
      });
    }

    const updated = await CollegeCutoff.findByIdAndUpdate(
      id,
      { $set: check.record },
      { returnDocument: 'after', runValidators: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ success: false, error: 'College record not found.' });
    }

    clearPredictorCaches();

    return res.status(200).json({
      success: true,
      message: 'College cutoff updated & 5-year average/trend recalculated!',
      college: {
        id: String(updated._id),
        collegeName: updated.collegeName,
        state: updated.state || '',
        district: updated.district,
        city: updated.city,
        examName: updated.examName,
        officialWebsiteUrl: updated.officialWebsiteUrl,
        yearlyCutoffs: updated.yearlyCutoffs,
        averageCutoff: updated.averageCutoff,
        trend: updated.trend,
      },
    });
  } catch (error) {
    console.error('Update CollegeCutoff Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to update college cutoff.' : error.message,
    });
  }
};

/**
 * DELETE /api/colleges/cutoffs/:id
 */
exports.deleteCollegeCutoff = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid college ID.' });
    }

    const deleted = await CollegeCutoff.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'College record not found.' });
    }

    clearPredictorCaches();

    return res.status(200).json({
      success: true,
      message: 'College deleted successfully!',
    });
  } catch (error) {
    console.error('Delete CollegeCutoff Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to delete college.' : error.message,
    });
  }
};
