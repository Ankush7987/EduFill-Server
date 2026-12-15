'use strict';

const https = require('https');
const admin = require('firebase-admin');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const NOTIFICATION_CHANNEL_ID = 'edufill_alerts_v1';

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

/**
 * Fetches deduplicated active Expo push targets from Firestore `push_tokens`.
 * @param {FirebaseFirestore.Firestore} db
 * @param {string|string[]} targetUidOrList `'all'` or single UID or list of UIDs
 */
async function fetchActivePushTokens(db, targetUidOrList = 'all') {
  if (!db) return [];

  const tokenEntries = [];

  if (targetUidOrList === 'all') {
    const snap = await db.collection('push_tokens').get();
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (data?.active !== false && isValidExpoToken(data?.token)) {
        tokenEntries.push({ uid: docSnap.id, token: data.token });
      }
    });
  } else {
    const uids = Array.isArray(targetUidOrList)
      ? Array.from(new Set(targetUidOrList.map((u) => String(u || '').trim()).filter(Boolean)))
      : [String(targetUidOrList || '').trim()].filter(Boolean);

    const docRefs = uids.map((uid) => db.collection('push_tokens').doc(uid));
    if (docRefs.length > 0 && typeof db.getAll === 'function') {
      const snaps = await db.getAll(...docRefs);
      snaps.forEach((docSnap) => {
        if (docSnap.exists) {
          const data = docSnap.data();
          if (data?.active !== false && isValidExpoToken(data?.token)) {
            tokenEntries.push({ uid: docSnap.id, token: data.token });
          }
        }
      });
    } else {
      for (const uid of uids) {
        const docSnap = await db.collection('push_tokens').doc(uid).get();
        if (docSnap.exists) {
          const data = docSnap.data();
          if (data?.active !== false && isValidExpoToken(data?.token)) {
            tokenEntries.push({ uid: docSnap.id, token: data.token });
          }
        }
      }
    }
  }

  const uniqueMap = new Map();
  tokenEntries.forEach((entry) => uniqueMap.set(entry.token, entry));
  return Array.from(uniqueMap.values());
}

/**
 * Dispatches Expo push messages in 100-item chunks and disables `DeviceNotRegistered` tokens.
 */
async function dispatchExpoMessages(db, targets = [], messages = []) {
  if (!targets.length || !messages.length) {
    return {
      sentCount: 0,
      failedCount: 0,
      totalDevices: 0,
      expoErrors: [],
      deadUids: [],
    };
  }

  const messageChunks = chunkArray(messages, 100);
  const targetChunks = chunkArray(targets, 100);

  let sentCount = 0;
  let failedCount = 0;
  const deadUids = [];
  const expoErrors = [];

  for (let i = 0; i < messageChunks.length; i += 1) {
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
      if (ticket?.status === 'ok') {
        sentCount += 1;
      } else {
        failedCount += 1;
        const errReason =
          ticket?.details?.error || ticket?.message || 'Unknown Expo push error';
        expoErrors.push(
          `${errReason}${ticket?.message && ticket?.details?.error ? ` (${ticket.message})` : ''}`
        );

        if (ticket?.details?.error === 'DeviceNotRegistered') {
          const deadTarget = targetChunks[i]?.[idx];
          if (deadTarget?.uid) deadUids.push(deadTarget.uid);
        }
      }
    });
  }

  if (deadUids.length > 0 && db) {
    try {
      const uniqueDead = Array.from(new Set(deadUids));
      for (const chunk of chunkArray(uniqueDead, 400)) {
        const batch = db.batch();
        chunk.forEach((uid) => {
          batch.update(db.collection('push_tokens').doc(uid), {
            active: false,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await batch.commit();
      }
    } catch (err) {
      console.warn('Could not deactivate unregistered push tokens:', err.message);
    }
  }

  return {
    sentCount,
    failedCount,
    totalDevices: targets.length,
    expoErrors,
    deadUids,
  };
}

module.exports = {
  EXPO_PUSH_URL,
  NOTIFICATION_CHANNEL_ID,
  isValidExpoToken,
  chunkArray,
  fetchActivePushTokens,
  dispatchExpoMessages,
};
