'use strict';

const express = require('express');
const path = require('path');
const admin = require('firebase-admin');
const mongoose = require('mongoose');

const AppNotification = require('../models/AppNotification');
const UserNotificationRead = require('../models/UserNotificationRead');
const UserNotificationState = require('../models/UserNotificationState');
const { requireUserAuth } = require('../middleware/firebaseAuth');
const {
  NOTIFICATION_CHANNEL_ID,
  fetchActivePushTokens,
  dispatchExpoMessages,
} = require('../services/expoPushService');

const router = express.Router();

let isAdminHelper = null;
try {
  ({ isAdmin: isAdminHelper } = require('../middleware/firebaseAuth'));
} catch (_) {
  isAdminHelper = null;
}

const ADMIN_EMAILS = [
  'admin@edufill.com',
  'officialankush84ya@gmail.com',
  'ankushchaurasiya8@gmail.com',
];

const isObjectId = (val) => /^[0-9a-fA-F]{24}$/.test(String(val || ''));

// Safe Firebase Admin init fallback (reuses index.js instance if already connected)
function ensureFirebaseAdmin() {
  if (admin.apps.length > 0) return true;

  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      if (parsed.private_key) {
        parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      }
      admin.initializeApp({ credential: admin.credential.cert(parsed) });
      return true;
    }

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      const cred = require(path.resolve(process.env.GOOGLE_APPLICATION_CREDENTIALS));
      admin.initializeApp({ credential: admin.credential.cert(cred) });
      return true;
    }

    if (
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
        }),
      });
      return true;
    }
  } catch (err) {
    console.error('Firebase fallback init failed:', err.message);
  }

  return false;
}

// Middleware: Verify Firebase Admin Login (Preserved 100% for Admin Custom Notifications)
async function verifyFirebaseAdmin(req, res, next) {
  try {
    if (!ensureFirebaseAdmin()) {
      return res.status(503).json({
        message: 'Firebase Admin backend par initialized nahi hai. Server .env check karein.',
      });
    }

    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Missing Authorization token.' });
    }

    const idToken = authHeader.split('Bearer ')[1].trim();
    const decoded = await admin.auth().verifyIdToken(idToken, true);
    if (
      String(decoded?.firebase?.sign_in_provider || '').toLowerCase() === 'password' &&
      decoded.email_verified !== true
    ) {
      return res.status(403).json({ message: 'Email verification required.' });
    }
    const email = (decoded.email || '').toLowerCase();

    if (
      ADMIN_EMAILS.includes(email) ||
      (typeof isAdminHelper === 'function' && isAdminHelper(decoded))
    ) {
      req.adminUser = decoded;
      return next();
    }

    const db = req.app.locals.firestore || admin.firestore();
    const [webUserDoc, appUserDoc] = await Promise.all([
      db.collection('Users').doc(decoded.uid).get(),
      db.collection('users').doc(decoded.uid).get(),
    ]);

    const isRoleAdmin =
      (webUserDoc.exists && webUserDoc.data()?.role === 'admin') ||
      (appUserDoc.exists && appUserDoc.data()?.role === 'admin');

    if (!isRoleAdmin) {
      return res.status(403).json({ message: 'Admin privileges required.' });
    }

    req.adminUser = decoded;
    return next();
  } catch (error) {
    console.error('Admin token verification error:', error.message);
    return res.status(401).json({ message: 'Invalid or expired admin session.' });
  }
}

function resolveCustomTarget(actionType, actionTarget) {
  const raw = String(actionTarget || '').trim();
  if (actionType === 'screen') {
    if (/exam/i.test(raw)) return { targetScreen: 'ExamDetail', targetId: raw.split('/').pop() || '' };
    if (/result/i.test(raw)) return { targetScreen: 'ResultDetail', targetId: raw.split('/').pop() || '' };
  }
  return { targetScreen: 'Home', targetId: '' };
}

/**
 * Loads user-visible notifications (ALL + user-targeted) with eventKey deduplication
 * so personalized saved-item alerts replace the generic broadcast for the same event.
 */
async function getUserNotificationsAndUnread(userId) {
  const [rawDocs, readDocs, stateDoc] = await Promise.all([
    AppNotification.find({
      $or: [
        { audienceType: 'ALL' },
        { audienceType: 'USER', targetUserId: userId },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(300)
      .lean(),
    UserNotificationRead.find({ userId }).select('notificationId').lean(),
    UserNotificationState.findOne({ userId }).select('notificationsClearedBefore').lean(),
  ]);

  const personalEventKeys = new Set(
    rawDocs
      .filter((n) => n.audienceType === 'USER' && n.targetUserId === userId && n.eventKey)
      .map((n) => n.eventKey)
  );

  const visibleDocs = rawDocs.filter((n) => {
    if (n.audienceType === 'ALL' && n.eventKey && personalEventKeys.has(n.eventKey)) {
      return false;
    }
    return true;
  });

  const readIdSet = new Set(readDocs.map((r) => String(r.notificationId)));
  const clearedBefore = stateDoc?.notificationsClearedBefore
    ? new Date(stateDoc.notificationsClearedBefore).getTime()
    : 0;

  let unreadCount = 0;
  const items = visibleDocs.map((doc) => {
    const createdMs = doc.createdAt ? new Date(doc.createdAt).getTime() : 0;
    const isRead =
      readIdSet.has(String(doc._id)) ||
      (clearedBefore > 0 && createdMs <= clearedBefore);

    if (!isRead) unreadCount += 1;

    return {
      _id: String(doc._id),
      title: doc.title,
      body: doc.body,
      category: doc.category,
      targetScreen: doc.targetScreen,
      targetId: doc.targetId || '',
      actionType: doc.actionType || 'screen',
      actionTarget: doc.actionTarget || '',
      audienceType: doc.audienceType,
      isRead,
      createdAt: doc.createdAt,
    };
  });

  return { items, unreadCount };
}

// =========================================================
// MOBILE APP USER NOTIFICATION ENDPOINTS (AUTH REQUIRED)
// =========================================================

router.get('/', requireUserAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const userId = String(req.user.uid);
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit || '20', 10) || 20));

    const { items, unreadCount } = await getUserNotificationsAndUnread(userId);
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const paged = items.slice((page - 1) * limit, page * limit);

    return res.status(200).json({
      success: true,
      items: paged,
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages,
      unreadCount,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load notifications.' });
  }
});

router.get('/unread-count', requireUserAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const userId = String(req.user.uid);
    const { unreadCount } = await getUserNotificationsAndUnread(userId);
    return res.status(200).json({ success: true, unreadCount });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to load unread count.' });
  }
});

router.patch('/read-all', requireUserAuth, async (req, res) => {
  try {
    const userId = String(req.user.uid);
    await UserNotificationState.findOneAndUpdate(
      { userId },
      { $set: { notificationsClearedBefore: new Date() } },
      { upsert: true, returnDocument: 'after' }
    );
    return res.status(200).json({ success: true, unreadCount: 0 });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to mark all notifications as read.' });
  }
});

router.patch('/:id/read', requireUserAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
    }

    const exists = await AppNotification.findById(id).select('_id').lean();
    if (!exists) {
      return res.status(404).json({ success: false, message: 'Notification not found.' });
    }

    const userId = String(req.user.uid);
    await UserNotificationRead.findOneAndUpdate(
      { userId, notificationId: id },
      { $setOnInsert: { userId, notificationId: id, readAt: new Date() } },
      { upsert: true, returnDocument: 'after' }
    );

    const { unreadCount } = await getUserNotificationsAndUnread(userId);
    return res.status(200).json({ success: true, unreadCount });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to mark notification as read.' });
  }
});

// =========================================================
// ADMIN CUSTOM NOTIFICATION PUSH ROUTE (PRESERVED AS-IS)
// POST /api/notifications/send
// =========================================================

router.post('/send', verifyFirebaseAdmin, async (req, res) => {
  try {
    const db = req.app.locals.firestore || admin.firestore();

    const {
      notificationId,
      title,
      body,
      targetUid = 'all',
      actionType = 'none',
      actionTarget = '',
    } = req.body || {};

    if (!title?.trim() || !body?.trim()) {
      return res.status(400).json({ message: 'Title and message body are required.' });
    }

    // Mirror Admin Custom Notification into MongoDB AppNotification so it appears alongside automated alerts
    let persistedCustomId = '';
    if (mongoose.connection.readyState === 1) {
      try {
        const mappedTarget = resolveCustomTarget(actionType, actionTarget);
        const customDoc = await AppNotification.create({
          title: title.trim().slice(0, 220),
          body: body.trim().slice(0, 1000),
          category: 'CUSTOM',
          targetScreen: mappedTarget.targetScreen,
          targetId: mappedTarget.targetId,
          actionType,
          actionTarget: String(actionTarget || ''),
          eventKey: notificationId ? `custom_${notificationId}` : `custom_${Date.now()}`,
          audienceType: targetUid === 'all' ? 'ALL' : 'USER',
          targetUserId: targetUid === 'all' ? null : String(targetUid),
        });
        persistedCustomId = String(customDoc._id);
      } catch (mirrorErr) {
        console.warn('Custom notification MongoDB mirror skipped:', mirrorErr.message);
      }
    }

    // 1. Firestore 'push_tokens' se active devices fetch karein
    const targets = await fetchActivePushTokens(db, targetUid);

    if (targets.length === 0) {
      return res.status(200).json({
        success: false,
        sentCount: 0,
        failedCount: 0,
        totalDevices: 0,
        expoErrors: ['Koi valid Expo Push Token nahi mila.'],
        message: 'In-app notification saved, par koi registered mobile device nahi mila.',
      });
    }

    // 2. Expo Push Messages prepare karein (preserving exact existing fields + deep-link metadata)
    const mappedTarget = resolveCustomTarget(actionType, actionTarget);
    const messages = targets.map((target) => ({
      to: target.token,
      sound: 'default',
      title: title.trim(),
      body: body.trim(),
      priority: 'high',
      channelId: NOTIFICATION_CHANNEL_ID,
      data: {
        notificationId: persistedCustomId || notificationId || '',
        category: 'CUSTOM',
        targetScreen: mappedTarget.targetScreen,
        targetId: mappedTarget.targetId,
        actionType,
        actionTarget,
        route:
          actionType === 'screen' && actionTarget
            ? actionTarget
            : '/notifications',
        url: actionType === 'url' ? actionTarget : '',
      },
    }));

    // 3 & 4. Send chunks + mark unregistered tokens inactive
    const { sentCount, failedCount, totalDevices, expoErrors } =
      await dispatchExpoMessages(db, targets, messages);

    if (expoErrors.length > 0) {
      console.error('Expo Push Delivery Errors:', expoErrors);
    }

    // 5. Notification document me delivery stats save karein
    if (notificationId) {
      try {
        await db.collection('notifications').doc(notificationId).update({
          pushSentCount: sentCount,
          pushFailedCount: failedCount,
          totalTargetDevices: totalDevices,
        });
      } catch (updateErr) {
        console.warn('Could not update notification stats:', updateErr.message);
      }
    }

    return res.status(200).json({
      success: sentCount > 0,
      sentCount,
      failedCount,
      totalDevices,
      expoErrors,
    });
  } catch (error) {
    console.error('Push notification send error:', error);
    return res.status(500).json({
      message: error.message || 'Failed to send push notifications.',
    });
  }
});

module.exports = router;
