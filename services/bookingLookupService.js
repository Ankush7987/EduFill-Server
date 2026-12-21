'use strict';

const admin = require('firebase-admin');
const LiveRequest = require('../models/LiveRequest');
const CustomPaymentRequest = require('../models/CustomPaymentRequest');

const ALLOWED_BOOKING_COLLECTIONS = new Set([
  'LiveRequest',
  'CustomPaymentRequest',
  'Live_Form_Requests',
  'Applications',
  'Slot_Bookings',
  'Other_Students',
  'Ribosome_Students',
  'Unacademy_Students',
]);

const FIRESTORE_BOOKING_COLLECTIONS = [
  'Slot_Bookings',
  'Live_Form_Requests',
  'Applications',
  'Other_Students',
  'Ribosome_Students',
  'Unacademy_Students',
];

const COLLECTION_ALIAS_MAP = {
  liverequest: 'LiveRequest',
  liverequests: 'LiveRequest',
  liveconnect: 'LiveRequest',
  liveformrequest: 'LiveRequest',
  liveformrequests: 'Live_Form_Requests',
  live: 'LiveRequest',
  slotbooking: 'Slot_Bookings',
  slotbookings: 'Slot_Bookings',
  booking: 'Slot_Bookings',
  bookings: 'Slot_Bookings',
  slot: 'Slot_Bookings',
  application: 'Applications',
  applications: 'Applications',
  form: 'Applications',
  forms: 'Applications',
  formsubmission: 'Applications',
  formsubmissions: 'Applications',
  otherstudent: 'Other_Students',
  otherstudents: 'Other_Students',
  ribosomestudent: 'Ribosome_Students',
  ribosomestudents: 'Ribosome_Students',
  unacademystudent: 'Unacademy_Students',
  unacademystudents: 'Unacademy_Students',
  custompaymentrequest: 'CustomPaymentRequest',
  custompaymentrequests: 'CustomPaymentRequest',
};

const SERVICE_TYPE_COLLECTION_MAP = {
  live: 'LiveRequest',
  liveconnect: 'LiveRequest',
  liverequest: 'LiveRequest',
  liveform: 'LiveRequest',
  slot: 'Slot_Bookings',
  slotbooking: 'Slot_Bookings',
  booking: 'Slot_Bookings',
  application: 'Applications',
  form: 'Applications',
  formsubmission: 'Applications',
};

const isObjectId = (v) => /^[0-9a-fA-F]{24}$/.test(String(v || ''));

function normalizeLookupKey(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/[\s_-]+/g, '')
    .toLowerCase();
}

/**
 * Normalizes any mobile/web `bookingCollection` or `serviceType` alias into a canonical collection name.
 * Returns empty string when omitted or unrecognized (triggering safe auto-lookup across owned collections).
 */
function normalizeBookingCollection(rawCollection = '', serviceType = '') {
  const cleanCol = String(rawCollection || '').trim();
  if (cleanCol && ALLOWED_BOOKING_COLLECTIONS.has(cleanCol)) {
    return cleanCol;
  }
  const colKey = normalizeLookupKey(cleanCol);
  if (colKey && COLLECTION_ALIAS_MAP[colKey]) {
    return COLLECTION_ALIAS_MAP[colKey];
  }
  const svcKey = normalizeLookupKey(serviceType);
  if (svcKey && SERVICE_TYPE_COLLECTION_MAP[svcKey]) {
    return SERVICE_TYPE_COLLECTION_MAP[svcKey];
  }
  return '';
}

function getCanonicalServiceType(collectionName = '', explicitServiceType = '') {
  const cleanSvc = String(explicitServiceType || '').trim();
  const key = normalizeLookupKey(cleanSvc);
  if (key === 'live' || key === 'liveconnect' || key === 'liverequest') return 'live';
  if (key === 'slot' || key === 'slotbooking') return 'slot';
  if (key === 'application' || key === 'form' || key === 'formsubmission') return 'application';
  if (collectionName === 'LiveRequest' || collectionName === 'Live_Form_Requests') return cleanSvc || 'live';
  if (
    collectionName === 'Slot_Bookings' ||
    collectionName === 'Ribosome_Students' ||
    collectionName === 'Unacademy_Students' ||
    collectionName === 'Other_Students'
  ) {
    return cleanSvc || 'slot';
  }
  if (collectionName === 'Applications') return cleanSvc || 'application';
  return cleanSvc || 'Form Filling';
}

function getFirestoreSafe(explicitDb = null) {
  if (explicitDb) return explicitDb;
  if (admin.apps?.length) {
    try {
      return admin.firestore();
    } catch (_) {
      return null;
    }
  }
  return null;
}

function extractOwnerUid(record = {}) {
  return String(
    record.firebaseUserId ||
      record.userId ||
      record.uid ||
      record.studentUid ||
      record.vaultUserId ||
      ''
  ).trim();
}

function normalizeBookingMeta(record = {}, collectionName, docId) {
  const systemType =
    collectionName === 'LiveRequest' || collectionName === 'Live_Form_Requests'
      ? 'live'
      : collectionName === 'Applications'
        ? 'application'
        : collectionName === 'CustomPaymentRequest'
          ? 'custom_payment'
          : 'slot';

  return {
    bookingId: String(docId || record.bookingId || record.firebaseRequestId || record._id || ''),
    bookingCollection: collectionName,
    bookingSystem: systemType,
    ownerUid: extractOwnerUid(record),
    studentName: String(record.fullName || record.name || record.studentName || '').trim(),
    status: String(record.status || '').trim(),
    exam: String(record.exam || record.examName || record.formType || record.serviceType || '').trim(),
    examId: String(record.examId || '').trim(),
    category: String(record.category || 'General').trim() || 'General',
    serviceType: String(record.serviceType || systemType).trim(),
    institute: String(
      record.institute ||
        (collectionName === 'Ribosome_Students'
          ? 'Ribosome Institute'
          : collectionName === 'Unacademy_Students'
            ? 'Unacademy'
            : 'Online')
    ).trim(),
    assignedAgentId: String(
      record.acceptedAgentEmployeeId ||
        record.acceptedAgentId ||
        record.assignedAgentId ||
        record.agentId ||
        ''
    ).trim(),
    assignedAgentName: (() => {
      const rawName = String(
        record.acceptedAgentName ||
          record.assignedAgentName ||
          record.agentName ||
          record.assignedTo ||
          ''
      ).trim();
      return rawName.toLowerCase() === 'unassigned' ? '' : rawName;
    })(),
    paymentStatus: String(record.paymentStatus || '').trim(),
    rawRecord: record,
  };
}

async function findInMongoLiveRequest(cleanId) {
  const mongoQuery = isObjectId(cleanId)
    ? { $or: [{ _id: cleanId }, { firebaseRequestId: cleanId }] }
    : { firebaseRequestId: cleanId };
  const mongoDoc = await LiveRequest.findOne(mongoQuery).lean().catch(() => null);
  return mongoDoc ? normalizeBookingMeta(mongoDoc, 'LiveRequest', String(mongoDoc._id)) : null;
}

async function findInFirestoreCollections(cleanId, collectionsToCheck = [], db) {
  if (!db) return null;
  for (const colName of collectionsToCheck) {
    const docSnap = await db.collection(colName).doc(cleanId).get().catch(() => null);
    if (docSnap?.exists) {
      return normalizeBookingMeta(docSnap.data() || {}, colName, docSnap.id);
    }

    if (colName === 'Slot_Bookings') {
      const byBookingCode = await db
        .collection(colName)
        .where('bookingId', '==', cleanId)
        .limit(1)
        .get()
        .catch(() => null);
      if (byBookingCode && !byBookingCode.empty) {
        const d = byBookingCode.docs[0];
        return normalizeBookingMeta(d.data() || {}, colName, d.id);
      }
    }
  }
  return null;
}

/**
 * Finds a booking/form record across Mongo LiveRequest or Firestore booking collections.
 * Normalizes mobile & web aliases (`live_requests`, `slot_bookings`, `applications`, etc.)
 * and automatically falls back across owned booking systems when `bookingCollection` is omitted or ambiguous.
 * Returns null if not found. Never throws "Unsupported booking system" for valid/empty collection aliases.
 */
async function findBookingRecord({
  bookingId,
  bookingCollection = '',
  serviceType = '',
  firestore = null,
}) {
  const cleanId = String(bookingId || '').trim();
  if (!cleanId) return null;

  const canonicalCol = normalizeBookingCollection(bookingCollection, serviceType);
  const db = getFirestoreSafe(firestore);

  // 1. Live Connect targets: check Mongo LiveRequest first, then Firestore Live_Form_Requests fallback
  if (!canonicalCol || canonicalCol === 'LiveRequest' || canonicalCol === 'Live_Form_Requests') {
    const mongoHit = await findInMongoLiveRequest(cleanId);
    if (mongoHit) return mongoHit;

    if (canonicalCol === 'LiveRequest' || canonicalCol === 'Live_Form_Requests') {
      const liveFsHit = await findInFirestoreCollections(cleanId, ['Live_Form_Requests'], db);
      if (liveFsHit) return liveFsHit;
      // Still allow safe fallback to other Firestore booking collections if ID actually lives elsewhere
    }
  }

  // 2. Targeted Firestore collection first when specified
  if (canonicalCol && canonicalCol !== 'LiveRequest' && canonicalCol !== 'CustomPaymentRequest') {
    const targetedHit = await findInFirestoreCollections(cleanId, [canonicalCol], db);
    if (targetedHit) return targetedHit;
  }

  // 3. Auto-resolution fallback across all booking collections (e.g. Retry from /api/payments/my or ambiguous collection)
  if (canonicalCol) {
    const mongoFallback = await findInMongoLiveRequest(cleanId);
    if (mongoFallback) return mongoFallback;
  }
  const remainingCols = FIRESTORE_BOOKING_COLLECTIONS.filter((c) => c !== canonicalCol);
  const fallbackHit = await findInFirestoreCollections(cleanId, remainingCols, db);
  if (fallbackHit) return fallbackHit;

  return null;
}

/**
 * Syncs authoritative payment status back onto Mongo LiveRequest and/or Firestore booking doc.
 */
async function syncBookingPaymentState({
  bookingId,
  bookingCollection = '',
  paymentStatus,
  amountPaise,
  formFeePaise,
  fillupChargePaise,
  category = '',
  method = '',
  paymentId = '',
  source = 'online',
  firestore = null,
}) {
  const cleanId = String(bookingId || '').trim();
  if (!cleanId) return;

  const canonicalCol = normalizeBookingCollection(bookingCollection);
  const amountRupees = Number.isFinite(Number(amountPaise))
    ? String(Math.round(Number(amountPaise) / 100))
    : undefined;

  const now = new Date();

  if (canonicalCol === 'CustomPaymentRequest') {
    await CustomPaymentRequest.updateOne(
      { requestId: cleanId },
      {
        $set: {
          status: String(paymentStatus || '').toLowerCase() === 'paid' ? 'paid' : 'pending',
          ...(paymentId ? { paymentId: String(paymentId) } : {}),
          ...(String(paymentStatus || '').toLowerCase() === 'paid' ? { paidAt: now } : {}),
        },
      }
    ).catch(() => {});
    return;
  }

  let linkedFirebaseReqId = '';

  // Update Mongo LiveRequest if matching
  try {
    const mongoQuery = isObjectId(cleanId)
      ? { $or: [{ _id: cleanId }, { firebaseRequestId: cleanId }] }
      : { firebaseRequestId: cleanId };
    const $set = {
      paymentStatus,
      ...(amountRupees !== undefined ? { paymentAmount: amountRupees } : {}),
      ...(paymentId ? { paymentId } : {}),
      ...(category ? { category } : {}),
      ...(Number.isFinite(Number(formFeePaise)) ? { formFeePaise: Math.round(Number(formFeePaise)) } : {}),
      ...(Number.isFinite(Number(fillupChargePaise)) ? { fillupChargePaise: Math.round(Number(fillupChargePaise)) } : {}),
      ...(paymentStatus === 'Paid' ? { paidAt: now } : {}),
    };
    const matchedLive = await LiveRequest.findOne(mongoQuery).select('firebaseRequestId').lean().catch(() => null);
    if (matchedLive?.firebaseRequestId) {
      linkedFirebaseReqId = String(matchedLive.firebaseRequestId);
    }
    await LiveRequest.updateMany(mongoQuery, { $set });
  } catch (err) {
    console.warn('LiveRequest payment sync skipped:', err.message);
  }

  // Update Firestore booking doc (plus mirrored Live_Form_Requests & Other_Students)
  const db = getFirestoreSafe(firestore);
  const fsUpdate = {
    paymentStatus,
    ...(amountRupees !== undefined ? { paymentAmount: amountRupees } : {}),
    ...(method ? { paymentMethod: method } : {}),
    ...(paymentId ? { paymentId } : {}),
    ...(category ? { category } : {}),
    ...(Number.isFinite(Number(formFeePaise)) ? { formFeePaise: Math.round(Number(formFeePaise)) } : {}),
    ...(Number.isFinite(Number(fillupChargePaise)) ? { fillupChargePaise: Math.round(Number(fillupChargePaise)) } : {}),
    paymentSource: source,
  };

  if (db) {
    if (canonicalCol && canonicalCol !== 'LiveRequest' && ALLOWED_BOOKING_COLLECTIONS.has(canonicalCol)) {
      try {
        if (canonicalCol === 'Slot_Bookings') {
          const directRef = db.collection('Slot_Bookings').doc(cleanId);
          const directSnap = await directRef.get().catch(() => null);
          if (directSnap?.exists) {
            await directRef.set(fsUpdate, { merge: true });
          } else {
            const byCode = await db.collection('Slot_Bookings').where('bookingId', '==', cleanId).limit(1).get().catch(() => null);
            if (byCode && !byCode.empty) {
              await byCode.docs[0].ref.set(fsUpdate, { merge: true });
            } else {
              await directRef.set(fsUpdate, { merge: true });
            }
          }
        } else {
          await db.collection(canonicalCol).doc(cleanId).set(fsUpdate, { merge: true });
        }
      } catch (err) {
        console.warn('Firestore booking payment sync skipped:', err.message);
      }
    }

    if (linkedFirebaseReqId) {
      await db.collection('Live_Form_Requests').doc(linkedFirebaseReqId).set(fsUpdate, { merge: true }).catch(() => {});
    }

    // Also mirror payment confirmation onto Other_Students so AgentPanel Queue sees it immediately
    try {
      const mirrored = await db
        .collection('Other_Students')
        .where('liveRequestId', '==', cleanId)
        .limit(3)
        .get();
      for (const snap of mirrored.docs) {
        await snap.ref.set(fsUpdate, { merge: true });
      }
    } catch (_) {}
  }
}

module.exports = {
  ALLOWED_BOOKING_COLLECTIONS,
  normalizeBookingCollection,
  getCanonicalServiceType,
  findBookingRecord,
  syncBookingPaymentState,
};
