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
  'Live_Form_Requests',
  'Applications',
  'Slot_Bookings',
  'Other_Students',
  'Ribosome_Students',
  'Unacademy_Students',
];

const isObjectId = (v) => /^[0-9a-fA-F]{24}$/.test(String(v || ''));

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
  return {
    bookingId: String(docId || record.bookingId || record.firebaseRequestId || record._id || ''),
    bookingCollection: collectionName,
    ownerUid: extractOwnerUid(record),
    exam: String(record.exam || record.examName || record.formType || record.serviceType || '').trim(),
    examId: String(record.examId || '').trim(),
    category: String(record.category || 'General').trim() || 'General',
    serviceType: String(record.serviceType || record.formType || record.exam || record.examName || 'Live Form').trim(),
    institute: String(
      record.institute ||
        (collectionName === 'Ribosome_Students'
          ? 'Ribosome Institute'
          : collectionName === 'Unacademy_Students'
            ? 'Unacademy'
            : 'Online')
    ).trim(),
    assignedAgentId: String(
      record.acceptedAgentEmployeeId || record.acceptedAgentId || record.agentId || ''
    ).trim(),
    assignedAgentName: String(
      record.acceptedAgentName || record.agentName || record.assignedTo || ''
    ).trim(),
    paymentStatus: String(record.paymentStatus || '').trim(),
  };
}

/**
 * Finds a booking/form record across Mongo LiveRequest or Firestore booking collections.
 * Returns null if not found. Never creates fake records.
 */
async function findBookingRecord({ bookingId, bookingCollection = '', firestore = null }) {
  const cleanId = String(bookingId || '').trim();
  const cleanCol = String(bookingCollection || '').trim();
  if (!cleanId) return null;

  if (cleanCol && !ALLOWED_BOOKING_COLLECTIONS.has(cleanCol)) {
    const err = new Error('Unsupported booking collection.');
    err.status = 400;
    throw err;
  }

  // 1. Check Mongo LiveRequest first if unspecified or explicitly requested
  if (!cleanCol || cleanCol === 'LiveRequest') {
    const mongoQuery = isObjectId(cleanId)
      ? { $or: [{ _id: cleanId }, { firebaseRequestId: cleanId }] }
      : { firebaseRequestId: cleanId };
    const mongoDoc = await LiveRequest.findOne(mongoQuery).lean();
    if (mongoDoc) {
      return normalizeBookingMeta(mongoDoc, 'LiveRequest', String(mongoDoc._id));
    }
    if (cleanCol === 'LiveRequest') return null;
  }

  // 2. Check Firestore collection(s)
  const db = getFirestoreSafe(firestore);
  if (!db) return null;

  const collectionsToCheck =
    cleanCol && cleanCol !== 'LiveRequest' ? [cleanCol] : FIRESTORE_BOOKING_COLLECTIONS;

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

  const amountRupees = Number.isFinite(Number(amountPaise))
    ? String(Math.round(Number(amountPaise) / 100))
    : undefined;

  const now = new Date();

  if (bookingCollection === 'CustomPaymentRequest') {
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
    await LiveRequest.updateMany(mongoQuery, { $set });
  } catch (err) {
    console.warn('LiveRequest payment sync skipped:', err.message);
  }

  // Update Firestore booking doc (plus mirrored Other_Students if a LiveRequest)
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
    if (
      bookingCollection &&
      bookingCollection !== 'LiveRequest' &&
      ALLOWED_BOOKING_COLLECTIONS.has(bookingCollection)
    ) {
      try {
        await db.collection(bookingCollection).doc(cleanId).set(fsUpdate, { merge: true });
      } catch (err) {
        console.warn('Firestore booking payment sync skipped:', err.message);
      }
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
  findBookingRecord,
  syncBookingPaymentState,
};
