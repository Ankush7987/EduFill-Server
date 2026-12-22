'use strict';

const express = require('express');
const admin = require('firebase-admin');
const rateLimit = require('express-rate-limit');
const LiveRequest = require('../models/LiveRequest');
const Payment = require('../models/Payment');
const RegisteredPhone = require('../models/RegisteredPhone');
const SavedExam = require('../models/SavedExam');
const SavedResult = require('../models/SavedResult');
const UserActivityDay = require('../models/UserActivityDay');
const { requireUserAuth } = require('../middleware/firebaseAuth');
const { verifyAdminAccess } = require('../middleware/adminAuth');

const router = express.Router();

const deletionRequestLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many account deletion requests from this IP. Please try again later.',
  },
});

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

function toIsoTimestamp(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  if (typeof val === 'number') {
    return new Date(val).toISOString();
  }
  if (typeof val.toDate === 'function') {
    return val.toDate().toISOString();
  }
  if (typeof val._seconds === 'number') {
    return new Date(val._seconds * 1000).toISOString();
  }
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  return null;
}

function formatEducationLabel(data = {}) {
  if (typeof data.qualification === 'string' && data.qualification.trim()) {
    return data.qualification.trim();
  }
  const edu = data.education;
  if (edu && typeof edu === 'object') {
    const parts = [edu.qualification, edu.stream, edu.targetExam, edu.board, edu.institute, edu.year]
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
    if (parts.length > 0) return parts.join(' • ');
  }
  return '';
}

function resolveUserPlatform({ userDoc = {}, mobileDoc = {}, activityPlatforms = [] } = {}) {
  const tokens = new Set();
  const addPlatformToken = (raw) => {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean || clean === 'unknown') return;
    if (clean === 'android' || clean === 'ios' || clean === 'app' || clean === 'mobile') {
      tokens.add(clean === 'ios' ? 'ios' : clean === 'android' ? 'android' : 'app');
    } else if (clean === 'web') {
      tokens.add('web');
    }
  };

  addPlatformToken(userDoc.platform);
  addPlatformToken(mobileDoc.platform);
  activityPlatforms.forEach(addPlatformToken);

  if (Object.keys(mobileDoc).length > 0 && !tokens.has('android') && !tokens.has('ios')) {
    tokens.add('app');
  }
  if (Object.keys(userDoc).length > 0 && !tokens.has('web') && userDoc.signupMethod) {
    if (!mobileDoc || Object.keys(mobileDoc).length === 0) tokens.add('web');
  }

  const hasApp = tokens.has('android') || tokens.has('ios') || tokens.has('app');
  const hasWeb = tokens.has('web');
  const sourceType = hasApp && hasWeb ? 'both' : hasApp ? 'app' : hasWeb ? 'web' : 'unknown';

  return {
    sourceType,
    devices: Array.from(tokens),
  };
}

async function mirrorActivityToFirestore(uid, patch = {}) {
  if (!uid || !admin.apps?.length || process.env.NODE_ENV === 'test') return;
  try {
    const db = admin.firestore();
    const safePatch = {
      uid: String(uid),
      ...patch,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    const usersRef = db.collection('Users').doc(String(uid));
    const lowerRef = db.collection('users').doc(String(uid));
    const [usersSnap, lowerSnap] = await Promise.all([
      usersRef.get().catch(() => null),
      lowerRef.get().catch(() => null),
    ]);

    const writes = [];
    // If mobile user only exists in lowercase `users`, copy basic profile + stats into `Users`
    if (usersSnap?.exists) {
      writes.push(usersRef.set(safePatch, { merge: true }));
    } else if (lowerSnap?.exists) {
      const lowerData = lowerSnap.data() || {};
      const resolvedName =
        lowerData.fullName ||
        lowerData.name ||
        [lowerData.firstName, lowerData.lastName].filter(Boolean).join(' ').trim();
      writes.push(
        usersRef.set(
          {
            ...(resolvedName ? { fullName: resolvedName, name: resolvedName } : {}),
            ...(lowerData.email ? { email: lowerData.email } : {}),
            ...(lowerData.phone ? { phone: lowerData.phone } : {}),
            ...(formatEducationLabel(lowerData)
              ? { qualification: formatEducationLabel(lowerData) }
              : {}),
            ...(lowerData.authProvider ? { signupMethod: lowerData.authProvider } : {}),
            role: lowerData.role || 'student',
            ...safePatch,
          },
          { merge: true }
        )
      );
    }

    if (lowerSnap?.exists) {
      writes.push(lowerRef.set(safePatch, { merge: true }));
    }

    if (writes.length > 0) {
      await Promise.allSettled(writes);
    }
  } catch {
    // Non-blocking activity sync
  }
}

router.get('/admin/users', verifyAdminAccess, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const db = admin.apps?.length ? admin.firestore() : null;

    // 1. Collect all Firebase Auth users (up to 5000 cleanly)
    const authUsersMap = new Map();
    if (admin.apps?.length) {
      let nextPageToken;
      let pages = 0;
      do {
        const listRes = await admin.auth().listUsers(1000, nextPageToken).catch(() => null);
        if (!listRes) break;
        for (const u of listRes.users || []) {
          authUsersMap.set(u.uid, u);
        }
        nextPageToken = listRes.pageToken;
        pages += 1;
      } while (nextPageToken && pages < 5);
    }

    // 2. Collect Firestore Users (web), users (mobile), and MongoDB stats concurrently
    const [
      usersSnap,
      mobileUsersSnap,
      activityRows,
      formsRows,
      savedExamRows,
      savedResultRows,
      paymentRows,
    ] = await Promise.all([
      db ? db.collection('Users').get().catch(() => ({ docs: [] })) : Promise.resolve({ docs: [] }),
      db ? db.collection('users').get().catch(() => ({ docs: [] })) : Promise.resolve({ docs: [] }),
      UserActivityDay.aggregate([
        {
          $group: {
            _id: '$userId',
            dateKeys: { $push: '$dateKey' },
            platforms: { $addToSet: '$platform' },
            lastSeenAt: { $max: '$lastSeenAt' },
            totalActions: { $sum: { $ifNull: ['$actionsCount', 1] } },
          },
        },
      ]).catch(() => []),
      LiveRequest.aggregate([
        {
          $group: {
            _id: { $ifNull: ['$firebaseUserId', '$userId'] },
            count: { $sum: 1 },
            lastFormAt: { $max: '$createdAt' },
          },
        },
      ]).catch(() => []),
      SavedExam.aggregate([
        { $group: { _id: '$userId', count: { $sum: 1 } } },
      ]).catch(() => []),
      SavedResult.aggregate([
        { $group: { _id: '$userId', count: { $sum: 1 } } },
      ]).catch(() => []),
      Payment.aggregate([
        { $match: { status: 'paid' } },
        {
          $group: {
            _id: { $ifNull: ['$studentUid', '$userId'] },
            count: { $sum: 1 },
            totalPaise: { $sum: '$amount' },
          },
        },
      ]).catch(() => []),
    ]);

    const webDocsMap = new Map();
    for (const d of usersSnap.docs || []) {
      webDocsMap.set(d.id, d.data() || {});
    }
    const mobileDocsMap = new Map();
    for (const d of mobileUsersSnap.docs || []) {
      mobileDocsMap.set(d.id, d.data() || {});
    }

    const activityMap = new Map();
    for (const row of activityRows || []) {
      if (row?._id) activityMap.set(String(row._id), row);
    }
    const formsMap = new Map();
    for (const row of formsRows || []) {
      if (row?._id) formsMap.set(String(row._id), row);
    }
    const savedExamsMap = new Map();
    for (const row of savedExamRows || []) {
      if (row?._id) savedExamsMap.set(String(row._id), Number(row.count || 0));
    }
    const savedResultsMap = new Map();
    for (const row of savedResultRows || []) {
      if (row?._id) savedResultsMap.set(String(row._id), Number(row.count || 0));
    }
    const paymentsMap = new Map();
    for (const row of paymentRows || []) {
      if (row?._id) paymentsMap.set(String(row._id), row);
    }

    // Also pull latest lastAction per user cleanly from recent days
    const recentActionsDocs = await UserActivityDay.find({ lastAction: { $ne: '' } })
      .sort({ lastSeenAt: -1 })
      .select('userId lastAction lastSeenAt platform')
      .limit(2000)
      .lean()
      .catch(() => []);
    const lastActionMap = new Map();
    for (const docItem of recentActionsDocs || []) {
      const k = String(docItem.userId || '');
      if (k && !lastActionMap.has(k)) {
        lastActionMap.set(k, docItem.lastAction);
      }
    }

    const allUids = new Set([
      ...authUsersMap.keys(),
      ...webDocsMap.keys(),
      ...mobileDocsMap.keys(),
    ]);

    const mergedUsers = [];
    for (const uid of allUids) {
      const authUser = authUsersMap.get(uid) || null;
      const webDoc = webDocsMap.get(uid) || {};
      const mobileDoc = mobileDocsMap.get(uid) || {};
      const act = activityMap.get(uid) || null;
      const formStats = formsMap.get(uid) || null;
      const payStats = paymentsMap.get(uid) || null;

      const joinedMobileName = [mobileDoc.firstName, mobileDoc.lastName]
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean)
        .join(' ')
        .trim();

      const fullName =
        (typeof webDoc.fullName === 'string' && webDoc.fullName.trim()) ||
        (typeof mobileDoc.fullName === 'string' && mobileDoc.fullName.trim()) ||
        (typeof webDoc.name === 'string' && webDoc.name.trim()) ||
        (typeof mobileDoc.name === 'string' && mobileDoc.name.trim()) ||
        joinedMobileName ||
        (typeof authUser?.displayName === 'string' && authUser.displayName.trim()) ||
        'No Name';

      const email =
        String(webDoc.email || mobileDoc.email || authUser?.email || '')
          .trim()
          .toLowerCase();

      const rawPhone =
        webDoc.phone ||
        mobileDoc.phone ||
        authUser?.phoneNumber ||
        '';
      const digitsPhone = String(rawPhone || '').replace(/\D/g, '').slice(-10);
      const phone = digitsPhone.length === 10 ? digitsPhone : String(rawPhone || '').trim();

      const qualification =
        formatEducationLabel(webDoc) ||
        formatEducationLabel(mobileDoc) ||
        '';

      const providerIds = Array.isArray(authUser?.providerData)
        ? authUser.providerData.map((p) => p?.providerId).filter(Boolean)
        : [];
      const signupMethod =
        webDoc.signupMethod ||
        mobileDoc.authProvider ||
        mobileDoc.signupMethod ||
        (providerIds.includes('google.com') ? 'google' : providerIds.includes('password') ? 'email' : '');

      const role = webDoc.role || mobileDoc.role || (authUser?.customClaims?.admin ? 'admin' : 'student');

      const mergedDocuments = {
        ...(mobileDoc.documents && typeof mobileDoc.documents === 'object' ? mobileDoc.documents : {}),
        ...(webDoc.documents && typeof webDoc.documents === 'object' ? webDoc.documents : {}),
      };

      const { sourceType, devices } = resolveUserPlatform({
        userDoc: webDoc,
        mobileDoc,
        activityPlatforms: act?.platforms || [],
      });

      const dateKeys = Array.isArray(act?.dateKeys) ? act.dateKeys : [];
      const { currentStreak, longestStreak } = computeStreaks(dateKeys);

      const daysActive = Math.max(
        dateKeys.length,
        Number(webDoc.daysActive || 0),
        Number(mobileDoc.daysActive || 0)
      );
      const effectiveStreak = Math.max(
        currentStreak,
        Number(webDoc.currentStreak || 0),
        Number(mobileDoc.currentStreak || 0)
      );
      const formsFilledCount = Math.max(
        Number(formStats?.count || 0),
        Number(webDoc.formsFilledCount || 0),
        Number(mobileDoc.formsFilledCount || 0)
      );
      const savedExamsCount = Math.max(
        savedExamsMap.get(uid) || 0,
        Number(webDoc.savedExamsCount || 0),
        Number(mobileDoc.savedExamsCount || 0)
      );
      const savedResultsCount = Math.max(
        savedResultsMap.get(uid) || 0,
        Number(webDoc.savedResultsCount || 0),
        Number(mobileDoc.savedResultsCount || 0)
      );

      const createdAt =
        toIsoTimestamp(webDoc.createdAt) ||
        toIsoTimestamp(mobileDoc.createdAt) ||
        toIsoTimestamp(authUser?.metadata?.creationTime) ||
        null;

      const activityCandidates = [
        toIsoTimestamp(act?.lastSeenAt),
        toIsoTimestamp(webDoc.lastActiveAt),
        toIsoTimestamp(mobileDoc.lastActiveAt),
        toIsoTimestamp(formStats?.lastFormAt),
        toIsoTimestamp(authUser?.metadata?.lastSignInTime),
        toIsoTimestamp(webDoc.updatedAt),
        toIsoTimestamp(mobileDoc.updatedAt),
        createdAt,
      ].filter(Boolean);

      const lastActiveAt = activityCandidates.length
        ? activityCandidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0]
        : null;

      mergedUsers.push({
        id: uid,
        uid,
        fullName,
        phone,
        email,
        emailVerified: Boolean(
          authUser?.emailVerified ?? webDoc.emailVerified ?? mobileDoc.emailVerified ?? false
        ),
        qualification,
        education: mobileDoc.education || webDoc.education || null,
        signupMethod: signupMethod || 'email',
        role,
        sourceType, // 'app' | 'web' | 'both' | 'unknown'
        devices,
        isProfileComplete: Boolean(
          phone && fullName !== 'No Name' && (mobileDoc.isProfileComplete !== false)
        ),
        documents: mergedDocuments,
        avatarUri:
          typeof mobileDoc.avatarUri === 'string' && mobileDoc.avatarUri
            ? mobileDoc.avatarUri
            : typeof webDoc.avatarUri === 'string'
              ? webDoc.avatarUri
              : null,
        daysActive,
        currentStreak: effectiveStreak,
        longestStreak,
        formsFilledCount,
        savedExamsCount,
        savedResultsCount,
        paidPaymentsCount: Number(payStats?.count || 0),
        totalPaidPaise: Number(payStats?.totalPaise || 0),
        totalActions: Number(act?.totalActions || 0),
        lastAction: lastActionMap.get(uid) || webDoc.lastAction || mobileDoc.lastAction || '',
        lastActiveAt,
        createdAt,
      });
    }

    mergedUsers.sort((a, b) => {
      const tA = Date.parse(a.lastActiveAt || a.createdAt || 0) || 0;
      const tB = Date.parse(b.lastActiveAt || b.createdAt || 0) || 0;
      return tB - tA;
    });

    return res.status(200).json({
      success: true,
      total: mergedUsers.length,
      users: mergedUsers,
    });
  } catch (error) {
    console.error('Admin fetch users failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Failed to load unified users list.' });
  }
});

router.patch('/admin/users/:uid/role', verifyAdminAccess, async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    const role = String(req.body?.role || '').trim().toLowerCase();
    if (!uid || !['admin', 'student'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Valid user ID and role (admin|student) required.' });
    }
    if (!admin.apps?.length) {
      return res.status(503).json({ success: false, message: 'Firebase Admin unavailable.' });
    }

    const db = admin.firestore();
    const [usersSnap, lowerSnap] = await Promise.all([
      db.collection('Users').doc(uid).get().catch(() => null),
      db.collection('users').doc(uid).get().catch(() => null),
    ]);

    const writes = [];
    if (usersSnap?.exists) {
      writes.push(db.collection('Users').doc(uid).set({ role }, { merge: true }));
    }
    if (lowerSnap?.exists) {
      writes.push(db.collection('users').doc(uid).set({ role }, { merge: true }));
    }
    if (writes.length === 0) {
      writes.push(db.collection('Users').doc(uid).set({ uid, role }, { merge: true }));
    }

    await Promise.all([
      ...writes,
      admin.auth().setCustomUserClaims(uid, { admin: role === 'admin' }).catch(() => {}),
    ]);

    return res.status(200).json({ success: true, uid, role });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to update user role.' });
  }
});

router.delete('/admin/users/:uid', verifyAdminAccess, async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    if (!uid) {
      return res.status(400).json({ success: false, message: 'User ID is required.' });
    }
    if (req.adminUser?.uid && req.adminUser.uid === uid) {
      return res.status(400).json({ success: false, message: 'You cannot delete your own active admin account.' });
    }
    if (!admin.apps?.length) {
      return res.status(503).json({ success: false, message: 'Firebase Admin unavailable.' });
    }

    const db = admin.firestore();
    await Promise.allSettled([
      db.collection('Users').doc(uid).delete(),
      db.collection('users').doc(uid).delete(),
      db.collection('push_tokens').doc(uid).delete(),
      admin.auth().deleteUser(uid),
    ]);

    return res.status(200).json({ success: true, uid, message: 'User removed across Web, App, and Auth.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to delete user account.' });
  }
});

// Public (no-login) Account & Data Deletion Request (Google Play Data Safety compliance)
router.post('/deletion-request', deletionRequestLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 160);
    const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(-10);
    const reason = String(req.body?.reason || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 500);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide the valid registered email address for your Edufills account.',
      });
    }

    const requestId = `DEL-${Date.now().toString(36).toUpperCase()}`;
    if (admin.apps?.length) {
      const db = admin.firestore();
      await db.collection('account_deletion_requests').doc(requestId).set({
        requestId,
        email,
        phone: phone || null,
        reason: reason || null,
        status: 'pending',
        source: 'web_public_form',
        requestedAt: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      success: true,
      requestId,
      message: 'Your account deletion request has been logged. Our privacy team will process it within 7 working days.',
    });
  } catch (error) {
    console.error('Public deletion request error:', error?.message || error);
    return res.status(500).json({
      success: false,
      message: 'Could not submit deletion request. Please email support@edufills.com.',
    });
  }
});

router.use(requireUserAuth);

router.delete('/account', async (req, res) => {
  try {
    const uid = String(req.user?.uid || '').trim();
    if (!uid) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const firestoreCleanup = [];
    if (admin.apps?.length) {
      const db = admin.firestore();
      firestoreCleanup.push(
        db.collection('Users').doc(uid).delete(),
        db.collection('users').doc(uid).delete(),
        db.collection('push_tokens').doc(uid).delete()
      );
    }

    await Promise.allSettled([
      ...firestoreCleanup,
      RegisteredPhone.deleteMany({ uid }),
      SavedExam.deleteMany({ userId: uid }),
      SavedResult.deleteMany({ userId: uid }),
      UserActivityDay.deleteMany({ userId: uid }),
      LiveRequest.updateMany(
        { userId: uid },
        {
          $set: {
            name: 'Deleted User',
            mobile: '',
            email: '',
            documents: {},
            notes: '',
            deletedAccount: true,
          },
        }
      ),
      Payment.updateMany(
        { $or: [{ userId: uid }, { studentUid: uid }] },
        { $set: { accountDeletedAt: new Date() } }
      ),
    ]);

    if (admin.apps?.length) {
      await admin.auth().deleteUser(uid).catch((err) => {
        if (err?.code !== 'auth/user-not-found') throw err;
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Your Edufills account and personal data have been permanently deleted.',
    });
  } catch (error) {
    console.error('Self-service account deletion error:', error?.message || error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete your account. Please try again or contact support@edufills.com.',
    });
  }
});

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

    const statsPayload = {
      formsFilledCount,
      savedExamsCount,
      savedResultsCount,
      savedResultsOutNowCount,
      daysActive: dateKeys.length,
      currentStreak,
      longestStreak,
    };

    mirrorActivityToFirestore(userId, statsPayload).catch(() => {});

    return res.status(200).json({
      success: true,
      ...statsPayload,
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
    const platform = String(req.body?.platform || 'app')
      .replace(/[\u0000-\u001F\u007F]/g, '')
      .trim()
      .toLowerCase()
      .slice(0, 40) || 'app';
    const action = String(req.body?.action || 'session_active')
      .replace(/[\u0000-\u001F\u007F]/g, '')
      .trim()
      .slice(0, 100);

    await UserActivityDay.findOneAndUpdate(
      { userId, dateKey },
      {
        $setOnInsert: { userId, dateKey, firstSeenAt: now },
        $set: {
          lastSeenAt: now,
          platform,
          ...(action ? { lastAction: action } : {}),
        },
        $inc: { actionsCount: 1 },
        ...(action
          ? {
              $push: {
                recentActions: {
                  $each: [{ action, platform, at: now }],
                  $slice: -10,
                },
              },
            }
          : {}),
      },
      { upsert: true, returnDocument: 'after' }
    );

    const days = await UserActivityDay.find({ userId }).select('dateKey').lean();
    const { currentStreak, longestStreak } = computeStreaks(days.map((d) => d.dateKey));

    mirrorActivityToFirestore(userId, {
      daysActive: days.length,
      currentStreak,
      longestStreak,
      platform,
      lastActiveAt: now.toISOString(),
      ...(action ? { lastAction: action } : {}),
    }).catch(() => {});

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
