'use strict';

const crypto = require('crypto');
const fs = require('fs');
const College = require('../models/College');
const { clearPredictorCaches } = require('./predictController');
const { BoundedTtlCache } = require('../middleware/securityMiddleware');
const {
  CATEGORIES,
  canonicalCollegeName,
  canonicalCourse,
  classifyUploadConflicts,
  detectIndianState,
  parseCollegePdfBuffer,
  planDatabaseDeduplication,
} = require('../utils/mccPdfParser');
const { isPdfBuffer } = require('../utils/fileSignature');

const IS_PROD = process.env.NODE_ENV === 'production';
const isObjectId = (v) => /^[0-9a-fA-F]{24}$/.test(String(v || ''));
const escapeRegex = (v) => String(v || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sanitizeStr = (v, max = 220) =>
  String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// Bounded session store for 2-step PDF conflict review (30 min TTL, max 12 sessions)
const pendingUploadCache = new BoundedTtlCache({ ttlMs: 30 * 60 * 1000, maxEntries: 12 });

function pickCollegeFields(body = {}) {
  const out = {};
  if (body.name !== undefined) out.name = sanitizeStr(body.name, 220);
  if (body.course !== undefined) out.course = canonicalCourse(sanitizeStr(body.course, 100));
  if (body.exam !== undefined) out.exam = sanitizeStr(body.exam, 40);
  if (body.state !== undefined) out.state = sanitizeStr(body.state, 100);
  if (body.cutoffs && typeof body.cutoffs === 'object' && !Array.isArray(body.cutoffs)) {
    const cutoffs = {};
    for (const cat of CATEGORIES) {
      if (body.cutoffs[cat] !== undefined) {
        const num = Number(body.cutoffs[cat]);
        if (Number.isFinite(num) && num >= 0 && num <= 10_000_000) {
          cutoffs[cat] = Math.round(num * 100) / 100;
        }
      }
    }
    if (Object.keys(cutoffs).length) out.cutoffs = cutoffs;
  }
  return out;
}

// RAM Cache for instant admin reads
let cachedColleges = null;

const refreshCache = async () => {
  try {
    clearPredictorCaches();
    console.log('Refreshing Server RAM Cache from MongoDB...');
    const allData = await College.find({}).lean();
    cachedColleges = allData.map((doc) => ({ id: doc._id.toString(), ...doc }));
    console.log(`Cache Ready! Total Colleges Loaded: ${cachedColleges.length}`);
    return true;
  } catch (error) {
    console.error('Cache Refresh Failed:', error);
    return false;
  }
};

function cleanupTempFile(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

/**
 * Helper: Execute chunked conflict resolution commit on MongoDB.
 */
async function executeUploadCommit({ conflicts, newColleges, allColleges, exam, resolutionMode }) {
  const MAX_BATCH = 500;
  let insertedCount = 0;
  let updatedCount = 0;
  let replacedCount = 0;
  let skippedCount = 0;

  if (resolutionMode === 'allow_duplicates') {
    for (let i = 0; i < allColleges.length; i += MAX_BATCH) {
      const chunk = allColleges.slice(i, i + MAX_BATCH);
      const docsToInsert = chunk.map((col) => ({
        name: col.name,
        course: col.course,
        exam: col.exam || exam || 'NEET',
        state: col.state || 'India',
        cutoffs: col.cutoffs,
      }));
      await College.insertMany(docsToInsert, { ordered: false });
      insertedCount += docsToInsert.length;
    }
    await refreshCache();
    return { insertedCount, updatedCount, replacedCount, skippedCount };
  }

  // Insert brand-new colleges for merge_higher, replace, and keep_existing
  if (newColleges.length > 0) {
    for (let i = 0; i < newColleges.length; i += MAX_BATCH) {
      const chunk = newColleges.slice(i, i + MAX_BATCH).map((col) => ({
        name: col.name,
        course: col.course,
        exam: col.exam || exam || 'NEET',
        state: col.state || 'India',
        cutoffs: col.cutoffs,
      }));
      await College.insertMany(chunk, { ordered: false });
      insertedCount += chunk.length;
    }
  }

  if (resolutionMode === 'keep_existing') {
    skippedCount = conflicts.length;
    await refreshCache();
    return { insertedCount, updatedCount, replacedCount, skippedCount };
  }

  if (conflicts.length > 0) {
    for (let i = 0; i < conflicts.length; i += MAX_BATCH) {
      const chunk = conflicts.slice(i, i + MAX_BATCH);
      const bulkOps = [];

      for (const pair of chunk) {
        const { existing, incoming } = pair;
        if (!existing?.id || !isObjectId(existing.id)) continue;

        if (resolutionMode === 'replace') {
          bulkOps.push({
            updateOne: {
              filter: { _id: existing.id },
              update: {
                $set: {
                  name: incoming.name,
                  course: incoming.course,
                  exam: incoming.exam || existing.exam || exam || 'NEET',
                  state: incoming.state !== 'India' ? incoming.state : existing.state || 'India',
                  cutoffs: incoming.cutoffs,
                },
              },
            },
          });
          replacedCount++;
        } else {
          // Default: merge_higher (no duplicate, preserve wider/non-zero cutoff + fill missing state)
          const mergedCutoffs = {};
          let changed = false;
          for (const cat of CATEGORIES) {
            const oldVal = Number(existing.cutoffs?.[cat] || 0);
            const newVal = Number(incoming.cutoffs?.[cat] || 0);
            let merged = oldVal;
            if (newVal > 0) {
              if ((existing.exam || exam) === '12th') {
                merged = oldVal === 0 ? newVal : Math.min(oldVal, newVal);
              } else {
                merged = Math.max(oldVal, newVal);
              }
            }
            mergedCutoffs[cat] = merged;
            if (merged !== oldVal) changed = true;
          }

          const resolvedState =
            existing.state && existing.state !== 'India'
              ? existing.state
              : incoming.state || 'India';
          if (resolvedState !== existing.state) changed = true;

          if (changed) {
            bulkOps.push({
              updateOne: {
                filter: { _id: existing.id },
                update: {
                  $set: {
                    state: resolvedState,
                    cutoffs: mergedCutoffs,
                  },
                },
              },
            });
            updatedCount++;
          } else {
            skippedCount++;
          }
        }
      }

      if (bulkOps.length > 0) {
        await College.bulkWrite(bulkOps, { ordered: false });
      }
    }
  }

  await refreshCache();
  return { insertedCount, updatedCount, replacedCount, skippedCount };
}

// 1A. Step-1 PDF Upload Preview & Conflict Detection (NO blind overwrite!)
exports.uploadPdfPreview = async (req, res) => {
  const filePath = req.file?.path;
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Please select a PDF file to upload.' });
    }

    const exam = sanitizeStr(req.body?.exam || 'NEET', 40) || 'NEET';
    let dataBuffer = await fs.promises.readFile(filePath);
    if (!isPdfBuffer(dataBuffer)) {
      dataBuffer = null;
      return res.status(400).json({
        success: false,
        error: 'Uploaded file is not a valid PDF document (invalid %PDF signature).',
      });
    }
    const parsed = await parseCollegePdfBuffer(dataBuffer, { exam });
    dataBuffer = null;

    if (!parsed.colleges || parsed.colleges.length === 0) {
      return res.status(400).json({
        success: false,
        error:
          'No valid college allotment or cutoff rows found inside this PDF. Ensure it is an MCC NEET allotment result PDF or structured college cutoff table.',
      });
    }

    const existingDocs = await College.find({}).lean();
    const classified = classifyUploadConflicts(parsed.colleges, existingDocs);

    const parseId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    pendingUploadCache.set(parseId, {
      parseId,
      exam,
      fileName: sanitizeStr(req.file.originalname || 'uploaded.pdf', 160),
      allColleges: parsed.colleges,
      newColleges: classified.newColleges,
      conflicts: classified.conflicts,
      createdAt: Date.now(),
    });

    return res.status(200).json({
      success: true,
      parseId,
      fileName: sanitizeStr(req.file.originalname || 'uploaded.pdf', 160),
      exam,
      detectedFormat: parsed.detectedFormat,
      stats: {
        totalPages: parsed.totalPages,
        matchedRows: parsed.matchedRows,
        uniqueExtracted: parsed.colleges.length,
        newCount: classified.newColleges.length,
        conflictCount: classified.conflicts.length,
        exactSameCount: classified.exactSameCount,
        valueChangedCount: classified.valueChangedCount,
        courseBreakdown: parsed.courseBreakdown,
        categoryCounts: parsed.categoryCounts,
      },
      hasConflicts: classified.conflicts.length > 0,
      conflicts: classified.conflicts.slice(0, 250).map((c) => ({
        hasDiff: c.hasDiff,
        incoming: c.incoming,
        existing: c.existing,
      })),
      newSamples: classified.newColleges.slice(0, 40),
    });
  } catch (error) {
    console.error('PDF Preview Error:', error?.message || error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to analyze uploaded PDF.' : error.message,
    });
  } finally {
    cleanupTempFile(filePath);
  }
};

// 1B. Step-2 Commit Uploaded PDF with Chosen Conflict Resolution Mode
exports.uploadPdfCommit = async (req, res) => {
  try {
    const parseId = sanitizeStr(req.body?.parseId, 80);
    const resolutionMode = sanitizeStr(req.body?.resolutionMode || 'merge_higher', 40);

    if (!parseId) {
      return res.status(400).json({ success: false, error: 'Missing upload session ID (parseId).' });
    }

    if (resolutionMode === 'cancel') {
      pendingUploadCache.del?.(parseId);
      return res.status(200).json({ success: true, cancelled: true, message: 'Upload discarded.' });
    }

    const allowedModes = new Set(['merge_higher', 'replace', 'keep_existing', 'allow_duplicates']);
    if (!allowedModes.has(resolutionMode)) {
      return res.status(400).json({ success: false, error: 'Invalid conflict resolution mode.' });
    }

    const session = pendingUploadCache.get(parseId);
    if (!session) {
      return res.status(410).json({
        success: false,
        error: 'Upload preview session expired. Please upload the PDF again.',
      });
    }

    const outcome = await executeUploadCommit({
      conflicts: session.conflicts,
      newColleges: session.newColleges,
      allColleges: session.allColleges,
      exam: session.exam,
      resolutionMode,
    });

    pendingUploadCache.del?.(parseId);

    const modeLabels = {
      merge_higher: 'Smart Merged (Wider cutoffs preserved, zero duplicates)',
      replace: 'Replaced Existing & Added New',
      keep_existing: 'Kept Existing Data Unchanged & Added New Only',
      allow_duplicates: 'Imported All Rows Including Duplicates',
    };

    return res.status(200).json({
      success: true,
      resolutionMode,
      ...outcome,
      totalInDb: cachedColleges ? cachedColleges.length : null,
      message: `${modeLabels[resolutionMode]} — Added: ${outcome.insertedCount}, Updated: ${outcome.updatedCount}, Replaced: ${outcome.replacedCount}, Kept Unchanged: ${outcome.skippedCount}.`,
    });
  } catch (error) {
    console.error('PDF Commit Error:', error?.message || error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to commit PDF records to MongoDB.' : error.message,
    });
  }
};

// Legacy direct upload endpoint (kept backward compatible, now uses enhanced parser + safe merge)
exports.uploadAndParsePDF = async (req, res) => {
  const filePath = req.file?.path;
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    let dataBuffer = await fs.promises.readFile(filePath);
    if (!isPdfBuffer(dataBuffer)) {
      dataBuffer = null;
      return res.status(400).json({ error: 'Uploaded file is not a valid PDF document (invalid %PDF signature).' });
    }
    const parsed = await parseCollegePdfBuffer(dataBuffer, { exam: 'NEET' });
    dataBuffer = null;

    if (!parsed.colleges || parsed.colleges.length === 0) {
      return res.status(400).json({ error: 'No valid data extracted. Check PDF format.' });
    }

    const existingDocs = await College.find({}).lean();
    const classified = classifyUploadConflicts(parsed.colleges, existingDocs);
    const outcome = await executeUploadCommit({
      conflicts: classified.conflicts,
      newColleges: classified.newColleges,
      allColleges: parsed.colleges,
      exam: 'NEET',
      resolutionMode: 'merge_higher',
    });

    return res.status(200).json({
      success: true,
      message: `Extracted ${parsed.colleges.length} colleges from ${parsed.matchedRows} rows. Added: ${outcome.insertedCount}, Updated: ${outcome.updatedCount}.`,
      sampleData: parsed.colleges.slice(0, 3),
      ...outcome,
    });
  } catch (error) {
    console.error('PDF Upload Error:', error?.message || error);
    if (!res.headersSent) {
      return res.status(500).json({ error: IS_PROD ? 'Failed to process PDF.' : error.message });
    }
  } finally {
    cleanupTempFile(filePath);
  }
};

// 2. ADMIN SEARCH API (O(N) Filtering on RAM Cache)
exports.getAdminData = async (req, res) => {
  try {
    if (!cachedColleges) await refreshCache();
    if (!cachedColleges) {
      return res.status(503).json({
        success: false,
        error: 'MongoDB connection is not ready yet. Please retry in a few seconds.',
      });
    }

    const { search, filter, state, district, exam } = req.query;
    let results = cachedColleges;

    if (exam && exam !== 'All') {
      results = results.filter((c) => c.exam === exam);
    }
    if (filter && filter !== 'All') {
      if (filter === 'AIIMS') {
        results = results.filter((c) => c.name && c.name.toUpperCase().includes('AIIMS'));
      } else {
        results = results.filter((c) => c.course === filter);
      }
    }
    if (state && state !== 'All India (Any State)') {
      results = results.filter((c) => c.state && c.state.toLowerCase() === state.toLowerCase());
    }
    if (district && district !== 'All Districts') {
      results = results.filter(
        (c) => c.name && c.name.toLowerCase().includes(district.toLowerCase())
      );
    }
    if (search) {
      const s = search.toLowerCase();
      results = results.filter(
        (c) =>
          (c.name && c.name.toLowerCase().includes(s)) ||
          (c.state && c.state.toLowerCase().includes(s))
      );
    }

    return res.status(200).json({
      totalFound: results.length,
      colleges: results.slice(0, 300),
    });
  } catch (error) {
    console.error('Admin Search Error:', error);
    return res.status(500).json({ error: IS_PROD ? 'Failed to search colleges.' : error.message });
  }
};

// 2B. COMPLETE EXPORT ENDPOINT (NO 300-row cap — returns full DB for PDF Export!)
exports.exportColleges = async (req, res) => {
  try {
    if (!cachedColleges) await refreshCache();
    if (!cachedColleges) {
      return res.status(503).json({
        success: false,
        error: 'MongoDB connection is not ready yet.',
      });
    }

    const scope = sanitizeStr(req.query?.scope || 'all', 20);
    const exam = sanitizeStr(req.query?.exam || 'All', 40);
    const filter = sanitizeStr(req.query?.filter || 'All', 80);
    const search = sanitizeStr(req.query?.search || '', 120);

    let results = [...cachedColleges];

    if (scope === 'filtered') {
      if (exam && exam !== 'All') {
        results = results.filter((c) => c.exam === exam);
      }
      if (filter && filter !== 'All') {
        if (filter === 'AIIMS') {
          results = results.filter((c) => c.name && c.name.toUpperCase().includes('AIIMS'));
        } else {
          results = results.filter((c) => c.course === filter);
        }
      }
      if (search) {
        const s = search.toLowerCase();
        results = results.filter(
          (c) =>
            (c.name && c.name.toLowerCase().includes(s)) ||
            (c.state && c.state.toLowerCase().includes(s))
        );
      }
    }

    results.sort((a, b) => {
      const eCmp = String(a.exam || '').localeCompare(String(b.exam || ''));
      if (eCmp !== 0) return eCmp;
      const cCmp = String(a.course || '').localeCompare(String(b.course || ''));
      if (cCmp !== 0) return cCmp;
      const sCmp = String(a.state || '').localeCompare(String(b.state || ''));
      if (sCmp !== 0) return sCmp;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    return res.status(200).json({
      success: true,
      exportedAt: new Date().toISOString(),
      scope,
      totalCount: results.length,
      colleges: results,
    });
  } catch (error) {
    console.error('Export Colleges Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to export database.' : error.message,
    });
  }
};

exports.clearCache = async (req, res) => {
  await refreshCache();
  res.status(200).json({ message: 'Cache Cleared & Refreshed from Database!' });
};

// 3. SINGLE DELETE
exports.deleteCollege = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return res.status(400).json({ error: 'Invalid college ID.' });
    const deleted = await College.findByIdAndDelete(id);
    if (!deleted) return res.status(404).json({ error: 'College not found.' });
    await refreshCache();
    return res.status(200).json({ message: 'College deleted successfully!' });
  } catch (error) {
    console.error('Delete Error:', error);
    return res.status(500).json({ error: IS_PROD ? 'Failed to delete college.' : error.message });
  }
};

// 4. BULK DELETE
exports.bulkDeleteColleges = async (req, res) => {
  try {
    const exam = sanitizeStr(req.body?.exam, 40);
    const search = sanitizeStr(req.body?.search, 120);
    const filter = sanitizeStr(req.body?.filter, 80);
    const query = {};

    if (exam && exam !== 'All') query.exam = exam;
    if (search) {
      const safeSearch = escapeRegex(search);
      query.$or = [
        { name: { $regex: safeSearch, $options: 'i' } },
        { state: { $regex: safeSearch, $options: 'i' } },
      ];
    }
    if (filter && filter !== 'All') {
      if (filter === 'AIIMS') query.name = { $regex: 'AIIMS', $options: 'i' };
      else query.course = filter;
    }

    const result = await College.deleteMany(query);
    await refreshCache();

    return res.status(200).json({
      message: `Successfully deleted ${result.deletedCount} records!`,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    console.error('Bulk Delete Error:', error);
    return res.status(500).json({ error: IS_PROD ? 'Bulk delete failed.' : error.message });
  }
};

// 5. ENHANCED SMART DUPLICATE CLEANER (Dry-Run Preview + Safe Cutoff-Preserving Merge)
exports.cleanDuplicates = async (req, res) => {
  try {
    const dryRun = req.body?.dryRun === true;
    const allDocs = await College.find({}).lean();
    const plan = planDatabaseDeduplication(allDocs);

    if (dryRun || plan.redundantCount === 0) {
      return res.status(200).json({
        success: true,
        dryRun,
        totalScanned: plan.totalScanned,
        duplicateGroupsCount: plan.duplicateGroupsCount,
        redundantCount: plan.redundantCount,
        mergedCount: 0,
        deletedCount: 0,
        sampleGroups: plan.sampleGroups,
        message:
          plan.redundantCount === 0
            ? `Database is clean! Scanned ${plan.totalScanned} records with 0 duplicates found.`
            : `Found ${plan.redundantCount} duplicate records across ${plan.duplicateGroupsCount} colleges ready to merge safely.`,
      });
    }

    const MAX_BATCH = 500;
    for (let i = 0; i < plan.updates.length; i += MAX_BATCH) {
      const chunk = plan.updates.slice(i, i + MAX_BATCH);
      const ops = chunk.map((u) => ({
        updateOne: {
          filter: { _id: u.id },
          update: {
            $set: {
              name: u.name,
              course: u.course,
              state: u.state,
              cutoffs: u.cutoffs,
            },
          },
        },
      }));
      await College.bulkWrite(ops, { ordered: false });
    }

    let deletedCount = 0;
    for (let i = 0; i < plan.deleteIds.length; i += MAX_BATCH) {
      const idChunk = plan.deleteIds.slice(i, i + MAX_BATCH);
      const delRes = await College.deleteMany({ _id: { $in: idChunk } });
      deletedCount += Number(delRes?.deletedCount || idChunk.length);
    }

    await refreshCache();

    return res.status(200).json({
      success: true,
      dryRun: false,
      totalScanned: plan.totalScanned,
      duplicateGroupsCount: plan.duplicateGroupsCount,
      redundantCount: plan.redundantCount,
      mergedCount: plan.updates.length,
      deletedCount,
      totalRemaining: cachedColleges ? cachedColleges.length : plan.totalScanned - deletedCount,
      sampleGroups: plan.sampleGroups,
      message: `Cleaned ${deletedCount} duplicate entries across ${plan.duplicateGroupsCount} colleges while merging & preserving all best cutoffs!`,
    });
  } catch (error) {
    console.error('Clean Duplicates Error:', error);
    return res.status(500).json({
      success: false,
      error: IS_PROD ? 'Failed to clean duplicates.' : error.message,
    });
  }
};

// 6. ADD SINGLE COLLEGE
exports.addCollege = async (req, res) => {
  try {
    const fields = pickCollegeFields(req.body);
    if (!fields.name) return res.status(400).json({ error: 'College name is required.' });
    const resolvedState =
      fields.state && fields.state !== 'India'
        ? fields.state
        : detectIndianState(fields.name);
    const newCollege = new College({
      ...fields,
      state: resolvedState,
      exam: fields.exam || 'NEET',
    });
    await newCollege.save();
    await refreshCache();

    return res.status(201).json({ message: 'College added successfully!', college: newCollege });
  } catch (error) {
    console.error('Add College Error:', error);
    return res.status(500).json({ error: IS_PROD ? 'Failed to add college.' : error.message });
  }
};

// 7. EDIT EXISTING COLLEGE
exports.editCollege = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return res.status(400).json({ error: 'Invalid college ID.' });
    const fields = pickCollegeFields(req.body);
    if (Object.keys(fields).length === 0) {
      return res.status(400).json({ error: 'No valid college fields provided.' });
    }
    const updatedCollege = await College.findByIdAndUpdate(
      id,
      { $set: fields },
      { returnDocument: 'after', runValidators: true }
    );
    if (!updatedCollege) return res.status(404).json({ error: 'College not found.' });
    await refreshCache();

    return res.status(200).json({ message: 'College updated successfully!', college: updatedCollege });
  } catch (error) {
    console.error('Edit College Error:', error);
    return res.status(500).json({ error: IS_PROD ? 'Failed to update college.' : error.message });
  }
};

// 8. BULK ADD COLLEGES VIA CSV/EXCEL (Duplicate-safe canonical matching)
exports.bulkAddColleges = async (req, res) => {
  try {
    const { exam, colleges } = req.body;
    const targetExam = sanitizeStr(exam || 'NEET', 40) || 'NEET';

    if (!colleges || !Array.isArray(colleges) || colleges.length === 0) {
      return res.status(400).json({ error: 'Invalid data format or empty list.' });
    }

    const existingDocs = await College.find({ exam: targetExam }).lean();
    const existingBySig = new Map();
    for (const d of existingDocs) {
      existingBySig.set(`${canonicalCollegeName(d.name)}::${canonicalCourse(d.course).toLowerCase()}`, d);
    }

    const bulkOps = [];
    for (const col of colleges) {
      const cleanName = sanitizeStr(col.name, 220);
      if (!cleanName) continue;
      const cleanCourse = canonicalCourse(sanitizeStr(col.course || 'B.Sc', 100));
      const sig = `${canonicalCollegeName(cleanName)}::${cleanCourse.toLowerCase()}`;
      const matchDoc = existingBySig.get(sig);

      const cutoffsUpdate = {};
      for (const cat of CATEGORIES) {
        const num = Number(col.cutoffs?.[cat] || 0);
        if (Number.isFinite(num) && num > 0) {
          cutoffsUpdate[`cutoffs.${cat}`] = Math.round(num * 100) / 100;
        }
      }

      const stateVal =
        col.state && sanitizeStr(col.state, 100) !== 'India'
          ? sanitizeStr(col.state, 100)
          : detectIndianState(cleanName);

      if (matchDoc) {
        bulkOps.push({
          updateOne: {
            filter: { _id: matchDoc._id },
            update: {
              $set: {
                ...cutoffsUpdate,
                ...(stateVal !== 'India' ? { state: stateVal } : {}),
              },
            },
          },
        });
      } else {
        bulkOps.push({
          updateOne: {
            filter: { name: cleanName, course: cleanCourse, exam: targetExam },
            update: {
              $set: cutoffsUpdate,
              $setOnInsert: { state: stateVal },
            },
            upsert: true,
          },
        });
      }
    }

    if (bulkOps.length > 0) {
      await College.bulkWrite(bulkOps, { ordered: false });
    }
    await refreshCache();

    return res.status(200).json({
      message: `Successfully Imported & Merged ${colleges.length} Colleges!`,
    });
  } catch (error) {
    console.error('Bulk Add Error:', error);
    return res.status(500).json({ error: IS_PROD ? 'Bulk import failed.' : error.message });
  }
};
