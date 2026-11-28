// routes/notificationRoutes.js
const express = require('express');
const router = express.Router();
const { admin, adminAuth, adminDb } = require('../config/firebaseAdmin');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const NOTIFICATION_CHANNEL_ID = 'edufill_alerts_v1';

const ADMIN_EMAILS = [
  'admin@edufill.com',
  'officialankush84ya@gmail.com',
  'ankushchaurasiya8@gmail.com',
];

const isValidExpoToken = (token) =>
  typeof token === 'string' &&
  /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(token);

const chunkArray = (arr, size = 100) => {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
};

// Middleware: Verify Firebase Admin Login
async function verifyFirebaseAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Missing Authorization token.' });
    }

    const idToken = authHeader.split('Bearer ')[1].trim();
    const decoded = await adminAuth.verifyIdToken(idToken);
    const email = (decoded.email || '').toLowerCase();

    if (ADMIN_EMAILS.includes(email)) {
      req.adminUser = decoded;
      return next();
    }

    // Check Firestore role in both 'Users' (web) and 'users' (app)
    const [webUserDoc, appUserDoc] = await Promise.all([
      adminDb.collection('Users').doc(decoded.uid).get(),
      adminDb.collection('users').doc(decoded.uid).get(),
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

// POST /api/notifications/send
router.post('/send', verifyFirebaseAdmin, async (req, res) => {
  try {
    const {
      notificationId,
      title,
      body,
      targetUid = 'all',
      actionType = 'none',
      actionTarget = '',
    } = req.body;

    if (!title?.trim() || !body?.trim()) {
      return res.status(400).json({ message: 'Title and message body are required.' });
    }

    // 1. Firestore 'push_tokens' se target devices nikalna
    const tokenEntries = [];

    if (targetUid === 'all') {
      const snap = await adminDb
        .collection('push_tokens')
        .where('active', '==', true)
        .get();

      snap.forEach((docSnap) => {
        const data = docSnap.data();
        if (isValidExpoToken(data?.token)) {
          tokenEntries.push({ uid: docSnap.id, token: data.token });
        }
      });
    } else {
      const docSnap = await adminDb.collection('push_tokens').doc(targetUid).get();
      if (docSnap.exists) {
        const data = docSnap.data();
        if (data?.active !== false && isValidExpoToken(data?.token)) {
          tokenEntries.push({ uid: docSnap.id, token: data.token });
        }
      }
    }

    // Duplicate tokens remove karein
    const uniqueMap = new Map();
    tokenEntries.forEach((entry) => uniqueMap.set(entry.token, entry));
    const targets = Array.from(uniqueMap.values());

    if (targets.length === 0) {
      return res.status(200).json({
        success: true,
        sentCount: 0,
        failedCount: 0,
        totalDevices: 0,
        message: 'In-app notification saved, par abhi koi registered mobile device nahi mila.',
      });
    }

    // 2. Expo Push Messages prepare karein (Default Ring + High Priority)
    const messages = targets.map((target) => ({
      to: target.token,
      sound: 'default',
      title: title.trim(),
      body: body.trim(),
      priority: 'high',
      channelId: NOTIFICATION_CHANNEL_ID,
      data: {
        notificationId: notificationId || '',
        actionType,
        actionTarget,
        route:
          actionType === 'screen' && actionTarget
            ? actionTarget
            : '/notifications',
        url: actionType === 'url' ? actionTarget : '',
      },
    }));

    // 3. 100-100 ke chunks me Expo Push API par bhejein
    const messageChunks = chunkArray(messages, 100);
    const targetChunks = chunkArray(targets, 100);

    let sentCount = 0;
    let failedCount = 0;
    const deadUids = [];

    for (let i = 0; i < messageChunks.length; i++) {
      const response = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messageChunks[i]),
      });

      const result = await response.json();
      const tickets = Array.isArray(result?.data) ? result.data : [];

      tickets.forEach((ticket, idx) => {
        if (ticket.status === 'ok') {
          sentCount++;
        } else {
          failedCount++;
          if (ticket?.details?.error === 'DeviceNotRegistered') {
            const deadTarget = targetChunks[i][idx];
            if (deadTarget?.uid) deadUids.push(deadTarget.uid);
          }
        }
      });
    }

    // 4. Uninstall ho chuke devices ke tokens inactive mark karein
    if (deadUids.length > 0) {
      const batch = adminDb.batch();
      deadUids.forEach((uid) => {
        batch.update(adminDb.collection('push_tokens').doc(uid), {
          active: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }

    // 5. Notification document me delivery stats save karein
    if (notificationId) {
      await adminDb.collection('notifications').doc(notificationId).update({
        pushSentCount: sentCount,
        pushFailedCount: failedCount,
        totalTargetDevices: targets.length,
      });
    }

    return res.status(200).json({
      success: true,
      sentCount,
      failedCount,
      totalDevices: targets.length,
    });
  } catch (error) {
    console.error('Push notification send error:', error);
    return res.status(500).json({
      message: error.message || 'Failed to send push notifications.',
    });
  }
});

module.exports = router;