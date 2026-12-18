'use strict';

const express = require('express');
const admin = require('firebase-admin');
const LiveRequest = require('../models/LiveRequest');
const SavedExam = require('../models/SavedExam');
const SavedResult = require('../models/SavedResult');
const UserActivityDay = require('../models/UserActivityDay');
const { requireUserAuth } = require('../middleware/firebaseAuth');

const router = express.Router();

const isObjectId = (val) => /^[0-9a-fA-F]{24}$/.test(String(val || ''));

function getIstDateKey(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date); // YYYY-MM-DD
}

function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function computeStreaks(dateKeys = []) {
  if (!dateKeys.length) return { currentStreak: 0, longestStreak: 0 };
  const uniqueSorted = Array.from(new Set(dateKeys)).sort();
  const keySet = new Set(uniqueSorted);

  let longest = 1;
  let run = 1;
  for (let i = 1; i < uniqueSorted.length; i += 1) {
    if (shiftDateKey(uniqueSorted[i - 1], 1) === uniqueSorted[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const todayKey = getIstDateKey(new Date());
  const yesterdayKey = shiftDateKey(todayKey, -1);
  let cursor = keySet.has(todayKey) ? todayKey : keySet.has(yesterdayKey) ? yesterdayKey : null;
  let current = 0;

  while (cursor && keySet.has(cursor)) {
    current += 1;
    cursor = shiftDateKey(cursor, -1);
  }

  return { currentStreak: current, longestStreak: longest };
}

function buildUserFormsQuery(authUser = {}) {
  const uid = String(authUser.uid || '').trim();
  const email = String(authUser.email || '').trim().toLowerCase();
  const clauses = [];
  if (uid) {
    clauses.push({ firebaseUserId: uid }, { userId: uid });
  }
  if (email) {
    clauses.push({ userEmail: email });
  }
  return clauses.length ? { $or: clauses } : { _id: null };
}

function maskPhone(raw = '') {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length <= 4) return digits;
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function normalizeDocumentsList(docsObj = {}, vaultObj = {}) {
  const entries = [];
  const collect = (source, prefix) => {
    if (!source || typeof source !== 'object') return;
    if (Array.isArray(source)) {
      source.forEach((item, idx) => {
        if (!item) return;
        if (typeof item === 'string') {
          entries.push({ label: `${prefix} Document ${idx + 1}`, url: item });
        } else if (typeof item === 'object') {
          entries.push({
            label: item.label || item.name || item.type || `${prefix} Document ${idx + 1}`,
            url: item.url || item.uri || item.fileUrl || '',
            status: item.status || 'Uploaded',
          });
        }
      });
      return;
    }
    Object.entries(source).forEach(([k, v]) => {
      if (!v) return;
      if (typeof v === 'string') {
        entries.push({ label: k, url: v, status: 'Uploaded' });
      } else if (typeof v === 'object') {
        entries.push({
          label: v.label || k,
          url: v.url || v.uri || v.fileUrl || '',
          status: v.status || 'Uploaded',
        });
      }
    });
  };

  collect(docsObj, 'Submitted');
  collect(vaultObj, 'Vault');
  return entries;
}

function buildFormTimeline(form = {}) {
  const status = String(form.status || 'Searching');
  const isCancelledOrFailed = ['Cancelled', 'Failed'].includes(status);
  const reachedAssigned = ['Accepted', 'In Progress', 'Completed'].includes(status);
  const reachedInProgress = ['In Progress', 'Completed'].includes(status);
  const reachedCompleted = status === 'Completed';

  const steps = [
    {
      key: 'submitted',
      label: 'Request Submitted',
      completed: true,
      timestamp: form.createdAt || null,
    },
    {
      key: 'assigned',
      label: 'Expert Assigned',
      completed: reachedAssigned,
      timestamp: form.acceptedAt || null,
    },
    {
      key: 'in_progress',
      label: 'Form Filling In Progress',
      completed: reachedInProgress,
      timestamp: reachedInProgress ? form.updatedAt || null : null,
    },
    {
      key: isCancelledOrFailed ? 'closed' : 'completed',
      label: isCancelledOrFailed ? `Request ${status}` : 'Application Submitted',
      completed: reachedCompleted || isCancelledOrFailed,
      timestamp: isCancelledOrFailed ? form.cancelledAt || form.updatedAt : form.completedAt || null,
    },
  ];
  return steps;
}

function serializeFormItem(form = {}) {
  return {
    ...form,
    bookingCollection: 'LiveRequest',
    referenceId: form.applicationNumber || form.firebaseRequestId || String(form._id || ''),
    paymentDetails: {
      status: form.paymentStatus || (form.paymentAmount ? 'Paid' : 'Pending'),
      amount: form.paymentAmount || '',
    },
  };
}

router.use(requireUserAuth);

router.get('/stats', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const userId = String(req.user.uid);
    const formsQuery = buildUserFormsQuery(req.user);

    const [formsFilledCount, savedExamsCount, savedResultDocs, activityDays] = await Promise.all([
      LiveRequest.countDocuments(formsQuery),
      SavedExam.countDocuments({ userId }),
      SavedResult.find({ userId }).populate('resultId', 'status isPublished isArchived').lean(),
      UserActivityDay.find({ userId }).select('dateKey').lean(),
    ]);

    const activeSavedResults = savedResultDocs.filter(
      (doc) => doc.resultId && doc.resultId.isPublished && !doc.resultId.isArchived
    );
    const savedResultsCount = activeSavedResults.length;
    const savedResultsOutNowCount = activeSavedResults.filter(
      (doc) =>
        ['Out Now', 'Link Updated'].includes(doc.resultId.status) &&
        doc.lastSeenStatus !== doc.resultId.status
    ).length;

    const dateKeys = activityDays.map((a) => a.dateKey).sort();
    const { currentStreak, longestStreak } = computeStreaks(dateKeys);

    let memberSince = null;
    if (admin.apps?.length) {
      const fbUser = await admin.auth().getUser(userId).catch(() => null);
      if (fbUser?.metadata?.creationTime) {
        memberSince = new Date(fbUser.metadata.creationTime).toISOString();
      }
    }

    return res.status(200).json({
      success: true,
      formsFilledCount,
      savedExamsCount,
      savedResultsCount,
      savedResultsOutNowCount,
      daysActive: dateKeys.length,
      currentStreak,
      longestStreak,
      memberSince,
      lastSyncedAt: new Date().toISOString(),
      recentActiveDates: dateKeys.slice(-30),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load profile stats.' });
  }
});

router.get('/forms', async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));
    const status = String(req.query.status || '').trim();
    const search = String(req.query.search || '').trim();

    const baseQuery = buildUserFormsQuery(req.user);
    const filter = { ...baseQuery };

    if (status && status !== 'All') {
      filter.status = status;
    }
    if (search) {
      const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(safeSearch, 'i');
      filter.$and = [
        ...(filter.$and || []),
        { $or: [{ exam: rx }, { name: rx }, { applicationNumber: rx }, { firebaseRequestId: rx }] },
      ];
    }

    const skip = (page - 1) * limit;
    const [forms, total] = await Promise.all([
      LiveRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      LiveRequest.countDocuments(filter),
    ]);

    const items = forms.map(serializeFormItem);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return res.status(200).json({
      success: true,
      items,
      forms: items,
      total,
      page,
      limit,
      totalPages,
      hasMore: page < totalPages,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load filled forms.' });
  }
});

router.get('/forms/:formId', async (req, res) => {
  try {
    const { formId } = req.params;
    const ownership = buildUserFormsQuery(req.user);
    const idFilter = isObjectId(formId)
      ? { $or: [{ _id: formId }, { firebaseRequestId: formId }] }
      : { firebaseRequestId: formId };

    const form = await LiveRequest.findOne({ $and: [ownership, idFilter] }).lean();
    if (!form) {
      return res.status(404).json({ success: false, message: 'Form application not found.' });
    }

    const serialized = serializeFormItem(form);
    const detail = {
      ...serialized,
      timeline: buildFormTimeline(form),
      candidateSummary: {
        name: form.name || '',
        exam: form.exam || '',
        email: form.userEmail || '',
        phoneMasked: maskPhone(form.userPhone || form.mobile || ''),
      },
      documents: normalizeDocumentsList(form.documents, form.vaultDocuments),
      officialRemarks: form.officialRemarks || '',
      acknowledgementUrl: form.acknowledgementUrl || '',
    };

    return res.status(200).json({ success: true, data: detail, form: detail });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load form detail.' });
  }
});

router.get('/saved-exams', async (req, res) => {
  try {
    const userId = String(req.user.uid);
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));

    const saved = await SavedExam.find({ userId })
      .sort({ createdAt: -1 })
      .populate('examId')
      .lean();

    const validEntries = saved.filter((s) => s.examId);
    const total = validEntries.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const paged = validEntries.slice((page - 1) * limit, page * limit);

    const items = paged.map((s) => ({
      _id: s._id,
      examId: String(s.examId._id),
      createdAt: s.createdAt,
      exam: {
        ...s.examId,
        isSaved: true,
      },
    }));

    const exams = paged.map((s) => ({
      ...s.examId,
      savedAt: s.createdAt,
      isSaved: true,
    }));

    return res.status(200).json({
      success: true,
      items,
      exams,
      total,
      page,
      limit,
      totalPages,
      hasMore: page < totalPages,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load saved exams.' });
  }
});

router.get('/saved-results', async (req, res) => {
  try {
    const userId = String(req.user.uid);
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));
    const filterMode = String(req.query.filter || 'all').toLowerCase();

    const docs = await SavedResult.find({ userId })
      .sort({ createdAt: -1 })
      .populate('resultId')
      .lean();

    let entries = docs
      .filter((d) => d.resultId && d.resultId.isPublished && !d.resultId.isArchived)
      .map((d) => {
        const result = d.resultId;
        const hasUpdate =
          ['Out Now', 'Link Updated'].includes(result.status) &&
          d.lastSeenStatus !== result.status;
        return {
          _id: d._id,
          resultId: String(result._id),
          notifyOnOut: Boolean(d.notifyOnOut),
          lastSeenStatus: d.lastSeenStatus || '',
          hasUpdate,
          createdAt: d.createdAt,
          result: {
            ...result,
            isSaved: true,
          },
        };
      });

    if (filterMode === 'expected') {
      entries = entries.filter((entry) => entry.result.status === 'Expected');
    } else if (filterMode === 'outnow') {
      entries = entries.filter((entry) => ['Out Now', 'Link Updated'].includes(entry.result.status));
    }

    const total = entries.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const paged = entries.slice((page - 1) * limit, page * limit);

    const results = paged.map((entry) => ({
      ...entry.result,
      isSaved: true,
      notifyOnOut: entry.notifyOnOut,
      lastSeenStatus: entry.lastSeenStatus,
      hasUpdate: entry.hasUpdate,
      savedAt: entry.createdAt,
    }));

    return res.status(200).json({
      success: true,
      items: paged,
      results,
      total,
      page,
      limit,
      totalPages,
      hasMore: page < totalPages,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load saved results.' });
  }
});

router.post('/activity/ping', async (req, res) => {
  try {
    const userId = String(req.user.uid);
    const dateKey = getIstDateKey(new Date());
    const now = new Date();
    const platform = String(req.body?.platform || 'app').slice(0, 40);

    await UserActivityDay.findOneAndUpdate(
      { userId, dateKey },
      {
        $setOnInsert: { userId, dateKey, firstSeenAt: now },
        $set: { lastSeenAt: now, platform },
      },
      { upsert: true, returnDocument: 'after' }
    );

    const days = await UserActivityDay.find({ userId }).select('dateKey').lean();
    const { currentStreak, longestStreak } = computeStreaks(days.map((d) => d.dateKey));

    return res.status(200).json({
      success: true,
      dateKey,
      daysActive: days.length,
      currentStreak,
      longestStreak,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to record activity ping.' });
  }
});

router.get('/activity', async (req, res) => {
  try {
    const userId = String(req.user.uid);
    const limit = Math.min(90, Math.max(7, Number.parseInt(req.query.days || '30', 10) || 30));

    const allDays = await UserActivityDay.find({ userId }).select('dateKey').sort({ dateKey: 1 }).lean();
    const allKeys = allDays.map((d) => d.dateKey);
    const { currentStreak, longestStreak } = computeStreaks(allKeys);

    return res.status(200).json({
      success: true,
      activeDates: allKeys.slice(-limit),
      daysActive: allKeys.length,
      currentStreak,
      longestStreak,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load activity history.' });
  }
});

module.exports = router;
