'use strict';

const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const admin = require('firebase-admin');
const rateLimit = require('express-rate-limit');
const Exam = require('../models/Exam');
const Payment = require('../models/Payment');
const PaymentConfig = require('../models/PaymentConfig');
const CustomPaymentRequest = require('../models/CustomPaymentRequest');
const { requireUserAuth, optionalUserAuth, requireAdmin } = require('../middleware/firebaseAuth');
const {
  EXAM_FEE_CATEGORIES,
  isExamExpiredBySchedule,
  pruneOrphanExamConfigsSafe,
  resolveServerAmountPaise,
  getEffectiveFillupChargePaise,
  buildAllExamPricingCatalog,
} = require('../services/paymentPriceConfig');
const {
  getRazorpayMode,
  createOrder,
  createRefund,
  verifyPaymentSignature,
  verifyWebhookSignature,
} = require('../services/razorpayService');
const {
  normalizeBookingCollection,
  getCanonicalServiceType,
  findBookingRecord,
  syncBookingPaymentState,
} = require('../services/bookingLookupService');
const {
  getOrCreateToolsConfig,
  activateOrExtendToolsSubscription,
} = require('../services/toolsSubscriptionService');

const router = express.Router();

const isObjectId = (val) => /^[0-9a-fA-F]{24}$/.test(String(val || ''));
const isValidOrderId = (val) => /^order_[A-Za-z0-9]{6,64}$/.test(String(val || ''));
const isValidPayId = (val) => /^pay_[A-Za-z0-9]{6,64}$/.test(String(val || ''));
const isValidSigHex = (val) => /^[a-fA-F0-9]{64}$/.test(String(val || ''));

const sanitizeText = (value, maxLen = 200) =>
  String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);

const createOrderLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.PAYMENT_ORDER_RATE_LIMIT || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many payment order attempts. Please wait a few minutes.' },
});

const verifyLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.PAYMENT_VERIFY_RATE_LIMIT || 40),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many verification attempts. Please wait a few minutes.' },
});

const webhookLimiter = rateLimit({
  windowMs: 5 * 60_000,
  max: Number(process.env.PAYMENT_WEBHOOK_RATE_LIMIT || 200),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many webhook requests.' },
});

const adminRefundLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.PAYMENT_REFUND_RATE_LIMIT || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many refund requests. Please wait.' },
});

function sanitizePaymentForStudent(doc = {}) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const canonicalCollection =
    normalizeBookingCollection(plain.bookingCollection, plain.serviceType) ||
    plain.bookingCollection ||
    '';
  const canonicalServiceType = getCanonicalServiceType(canonicalCollection, plain.serviceType);
  return {
    paymentId: plain.paymentId,
    bookingId: plain.bookingId,
    bookingCollection: canonicalCollection,
    serviceType: canonicalServiceType,
    studentUid: plain.studentUid || plain.userId || '',
    userId: plain.userId || plain.studentUid || '',
    examId: plain.examId || '',
    exam: plain.exam || '',
    category: plain.category || 'General',
    formFeePaise: Number(plain.formFeePaise || 0),
    fillupChargePaise: Number(plain.fillupChargePaise || 0),
    institute: plain.institute || 'Online',
    amount: plain.amount,
    currency: plain.currency || 'INR',
    status: plain.status,
    method: plain.method || '',
    source: plain.source || 'online',
    razorpayOrderId: plain.razorpayOrderId || '',
    razorpayPaymentId: plain.razorpayPaymentId || '',
    failureReason: plain.failureReason || '',
    paidAt: plain.paidAt || null,
    failedAt: plain.failedAt || null,
    refundedAt: plain.refundedAt || null,
    refundAmount: plain.refundAmount || 0,
    refundReason: plain.refundReason || '',
    createdAt: plain.createdAt || null,
    updatedAt: plain.updatedAt || null,
  };
}

async function findExamDocSafe({ examId = '', serviceType = '', exam = '' } = {}) {
  if (mongoose.connection.readyState !== 1 && process.env.NODE_ENV !== 'test') return null;
  try {
    const cleanId = sanitizeText(examId, 120);
    if (cleanId && isObjectId(cleanId)) {
      const byId = await Exam.findById(cleanId).select('title examName slug feeBreakdown fees category').lean();
      if (byId) return byId;
    }
    const label = sanitizeText(exam || serviceType, 160);
    if (!label) return null;
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return await Exam.findOne({
      $or: [
        { title: new RegExp(`^${escaped}$`, 'i') },
        { examName: new RegExp(`^${escaped}$`, 'i') },
        { slug: label.toLowerCase() },
      ],
    })
      .select('title examName slug feeBreakdown fees category')
      .lean();
  } catch (_) {
    return null;
  }
}

async function fetchLiveExamFlagsSafe(appLocalsFirestore = null) {
  if (process.env.NODE_ENV === 'test') return null;
  try {
    const db = appLocalsFirestore || (admin.apps?.length ? admin.firestore() : null);
    if (!db) return null;
    const [liveSnap, ctrlSnap] = await Promise.all([
      db.collection('Settings').doc('LiveExams').get().catch(() => null),
      db.collection('PlatformSettings').doc('examControls').get().catch(() => null),
    ]);
    const merged = {
      ...(liveSnap?.exists ? liveSnap.data() || {} : {}),
      ...(ctrlSnap?.exists ? ctrlSnap.data() || {} : {}),
    };
    return Object.keys(merged).length > 0 ? merged : null;
  } catch (_) {
    return null;
  }
}

// ============================================================================
// 0. GET /api/payments/pricing (Public live exam list + category fee breakdown)
// ============================================================================
router.get('/pricing', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const [rawExams, configDoc, liveExamFlags] = await Promise.all([
      mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test'
        ? Exam.find({ status: { $ne: 'Expired' }, isPublished: { $ne: false } })
            .select('_id title examName conductingBody board department slug category displayStatus stageStatus status isPublished feeBreakdown fees lastDate examDate isFeatured updatedAt')
            .sort({ isFeatured: -1, updatedAt: -1 })
            .limit(500)
            .lean()
        : Promise.resolve([]),
      PaymentConfig.findOne({ key: 'default' }).lean().catch(() => null),
      fetchLiveExamFlagsSafe(req.app?.locals?.firestore),
    ]);

    const exams = (Array.isArray(rawExams) ? rawExams : []).filter(
      (ex) => !isExamExpiredBySchedule(ex)
    );

    if (mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test') {
      pruneOrphanExamConfigsSafe({ ExamModel: Exam, PaymentConfigModel: PaymentConfig, configDoc }).catch(() => null);
    }

    const catalog = buildAllExamPricingCatalog({
      exams,
      configDoc,
      liveExamFlags,
      respectLiveFlags: true,
    });
    return res.status(200).json({
      success: true,
      mode: getRazorpayMode(),
      liveExamFlags: liveExamFlags || null,
      categories: EXAM_FEE_CATEGORIES,
      defaultFillupChargePaise: getEffectiveFillupChargePaise(configDoc),
      exams: catalog,
    });
  } catch (err) {
    console.error('Fetch pricing error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to load exam fee pricing.' });
  }
});

// ============================================================================
// 1. POST /api/payments/create-order (Student, email-verified Firebase user)
//    - Server calculates price strictly from price config; ignores req.body.amount
//    - Verifies booking exists and belongs to req.user.uid
//    - Returns ONLY { success: true, orderId, keyId }
// ============================================================================
router.post('/create-order', requireUserAuth, createOrderLimiter, async (req, res) => {
  try {
    const bookingId = sanitizeText(req.body?.bookingId, 160);
    const bookingCollection = sanitizeText(req.body?.bookingCollection, 80);
    const requestedServiceType = sanitizeText(req.body?.serviceType, 120);
    const requestedExamId = sanitizeText(req.body?.examId, 120);
    const requestedCategory = sanitizeText(req.body?.category, 60);

    if (!bookingId) {
      return res.status(400).json({ success: false, message: 'bookingId is required.' });
    }

    const booking = await findBookingRecord({
      bookingId,
      bookingCollection,
      serviceType: requestedServiceType,
      firestore: req.app?.locals?.firestore || null,
    });

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    if (!booking.ownerUid || booking.ownerUid !== String(req.user.uid)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: this booking does not belong to your account.',
      });
    }

    const bookingStatusLower = String(booking.status || '').trim().toLowerCase();
    if (['cancelled', 'canceled', 'rejected', 'failed', 'absent', 'busytimeout'].includes(bookingStatusLower)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot create a payment order for a cancelled booking.',
      });
    }

    const cleanAssigneeName = (v) => {
      const s = String(v || '').trim();
      return s.toLowerCase() === 'unassigned' ? '' : s;
    };
    const assignedAgentName =
      cleanAssigneeName(booking.assignedAgentName) ||
      cleanAssigneeName(booking.rawRecord?.assignedAgentName) ||
      cleanAssigneeName(booking.rawRecord?.assignedTo) ||
      cleanAssigneeName(booking.rawRecord?.acceptedAgentName);
    const assignedAgentId = String(
      booking.assignedAgentId || booking.rawRecord?.assignedAgentId || ''
    ).trim();
    const isExpertAssigned = Boolean(
      assignedAgentId ||
        assignedAgentName ||
        ['accepted', 'confirmed', 'in progress', 'in_progress', 'arrived', 'completed', 'filled'].includes(
          bookingStatusLower
        )
    );
    if (!isExpertAssigned) {
      return res.status(400).json({
        success: false,
        code: 'EXPERT_NOT_ASSIGNED',
        message: 'Payment opens once an expert is assigned to your form booking.',
      });
    }

    const existingPaid = await Payment.findOne({
      bookingId: booking.bookingId,
      status: 'paid',
    })
      .select('_id')
      .lean();

    if (existingPaid || booking.paymentStatus.toLowerCase() === 'paid') {
      return res.status(409).json({
        success: false,
        message: 'This booking has already been paid.',
      });
    }

    const effectiveExamId = requestedExamId || booking.examId || '';
    const effectiveCategory = requestedCategory || booking.category || 'General';
    const canonicalServiceType = getCanonicalServiceType(
      booking.bookingCollection,
      requestedServiceType || booking.serviceType
    );
    const genericSystemTokens = new Set(['live', 'live_connect', 'live_request', 'slot', 'slot_booking', 'application', 'form']);
    const pricingServiceLabel =
      requestedServiceType && !genericSystemTokens.has(requestedServiceType.toLowerCase())
        ? requestedServiceType
        : booking.exam || booking.serviceType || 'Form Filling';

    const [configDoc, examDoc] = await Promise.all([
      PaymentConfig.findOne({ key: 'default' }).lean().catch(() => null),
      findExamDocSafe({ examId: effectiveExamId, serviceType: pricingServiceLabel, exam: booking.exam }),
    ]);

    const {
      amountPaise,
      formFeePaise,
      fillupChargePaise,
      category: resolvedCategory,
      examId: resolvedExamId,
      examTitle,
    } = resolveServerAmountPaise({
      serviceType: pricingServiceLabel,
      exam: booking.exam || pricingServiceLabel,
      examId: effectiveExamId,
      category: effectiveCategory,
      examDoc,
      configDoc,
    });

    if (!Number.isInteger(amountPaise) || amountPaise < 100) {
      return res.status(400).json({ success: false, message: 'Invalid server fee configuration.' });
    }

    const paymentId = `PAY-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const { order, keyId } = await createOrder({
      amountPaise,
      currency: 'INR',
      receipt: paymentId,
      notes: {
        paymentId,
        bookingId: booking.bookingId,
        serviceType: canonicalServiceType,
        category: resolvedCategory,
      },
    });

    await Payment.create({
      paymentId,
      razorpayOrderId: order.id,
      studentUid: String(req.user.uid),
      userId: String(req.user.uid),
      bookingId: booking.bookingId,
      bookingCollection: booking.bookingCollection || '',
      serviceType: canonicalServiceType,
      examId: resolvedExamId,
      exam: booking.exam || examTitle || pricingServiceLabel,
      category: resolvedCategory,
      formFeePaise,
      fillupChargePaise,
      institute: booking.institute || 'Online',
      assignedAgentId: booking.assignedAgentId || '',
      assignedAgentName: booking.assignedAgentName || '',
      amount: amountPaise,
      currency: 'INR',
      status: 'created',
      source: 'online',
      auditLog: [
        {
          action: 'order_created',
          actorUid: String(req.user.uid),
          actorRole: 'student',
          source: 'online',
          at: new Date(),
        },
      ],
    });

    return res.status(201).json({
      success: true,
      orderId: order.id,
      order_id: order.id,
      amount: order.amount,
      formFeePaise,
      fillupChargePaise,
      category: resolvedCategory,
      examId: resolvedExamId,
      currency: order.currency || 'INR',
      keyId,
    });
  } catch (err) {
    const status = err.status || 500;
    console.error('Payment create-order error:', err?.message || 'error');
    return res.status(status).json({
      success: false,
      message: status < 500 ? err.message : 'Unable to initialize payment order.',
    });
  }
});

// ============================================================================
// 2. POST /api/payments/verify (and alias /verify-payment)
//    - Verifies ownership & HMAC SHA256 signature of order_id|payment_id
//    - Idempotently marks status='paid' at most once
// ============================================================================
async function handleVerifyPayment(req, res) {
  try {
    const orderId = sanitizeText(req.body?.razorpay_order_id || req.body?.orderId, 120);
    const razorpayPaymentId = sanitizeText(req.body?.razorpay_payment_id || req.body?.razorpayPaymentId, 120);
    const signature = sanitizeText(req.body?.razorpay_signature || req.body?.signature, 160);

    if (!isValidOrderId(orderId) || !isValidPayId(razorpayPaymentId) || !isValidSigHex(signature)) {
      return res.status(400).json({ success: false, message: 'Invalid Razorpay verification payload.' });
    }

    const payment = await Payment.findOne({ razorpayOrderId: orderId });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment order not found.' });
    }

    if (payment.studentUid !== String(req.user.uid)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: this payment order does not belong to your account.',
      });
    }

    let sigOk = false;
    try {
      sigOk = verifyPaymentSignature({
        orderId,
        paymentId: razorpayPaymentId,
        signature,
      });
    } catch (cfgErr) {
      return res.status(cfgErr.status || 503).json({
        success: false,
        message: cfgErr.message,
      });
    }

    if (!sigOk) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
    }

    if (payment.status === 'paid' || payment.status === 'refunded') {
      return res.status(200).json({
        success: true,
        alreadyPaid: true,
        payment: sanitizePaymentForStudent(payment),
      });
    }

    const now = new Date();
    const updated = await Payment.findOneAndUpdate(
      { _id: payment._id, status: { $in: ['created', 'failed'] } },
      {
        $set: {
          status: 'paid',
          razorpayPaymentId,
          razorpaySignatureVerified: true,
          method: payment.method || 'online',
          paidAt: now,
          failureReason: '',
        },
        $push: {
          auditLog: {
            action: 'verified_client',
            actorUid: String(req.user.uid),
            actorRole: 'student',
            source: 'online',
            at: now,
          },
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      const current = await Payment.findById(payment._id).lean();
      return res.status(200).json({
        success: true,
        alreadyPaid: true,
        payment: sanitizePaymentForStudent(current),
      });
    }

    await syncBookingPaymentState({
      bookingId: updated.bookingId,
      bookingCollection: updated.bookingCollection,
      paymentStatus: 'Paid',
      amountPaise: updated.amount,
      formFeePaise: updated.formFeePaise,
      fillupChargePaise: updated.fillupChargePaise,
      category: updated.category,
      method: updated.method,
      paymentId: updated.paymentId,
      source: updated.source,
      firestore: req.app?.locals?.firestore || null,
    });

    return res.status(200).json({
      success: true,
      alreadyPaid: false,
      payment: sanitizePaymentForStudent(updated),
    });
  } catch (err) {
    console.error('Payment verify error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Payment verification failed.' });
  }
}

router.post('/verify', requireUserAuth, verifyLimiter, handleVerifyPayment);
router.post('/verify-payment', requireUserAuth, verifyLimiter, handleVerifyPayment);

// ============================================================================
// CUSTOM SHAREABLE PAYMENT REQUEST LINKS (/pay/:requestId)
// ============================================================================
function maskStudentName(name = '') {
  const clean = String(name || '').trim();
  if (!clean) return '';
  return clean
    .split(/\s+/)
    .map((part) => (part.length <= 2 ? `${part[0]}*` : `${part.slice(0, 2)}${'*'.repeat(Math.min(part.length - 2, 4))}`))
    .join(' ');
}

function serializePublicPaymentRequest(doc = {}, paymentDoc = null) {
  return {
    requestId: doc.requestId,
    title: doc.title,
    exam: doc.exam || doc.title,
    category: doc.category || 'General',
    formFeePaise: Number(doc.formFeePaise || 0),
    fillupChargePaise: Number(doc.fillupChargePaise || 0),
    amountPaise: Number(doc.amountPaise || 0),
    note: doc.note || '',
    status: doc.status || 'pending',
    maskedStudentName: maskStudentName(doc.studentName),
    paidAt: doc.paidAt || null,
    createdAt: doc.createdAt || null,
    payment: paymentDoc ? sanitizePaymentForStudent(paymentDoc) : null,
  };
}

router.get('/request/:requestId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const requestId = sanitizeText(req.params.requestId, 80);
    if (!requestId) {
      return res.status(400).json({ success: false, message: 'Invalid payment request ID.' });
    }
    const doc = await CustomPaymentRequest.findOne({ requestId }).lean();
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Payment request not found.' });
    }
    const paidDoc = doc.paymentId
      ? await Payment.findOne({ paymentId: doc.paymentId }).lean().catch(() => null)
      : null;
    return res.status(200).json({
      success: true,
      request: serializePublicPaymentRequest(doc, paidDoc),
    });
  } catch (err) {
    console.error('Get custom payment request error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to load payment request.' });
  }
});

router.post('/request/:requestId/create-order', optionalUserAuth, createOrderLimiter, async (req, res) => {
  try {
    const requestId = sanitizeText(req.params.requestId, 80);
    const reqDoc = await CustomPaymentRequest.findOne({ requestId }).lean();
    if (!reqDoc) {
      return res.status(404).json({ success: false, message: 'Payment request not found.' });
    }
    if (reqDoc.status === 'paid') {
      return res.status(409).json({ success: false, message: 'This payment request is already paid.' });
    }
    if (reqDoc.status === 'cancelled') {
      return res.status(400).json({ success: false, message: 'This payment request was cancelled.' });
    }

    const amountPaise = Number(reqDoc.amountPaise);
    if (!Number.isInteger(amountPaise) || amountPaise < 100) {
      return res.status(400).json({ success: false, message: 'Invalid amount configured on payment request.' });
    }

    const paymentId = `PAY-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const { order, keyId } = await createOrder({
      amountPaise,
      currency: 'INR',
      receipt: paymentId,
      notes: {
        paymentId,
        requestId: reqDoc.requestId,
        exam: reqDoc.exam || reqDoc.title,
        category: reqDoc.category || 'General',
      },
    });

    const actorUid = req.user?.uid ? String(req.user.uid) : `paylink_${reqDoc.requestId}`;

    await Payment.create({
      paymentId,
      razorpayOrderId: order.id,
      studentUid: actorUid,
      bookingId: reqDoc.requestId,
      bookingCollection: 'CustomPaymentRequest',
      serviceType: reqDoc.title,
      examId: reqDoc.examId || '',
      exam: reqDoc.exam || reqDoc.title,
      category: reqDoc.category || 'General',
      formFeePaise: Number(reqDoc.formFeePaise || 0),
      fillupChargePaise: Number(reqDoc.fillupChargePaise || 0),
      institute: 'Online Payment Link',
      assignedAgentId: reqDoc.createdByUid || '',
      assignedAgentName: reqDoc.createdByEmail || 'Admin',
      amount: amountPaise,
      currency: 'INR',
      status: 'created',
      source: 'online',
      auditLog: [
        {
          action: 'order_created_link',
          actorUid,
          actorRole: req.user?.uid ? 'student' : 'paylink',
          source: 'online',
          at: new Date(),
        },
      ],
    });

    return res.status(201).json({
      success: true,
      orderId: order.id,
      order_id: order.id,
      amount: order.amount,
      formFeePaise: Number(reqDoc.formFeePaise || 0),
      fillupChargePaise: Number(reqDoc.fillupChargePaise || 0),
      category: reqDoc.category || 'General',
      currency: order.currency || 'INR',
      keyId,
    });
  } catch (err) {
    const status = err.status || 500;
    console.error('Custom link create-order error:', err?.message || 'error');
    return res.status(status).json({
      success: false,
      message: status < 500 ? err.message : 'Unable to initialize payment order.',
    });
  }
});

router.post('/request/:requestId/verify', optionalUserAuth, verifyLimiter, async (req, res) => {
  try {
    const requestId = sanitizeText(req.params.requestId, 80);
    const orderId = sanitizeText(req.body?.razorpay_order_id || req.body?.orderId, 120);
    const razorpayPaymentId = sanitizeText(req.body?.razorpay_payment_id || req.body?.razorpayPaymentId, 120);
    const signature = sanitizeText(req.body?.razorpay_signature || req.body?.signature, 160);

    if (!requestId || !isValidOrderId(orderId) || !isValidPayId(razorpayPaymentId) || !isValidSigHex(signature)) {
      return res.status(400).json({ success: false, message: 'Invalid Razorpay verification payload.' });
    }

    const payment = await Payment.findOne({
      razorpayOrderId: orderId,
      bookingId: requestId,
      bookingCollection: 'CustomPaymentRequest',
    });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment order not found for this request.' });
    }

    let sigOk = false;
    try {
      sigOk = verifyPaymentSignature({ orderId, paymentId: razorpayPaymentId, signature });
    } catch (cfgErr) {
      return res.status(cfgErr.status || 503).json({ success: false, message: cfgErr.message });
    }
    if (!sigOk) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
    }

    if (payment.status === 'paid' || payment.status === 'refunded') {
      return res.status(200).json({
        success: true,
        alreadyPaid: true,
        payment: sanitizePaymentForStudent(payment),
      });
    }

    const now = new Date();
    const updated = await Payment.findOneAndUpdate(
      { _id: payment._id, status: { $in: ['created', 'failed'] } },
      {
        $set: {
          status: 'paid',
          razorpayPaymentId,
          razorpaySignatureVerified: true,
          method: payment.method || 'online',
          paidAt: now,
          failureReason: '',
        },
        $push: {
          auditLog: {
            action: 'verified_paylink_client',
            actorUid: req.user?.uid ? String(req.user.uid) : `paylink_${requestId}`,
            actorRole: req.user?.uid ? 'student' : 'paylink',
            source: 'online',
            at: now,
          },
        },
      },
      { returnDocument: 'after' }
    );

    const finalDoc = updated || (await Payment.findById(payment._id).lean());
    await CustomPaymentRequest.updateOne(
      { requestId },
      {
        $set: {
          status: 'paid',
          paymentId: finalDoc.paymentId,
          razorpayOrderId: orderId,
          razorpayPaymentId,
          paidAt: now,
        },
      }
    );

    return res.status(200).json({
      success: true,
      alreadyPaid: !updated,
      payment: sanitizePaymentForStudent(finalDoc),
    });
  } catch (err) {
    console.error('Custom link verify error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Payment verification failed.' });
  }
});

// ============================================================================
// 3. GET /api/payments/my (Student: view ONLY own payments, deduplicated cleanly)
// ============================================================================
router.get('/my', requireUserAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const docs = await Payment.find({ studentUid: String(req.user.uid) })
      .sort({ createdAt: -1 })
      .limit(150)
      .lean();

    const paidOrRefundedBookingIds = new Set();
    for (const d of docs) {
      if ((d.status === 'paid' || d.status === 'refunded') && d.bookingId) {
        paidOrRefundedBookingIds.add(String(d.bookingId));
      }
    }

    const seenUnpaidBookings = new Set();
    const cleanDocs = [];
    for (const d of docs) {
      const bKey = d.bookingId ? String(d.bookingId) : '';
      const isFinal = d.status === 'paid' || d.status === 'refunded';
      if (!isFinal && bKey) {
        if (paidOrRefundedBookingIds.has(bKey)) continue;
        if (seenUnpaidBookings.has(bKey)) continue;
        seenUnpaidBookings.add(bKey);
      }
      cleanDocs.push(d);
    }

    return res.status(200).json({
      success: true,
      payments: cleanDocs.map(sanitizePaymentForStudent),
    });
  } catch (err) {
    console.error('Fetch own payments error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to load payments.' });
  }
});

// ============================================================================
// 4. POST /api/payments/admin/:paymentId/refund (Admin only, server-verified)
// ============================================================================
router.post('/admin/:paymentId/refund', requireUserAuth, requireAdmin, adminRefundLimiter, async (req, res) => {
  try {
    const key = sanitizeText(req.params.paymentId, 120);
    const reason = sanitizeText(req.body?.reason, 400);

    if (!key) {
      return res.status(400).json({ success: false, message: 'paymentId is required.' });
    }
    if (!reason || reason.length < 3) {
      return res.status(400).json({ success: false, message: 'Refund reason (min 3 chars) is required.' });
    }

    const query = isObjectId(key)
      ? { $or: [{ _id: key }, { paymentId: key }, { razorpayPaymentId: key }] }
      : { $or: [{ paymentId: key }, { razorpayPaymentId: key }] };

    const payment = await Payment.findOne(query);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }
    if (payment.status === 'refunded') {
      return res.status(409).json({ success: false, message: 'Payment has already been refunded.' });
    }
    if (payment.status !== 'paid') {
      return res.status(400).json({ success: false, message: 'Only paid payments can be refunded.' });
    }

    const requestedRefundPaise =
      req.body?.amountPaise !== undefined ? Number(req.body.amountPaise) : payment.amount;

    if (
      !Number.isInteger(requestedRefundPaise) ||
      requestedRefundPaise < 100 ||
      requestedRefundPaise > payment.amount
    ) {
      return res.status(400).json({ success: false, message: 'Invalid refund amount in paise.' });
    }

    let refundId = `RFND-LOCAL-${Date.now()}`;
    if (payment.source === 'online') {
      if (!payment.razorpayPaymentId) {
        return res.status(400).json({
          success: false,
          message: 'Missing Razorpay payment ID for online refund.',
        });
      }
      const rzpRefund = await createRefund({
        razorpayPaymentId: payment.razorpayPaymentId,
        amountPaise: requestedRefundPaise,
        notes: {
          paymentId: payment.paymentId,
          reason,
        },
      });
      refundId = rzpRefund.id;
    }

    const now = new Date();
    const updated = await Payment.findOneAndUpdate(
      { _id: payment._id, status: 'paid' },
      {
        $set: {
          status: 'refunded',
          refundId,
          refundAmount: requestedRefundPaise,
          refundedAt: now,
          refundReason: reason,
        },
        $push: {
          auditLog: {
            action: 'refunded',
            actorUid: String(req.user.uid),
            actorRole: 'admin',
            reason,
            source: payment.source,
            at: now,
          },
        },
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      return res.status(409).json({ success: false, message: 'Refund state conflict.' });
    }

    await syncBookingPaymentState({
      bookingId: updated.bookingId,
      bookingCollection: updated.bookingCollection,
      paymentStatus: 'Refunded',
      amountPaise: updated.amount,
      method: updated.method,
      paymentId: updated.paymentId,
      source: updated.source,
      firestore: req.app?.locals?.firestore || null,
    });

    return res.status(200).json({
      success: true,
      message: 'Refund processed successfully.',
      payment: updated,
    });
  } catch (err) {
    const status = err.status || 500;
    console.error('Admin refund error:', err?.message || 'error');
    return res.status(status).json({
      success: false,
      message: status < 500 ? err.message : 'Refund processing failed.',
    });
  }
});

// ============================================================================
// 5. Webhook Handler (RAW BODY, mounted BEFORE express.json in index.js)
//    - Verifies X-Razorpay-Signature with RAZORPAY_WEBHOOK_SECRET
//    - Handles payment.captured & payment.failed idempotently
// ============================================================================
async function processWebhookEvent(req, res) {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : null;

    if (!rawBody || rawBody.length === 0) {
      return res.status(400).json({ success: false, message: 'Raw webhook payload is required.' });
    }

    const signature = sanitizeText(req.headers['x-razorpay-signature'], 160);
    if (!isValidSigHex(signature)) {
      return res.status(400).json({ success: false, message: 'Missing or malformed webhook signature.' });
    }

    let validSig = false;
    try {
      validSig = verifyWebhookSignature({ rawBody, signature });
    } catch (cfgErr) {
      return res.status(cfgErr.status || 503).json({ success: false, message: cfgErr.message });
    }

    if (!validSig) {
      return res.status(400).json({ success: false, message: 'Invalid webhook signature.' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (_) {
      return res.status(400).json({ success: false, message: 'Invalid JSON webhook body.' });
    }

    const eventName = sanitizeText(payload?.event, 80);
    if (!['payment.captured', 'order.paid', 'payment.failed'].includes(eventName)) {
      return res.status(200).json({ success: true, ignored: true });
    }

    const entity = payload?.payload?.payment?.entity || {};
    const orderEntity = payload?.payload?.order?.entity || {};
    const orderId = sanitizeText(entity.order_id || orderEntity.id, 120);
    const razorpayPaymentId = sanitizeText(entity.id, 120);
    const headerEventId = sanitizeText(req.headers['x-razorpay-event-id'], 120);
    const eventKey = headerEventId || (razorpayPaymentId ? `${eventName}:${razorpayPaymentId}` : '');

    if (!orderId && !razorpayPaymentId) {
      return res.status(400).json({ success: false, message: 'Webhook missing payment identifiers.' });
    }

    const lookupOr = [];
    if (orderId) lookupOr.push({ razorpayOrderId: orderId });
    if (razorpayPaymentId) lookupOr.push({ razorpayPaymentId });

    const payment = await Payment.findOne({ $or: lookupOr });
    if (!payment) {
      return res.status(200).json({ success: true, unmatched: true });
    }

    if (eventKey && Array.isArray(payment.processedWebhookEvents) && payment.processedWebhookEvents.includes(eventKey)) {
      return res.status(200).json({ success: true, duplicate: true });
    }

    const now = new Date();
    const method = sanitizeText(entity.method, 60);

    if (eventName === 'payment.captured' || eventName === 'order.paid') {
      const entityAmountRaw = entity.amount ?? orderEntity.amount_paid ?? orderEntity.amount;
      if (entityAmountRaw !== undefined && Number.isFinite(Number(entityAmountRaw))) {
        if (Number(entityAmountRaw) < Number(payment.amount)) {
          return res.status(400).json({ success: false, message: 'Webhook payment amount mismatch.' });
        }
      }
      const entityCurrency = entity.currency || orderEntity.currency;
      if (entityCurrency && String(entityCurrency).toUpperCase() !== String(payment.currency || 'INR').toUpperCase()) {
        return res.status(400).json({ success: false, message: 'Webhook currency mismatch.' });
      }

      // Idempotently mark paid (or attach webhook metadata if verify() already marked it paid)
      if (payment.status === 'paid' || payment.status === 'refunded') {
        if (eventKey) {
          await Payment.updateOne(
            { _id: payment._id, processedWebhookEvents: { $ne: eventKey } },
            {
              $addToSet: { processedWebhookEvents: eventKey },
              ...(method && (!payment.method || payment.method === 'online') ? { $set: { method } } : {}),
            }
          );
        }
        return res.status(200).json({ success: true, duplicate: true, status: payment.status });
      }

      const updateOps = {
        $set: {
          status: 'paid',
          ...(razorpayPaymentId ? { razorpayPaymentId } : {}),
          method: method || payment.method || 'online',
          paidAt: payment.paidAt || now,
          failureReason: '',
        },
        $push: {
          auditLog: {
            action: 'webhook_captured',
            actorUid: 'razorpay_webhook',
            actorRole: 'webhook',
            source: 'online',
            at: now,
          },
        },
      };
      if (eventKey) {
        updateOps.$addToSet = { processedWebhookEvents: eventKey };
      }

      const updated = await Payment.findOneAndUpdate(
        {
          _id: payment._id,
          status: { $in: ['created', 'failed'] },
          ...(eventKey ? { processedWebhookEvents: { $ne: eventKey } } : {}),
        },
        updateOps,
        { returnDocument: 'after' }
      );

      if (!updated) {
        return res.status(200).json({ success: true, duplicate: true });
      }

      if (
        (updated.bookingCollection === 'CustomPaymentRequest' ||
          updated.bookingCollection === 'Custom_Payment_Requests') &&
        updated.bookingId
      ) {
        await CustomPaymentRequest.updateOne(
          { requestId: updated.bookingId },
          {
            $set: {
              status: 'paid',
              paymentId: updated.paymentId,
              razorpayOrderId: updated.razorpayOrderId || orderId,
              razorpayPaymentId: updated.razorpayPaymentId || razorpayPaymentId,
              paidAt: now,
            },
          }
        ).catch(() => {});
        return res.status(200).json({ success: true, status: 'paid' });
      } else if (updated.bookingCollection === 'ToolsSubscription') {
        const subConfig = await getOrCreateToolsConfig();
        await activateOrExtendToolsSubscription({
          uid: updated.studentUid,
          durationDays: subConfig.durationDays,
          pricePaidPaise: updated.amount,
          planName: subConfig.planName,
          paymentId: updated.paymentId,
          orderId: updated.razorpayOrderId || orderId,
          grantedBy: 'razorpay',
          actorUid: 'razorpay_webhook',
          actorRole: 'webhook',
          grantNote: `Webhook payment ${updated.razorpayPaymentId || razorpayPaymentId}`,
          firestore: req.app?.locals?.firestore || null,
        }).catch(() => {});
        return res.status(200).json({ success: true, status: 'paid' });
      }

      await syncBookingPaymentState({
        bookingId: updated.bookingId,
        bookingCollection: updated.bookingCollection,
        paymentStatus: 'Paid',
        amountPaise: updated.amount,
        formFeePaise: updated.formFeePaise,
        fillupChargePaise: updated.fillupChargePaise,
        category: updated.category,
        method: updated.method,
        paymentId: updated.paymentId,
        source: updated.source,
        firestore: req.app?.locals?.firestore || null,
      });

      return res.status(200).json({ success: true, status: 'paid' });
    }

    // payment.failed — only update if still 'created' (never downgrade 'paid' / 'refunded')
    const failureReason = sanitizeText(
      entity.error_description || entity.error_reason || 'Payment failed',
      400
    );

    const failOps = {
      $set: {
        status: 'failed',
        ...(razorpayPaymentId ? { razorpayPaymentId } : {}),
        ...(method ? { method } : {}),
        failedAt: now,
        failureReason,
      },
      $push: {
        auditLog: {
          action: 'webhook_failed',
          actorUid: 'razorpay_webhook',
          actorRole: 'webhook',
          reason: failureReason,
          source: 'online',
          at: now,
        },
      },
    };
    if (eventKey) {
      failOps.$addToSet = { processedWebhookEvents: eventKey };
    }

    const failedUpdated = await Payment.findOneAndUpdate(
      {
        _id: payment._id,
        status: 'created',
        ...(eventKey ? { processedWebhookEvents: { $ne: eventKey } } : {}),
      },
      failOps,
      { returnDocument: 'after' }
    );

    if (!failedUpdated) {
      return res.status(200).json({ success: true, duplicate: true });
    }

    if (
      failedUpdated.bookingCollection === 'CustomPaymentRequest' ||
      failedUpdated.bookingCollection === 'Custom_Payment_Requests' ||
      failedUpdated.bookingCollection === 'ToolsSubscription'
    ) {
      return res.status(200).json({ success: true, status: 'failed' });
    }

    await syncBookingPaymentState({
      bookingId: failedUpdated.bookingId,
      bookingCollection: failedUpdated.bookingCollection,
      paymentStatus: 'Failed',
      amountPaise: failedUpdated.amount,
      method: failedUpdated.method,
      paymentId: failedUpdated.paymentId,
      source: failedUpdated.source,
      firestore: req.app?.locals?.firestore || null,
    });

    return res.status(200).json({ success: true, status: 'failed' });
  } catch (err) {
    console.error('Payment webhook error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Webhook processing error.' });
  }
}

router.use('/', require('./paymentDashboardRoutes'));

module.exports = router;
module.exports.webhookHandler = [webhookLimiter, processWebhookEvent];
module.exports.sanitizePaymentForStudent = sanitizePaymentForStudent;
