// routes/notificationRoutes.js
'use strict';

const express = require('express');
const https = require('https');
const path = require('path');
const admin = require('firebase-admin');

const router = express.Router();

let isAdminHelper = null;
try {
  ({ isAdmin: isAdminHelper } = require('../middleware/firebaseAuth'));
} catch (_) {
  isAdminHelper = null;
}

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

// Safe Firebase Admin init fallback (reuses server.js instance if already connected)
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

// Works on both Node 18+ (fetch) and older Node versions (native https)
async function postToExpoPush(messages) {
  if (typeof globalThis.fetch === 'function') {
    const response = await globalThis.fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(messages),
    });
    return response.json();
  }

  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(messages);
    const req = https.request(
      EXPO_PUSH_URL,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw || '{}'));
          } catch (err) {
            reject(new Error(`Invalid Expo Push response: ${raw.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// Middleware: Verify Firebase Admin Login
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
    const decoded = await admin.auth().verifyIdToken(idToken);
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

// POST /api/notifications/send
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

    // 1. Firestore 'push_tokens' se active devices fetch karein
    const tokenEntries = [];

    if (targetUid === 'all') {
      const snap = await db.collection('push_tokens').get();
      snap.forEach((docSnap) => {
        const data = docSnap.data();
        if (data?.active !== false && isValidExpoToken(data?.token)) {
          tokenEntries.push({ uid: docSnap.id, token: data.token });
        }
      });
    } else {
      const docSnap = await db.collection('push_tokens').doc(targetUid).get();
      if (docSnap.exists) {
        const data = docSnap.data();
        if (data?.active !== false && isValidExpoToken(data?.token)) {
          tokenEntries.push({ uid: docSnap.id, token: data.token });
        }
      }
    }

    // Duplicate tokens hatayein
    const uniqueMap = new Map();
    tokenEntries.forEach((entry) => uniqueMap.set(entry.token, entry));
    const targets = Array.from(uniqueMap.values());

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
    const expoErrors = [];

    for (let i = 0; i < messageChunks.length; i++) {
      const result = await postToExpoPush(messageChunks[i]);

      if (Array.isArray(result?.errors) && result.errors.length > 0) {
        result.errors.forEach((e) => {
          expoErrors.push(e.message || e.code || 'Expo API error');
        });
      }

      const tickets = Array.isArray(result?.data)
        ? result.data
        : result?.data
          ? [result.data]
          : [];

      tickets.forEach((ticket, idx) => {
        if (ticket.status === 'ok') {
          sentCount++;
        } else {
          failedCount++;
          const errReason =
            ticket?.details?.error || ticket?.message || 'Unknown Expo push error';
          expoErrors.push(
            `${errReason}${ticket?.message && ticket?.details?.error ? ` (${ticket.message})` : ''}`
          );

          if (ticket?.details?.error === 'DeviceNotRegistered') {
            const deadTarget = targetChunks[i][idx];
            if (deadTarget?.uid) deadUids.push(deadTarget.uid);
          }
        }
      });
    }

    if (expoErrors.length > 0) {
      console.error('Expo Push Delivery Errors:', expoErrors);
    }

    // 4. Uninstall ho chuke devices ke tokens inactive mark karein
    if (deadUids.length > 0) {
      const batch = db.batch();
      deadUids.forEach((uid) => {
        batch.update(db.collection('push_tokens').doc(uid), {
          active: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }

    // 5. Notification document me delivery stats save karein
    if (notificationId) {
      try {
        await db.collection('notifications').doc(notificationId).update({
          pushSentCount: sentCount,
          pushFailedCount: failedCount,
          totalTargetDevices: targets.length,
        });
      } catch (updateErr) {
        console.warn('Could not update notification stats:', updateErr.message);
      }
    }

    return res.status(200).json({
      success: sentCount > 0,
      sentCount,
      failedCount,
      totalDevices: targets.length,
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