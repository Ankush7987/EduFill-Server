'use strict';

const crypto = require('crypto');
const express = require('express');
const admin = require('firebase-admin');
const rateLimit = require('express-rate-limit');
const Payment = require('../models/Payment');
const ToolsSubscriptionConfig = require('../models/ToolsSubscriptionConfig');
const { TOOL_IDS } = require('../models/ToolsSubscriptionConfig');
const ToolsSubscription = require('../models/ToolsSubscription');
const {
  optionalUserAuth,
  requireUserAuth,
  requireAdmin,
} = require('../middleware/firebaseAuth');
const { createOrder, verifyPaymentSignature } = require('../services/razorpayService');
const {
  sanitizeConfigDoc,
  getOrCreateToolsConfig,
  computeSubscriptionSnapshot,
  activateOrExtendToolsSubscription,
  mirrorToolsProToFirestore,
} = require('../services/toolsSubscriptionService');

const router = express.Router();

const isValidOrderId = (val) => /^order_[A-Za-z0-9]{6,40}$/.test(String(val || '').trim());
const isValidPayId = (val) => /^pay_[A-Za-z0-9]{6,40}$/.test(String(val || '').trim());
const isValidSigHex = (val) => /^[0-9a-f]{64}$/i.test(String(val || '').trim());

const sanitizeText = (value, maxLen = 200) =>
  String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);

const orderLimiter = rateLimit({
  windowMs: 60_000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many subscription checkout attempts. Please wait a moment.' },
});

const verifyLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many verification attempts. Please wait a moment.' },
});

// ============================================================================
// GET /api/tools-subscription/status
// Public-safe when logged out; includes personal subscription & trial counts when logged in
// ============================================================================
router.get('/status', optionalUserAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const config = await getOrCreateToolsConfig();
    const uid = req.user?.uid ? String(req.user.uid) : '';
    const subDoc = uid ? await ToolsSubscription.findOne({ uid }).lean().catch(() => null) : null;
    const snapshot = computeSubscriptionSnapshot(subDoc, config);
    return res.status(200).json({
      success: true,
      ...snapshot,
    });
  } catch (err) {
    console.error('Tools subscription status error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Unable to fetch subscription status.' });
  }
});

// ============================================================================
// POST /api/tools-subscription/record-download
// Authorizes and logs a download for Pro subscribers or free-trial users
// ============================================================================
router.post('/record-download', requireUserAuth, async (req, res) => {
  try {
    const uid = String(req.user.uid);
    const toolId = sanitizeText(req.body?.toolId, 40);
    if (!TOOL_IDS.includes(toolId)) {
      return res.status(400).json({ success: false, message: 'Invalid smart tool identifier.' });
    }

    const config = await getOrCreateToolsConfig();
    const existing = await ToolsSubscription.findOne({ uid }).lean().catch(() => null);
    const snapshot = computeSubscriptionSnapshot(existing, config);
    const toolAccess = snapshot.perToolAccess[toolId];

    if (!toolAccess?.canDownload) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'Subscribe to Edufills Smart Tools Pro to download unlocked HD outputs.',
        ...snapshot,
      });
    }

    const now = new Date();
    const incFields = {
      totalDownloadsCount: 1,
      ...(!snapshot.subscription.isSubscribed && toolAccess.requiresSubscription ? { freeDownloadsUsed: 1 } : {}),
    };

    const updated = await ToolsSubscription.findOneAndUpdate(
      { uid },
      {
        $setOnInsert: {
          uid,
          status: 'none',
          planName: config.planName,
        },
        $set: {
          ...(req.user.email ? { email: String(req.user.email).toLowerCase() } : {}),
          ...(req.user.name ? { name: sanitizeText(req.user.name, 140) } : {}),
          lastToolUsed: toolId,
          lastDownloadAt: now,
        },
        $inc: incFields,
      },
      { upsert: true, returnDocument: 'after' }
    );

    return res.status(200).json({
      success: true,
      ...computeSubscriptionSnapshot(updated.toObject ? updated.toObject() : updated, config),
    });
  } catch (err) {
    console.error('Record tool download error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Could not authorize download.' });
  }
});

// ============================================================================
// POST /api/tools-subscription/create-order
// Creates authoritative server-priced Razorpay order for Monthly Smart Tools Pass
// ============================================================================
router.post('/create-order', requireUserAuth, orderLimiter, async (req, res) => {
  try {
    const uid = String(req.user.uid);
    const config = await getOrCreateToolsConfig();

    if (!config.enabled) {
      return res.status(400).json({
        success: false,
        message: 'Smart Tools are currently unlocked for free by the administrator.',
      });
    }

    const amountPaise = Number(config.monthlyPricePaise);
    if (!Number.isInteger(amountPaise) || amountPaise < 100) {
      return res.status(400).json({ success: false, message: 'Invalid subscription pricing configured.' });
    }

    const paymentId = `TOOLPRO-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const bookingId = `TOOLSPRO:${uid}`;

    const { order, keyId } = await createOrder({
      amountPaise,
      currency: 'INR',
      receipt: paymentId,
      notes: {
        paymentId,
        bookingId,
        serviceType: 'Tools Subscription',
        planName: config.planName,
        durationDays: String(config.durationDays),
        studentUid: uid,
      },
    });

    await Payment.create({
      paymentId,
      razorpayOrderId: order.id,
      studentUid: uid,
      userId: uid,
      bookingId,
      bookingCollection: 'ToolsSubscription',
      serviceType: 'Tools Subscription',
      examId: 'tools-pro-monthly',
      exam: `${config.planName} (${config.durationDays} Days)`,
      category: 'Subscription',
      formFeePaise: 0,
      fillupChargePaise: amountPaise,
      institute: 'Online App',
      amount: amountPaise,
      currency: 'INR',
      status: 'created',
      source: 'online',
      auditLog: [
        {
          action: 'subscription_order_created',
          actorUid: uid,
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
      currency: order.currency || 'INR',
      keyId,
      planName: config.planName,
      durationDays: config.durationDays,
    });
  } catch (err) {
    const status = err.status || 500;
    console.error('Tools subscription create-order error:', err?.message || err);
    return res.status(status).json({
      success: false,
      message: status < 500 ? err.message : 'Unable to start subscription checkout.',
    });
  }
});

// ============================================================================
// POST /api/tools-subscription/verify
// Verifies Razorpay signature & activates/extends user's Monthly Pro Pass
// ============================================================================
router.post('/verify', requireUserAuth, verifyLimiter, async (req, res) => {
  try {
    const uid = String(req.user.uid);
    const orderId = sanitizeText(req.body?.razorpay_order_id || req.body?.orderId, 120);
    const razorpayPaymentId = sanitizeText(req.body?.razorpay_payment_id || req.body?.razorpayPaymentId, 120);
    const signature = sanitizeText(req.body?.razorpay_signature || req.body?.signature, 160);

    if (!isValidOrderId(orderId) || !isValidPayId(razorpayPaymentId) || !isValidSigHex(signature)) {
      return res.status(400).json({ success: false, message: 'Invalid Razorpay verification payload.' });
    }

    const payment = await Payment.findOne({ razorpayOrderId: orderId });
    if (!payment || payment.bookingCollection !== 'ToolsSubscription') {
      return res.status(404).json({ success: false, message: 'Subscription payment order not found.' });
    }

    if (payment.studentUid !== uid) {
      return res.status(403).json({ success: false, message: 'You do not own this payment order.' });
    }

    const sigOk = verifyPaymentSignature({ orderId, paymentId: razorpayPaymentId, signature });
    if (!sigOk) {
      await Payment.updateOne(
        { _id: payment._id, status: 'created' },
        {
          $set: { status: 'failed', failedAt: new Date(), failureReason: 'Invalid Razorpay signature' },
        }
      );
      return res.status(400).json({ success: false, message: 'Payment signature verification failed.' });
    }

    const now = new Date();
    const updatedPayment = await Payment.findOneAndUpdate(
      { _id: payment._id, status: { $in: ['created', 'failed'] } },
      {
        $set: {
          status: 'paid',
          razorpayPaymentId,
          razorpaySignatureVerified: true,
          method: 'online',
          paidAt: now,
          failureReason: '',
        },
        $push: {
          auditLog: {
            action: 'subscription_payment_verified',
            actorUid: uid,
            actorRole: 'student',
            source: 'online',
            at: now,
          },
        },
      },
      { returnDocument: 'after' }
    );

    const config = await getOrCreateToolsConfig();
    const subDoc = await activateOrExtendToolsSubscription({
      uid,
      email: req.user.email || '',
      name: req.user.name || '',
      durationDays: config.durationDays,
      pricePaidPaise: payment.amount,
      planName: config.planName,
      paymentId: payment.paymentId,
      orderId: payment.razorpayOrderId,
      grantedBy: 'razorpay',
      actorUid: uid,
      actorRole: 'student',
      grantNote: `Razorpay payment ${razorpayPaymentId}`,
      firestore: req.app?.locals?.firestore || null,
    });

    const snapshot = computeSubscriptionSnapshot(subDoc.toObject ? subDoc.toObject() : subDoc, config);
    return res.status(200).json({
      success: true,
      alreadyPaid: !updatedPayment,
      payment: {
        paymentId: payment.paymentId,
        amount: payment.amount,
        status: 'paid',
        razorpayPaymentId,
      },
      ...snapshot,
    });
  } catch (err) {
    console.error('Tools subscription verify error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Subscription payment verification failed.' });
  }
});

// ============================================================================
// ADMIN ROUTES (/api/tools-subscription/admin/*)
// ============================================================================
router.get('/admin/overview', requireUserAuth, requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const search = sanitizeText(req.query.search, 100).toLowerCase();
    const statusFilter = sanitizeText(req.query.status, 30).toLowerCase() || 'all';
    const [config, allSubs, paidSubPayments] = await Promise.all([
      getOrCreateToolsConfig(),
      ToolsSubscription.find({}).sort({ updatedAt: -1 }).limit(500).lean(),
      Payment.find({ bookingCollection: 'ToolsSubscription', status: 'paid' })
        .select('amount paidAt createdAt')
        .lean()
        .catch(() => []),
    ]);

    const nowMs = Date.now();
    let activeCount = 0;
    let expiredCount = 0;
    let revokedCount = 0;
    let totalDownloads = 0;

    const normalizedList = allSubs.map((sub) => {
      const snap = computeSubscriptionSnapshot(sub, config);
      const effStatus = snap.subscription.status;
      if (effStatus === 'active') activeCount += 1;
      else if (effStatus === 'expired') expiredCount += 1;
      else if (effStatus === 'revoked') revokedCount += 1;
      totalDownloads += snap.subscription.totalDownloadsCount;
      return {
        ...sub,
        effectiveStatus: effStatus,
        daysLeft: snap.subscription.daysLeft,
      };
    });

    const filteredSubscribers = normalizedList.filter((item) => {
      if (statusFilter !== 'all' && item.effectiveStatus !== statusFilter) return false;
      if (search) {
        const hay = `${item.uid} ${item.email} ${item.name} ${item.phone} ${item.lastPaymentId}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const totalRevenuePaise = paidSubPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);

    return res.status(200).json({
      success: true,
      config,
      stats: {
        activeCount,
        expiredCount,
        revokedCount,
        totalTrackedUsers: normalizedList.length,
        totalDownloads,
        totalRevenuePaise,
      },
      subscribers: filteredSubscribers,
    });
  } catch (err) {
    console.error('Admin tools subscription overview error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to load Smart Tools subscription dashboard.' });
  }
});

router.put('/admin/config', requireUserAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const monthlyPricePaise = Number(body.monthlyPricePaise);
    const durationDays = Number(body.durationDays);
    const freeTrialDownloads = Number(body.freeTrialDownloads);

    if (!Number.isInteger(monthlyPricePaise) || monthlyPricePaise < 100 || monthlyPricePaise > 5000000) {
      return res.status(400).json({ success: false, message: 'Monthly price must be between ₹1 and ₹50,000.' });
    }
    if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 365) {
      return res.status(400).json({ success: false, message: 'Duration days must be between 1 and 365.' });
    }
    if (!Number.isInteger(freeTrialDownloads) || freeTrialDownloads < 0 || freeTrialDownloads > 100) {
      return res.status(400).json({ success: false, message: 'Free trial downloads must be between 0 and 100.' });
    }

    const lockedTools = Array.isArray(body.lockedTools)
      ? body.lockedTools.filter((t) => TOOL_IDS.includes(String(t)))
      : TOOL_IDS;

    const updated = await ToolsSubscriptionConfig.findOneAndUpdate(
      { key: 'default' },
      {
        $set: {
          enabled: Boolean(body.enabled),
          planName: sanitizeText(body.planName, 120) || 'Edufills Smart Tools Pro',
          tagline: sanitizeText(body.tagline, 200) || 'Unlimited HD downloads across all 4 Smart Exam Form Tools',
          monthlyPricePaise,
          durationDays,
          freeTrialDownloads,
          blurLockedPreviews: body.blurLockedPreviews !== false,
          lockedTools,
          updatedByUid: String(req.user.uid),
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return res.status(200).json({
      success: true,
      config: sanitizeConfigDoc(updated.toObject ? updated.toObject() : updated),
    });
  } catch (err) {
    console.error('Update tools subscription config error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to save subscription settings.' });
  }
});

router.post('/admin/grant', requireUserAuth, requireAdmin, async (req, res) => {
  try {
    const rawTarget = sanitizeText(req.body?.emailOrUid || req.body?.email || req.body?.uid, 160);
    const days = Number(req.body?.days || 30);
    const note = sanitizeText(req.body?.note || 'Granted manually by Admin', 300);

    if (!rawTarget) {
      return res.status(400).json({ success: false, message: 'Student email or Firebase UID is required.' });
    }
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return res.status(400).json({ success: false, message: 'Validity days must be between 1 and 365.' });
    }

    let uid = rawTarget;
    let email = '';
    let name = '';
    let phone = '';

    if (rawTarget.includes('@')) {
      email = rawTarget.toLowerCase();
      if (!admin.apps?.length) {
        return res.status(503).json({ success: false, message: 'Firebase Auth lookup unavailable.' });
      }
      const fbUser = await admin.auth().getUserByEmail(email).catch(() => null);
      if (!fbUser?.uid) {
        return res.status(404).json({
          success: false,
          message: `No registered student account found for email "${email}".`,
        });
      }
      uid = fbUser.uid;
      name = fbUser.displayName || '';
      phone = fbUser.phoneNumber || '';
    } else if (admin.apps?.length) {
      const fbUser = await admin.auth().getUser(uid).catch(() => null);
      if (fbUser) {
        email = fbUser.email || '';
        name = fbUser.displayName || '';
        phone = fbUser.phoneNumber || '';
      }
    }

    const config = await getOrCreateToolsConfig();
    const updated = await activateOrExtendToolsSubscription({
      uid,
      email,
      name,
      phone,
      durationDays: days,
      pricePaidPaise: 0,
      planName: config.planName,
      grantedBy: 'admin',
      actorUid: String(req.user.uid),
      actorRole: 'admin',
      grantNote: note,
      firestore: req.app?.locals?.firestore || null,
    });

    return res.status(200).json({
      success: true,
      message: `Granted ${days}-day Pro access to ${email || uid}.`,
      subscriber: updated,
    });
  } catch (err) {
    console.error('Admin grant tools subscription error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to grant Pro subscription.' });
  }
});

router.patch('/admin/:uid/status', requireUserAuth, requireAdmin, async (req, res) => {
  try {
    const uid = sanitizeText(req.params.uid, 128);
    const action = sanitizeText(req.body?.action, 30);
    if (!uid || !['revoke', 'extend', 'reset-trial'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Valid uid and action (revoke|extend|reset-trial) required.' });
    }

    const config = await getOrCreateToolsConfig();

    if (action === 'extend') {
      const days = Math.max(1, Math.min(365, Number(req.body?.days || config.durationDays || 30)));
      const updated = await activateOrExtendToolsSubscription({
        uid,
        durationDays: days,
        planName: config.planName,
        grantedBy: 'admin',
        actorUid: String(req.user.uid),
        actorRole: 'admin',
        grantNote: `Extended +${days} days by Admin`,
        firestore: req.app?.locals?.firestore || null,
      });
      return res.status(200).json({ success: true, subscriber: updated });
    }

    if (action === 'reset-trial') {
      const updated = await ToolsSubscription.findOneAndUpdate(
        { uid },
        {
          $set: { freeDownloadsUsed: 0 },
          $push: {
            auditLog: {
              action: 'trial_reset',
              actorUid: String(req.user.uid),
              actorRole: 'admin',
              note: 'Free trial downloads reset by Admin',
              at: new Date(),
            },
          },
        },
        { returnDocument: 'after' }
      );
      return res.status(200).json({ success: true, subscriber: updated });
    }

    const updated = await ToolsSubscription.findOneAndUpdate(
      { uid },
      {
        $set: {
          status: 'revoked',
          expiresAt: new Date(),
        },
        $push: {
          auditLog: {
            action: 'revoked',
            actorUid: String(req.user.uid),
            actorRole: 'admin',
            note: sanitizeText(req.body?.note || 'Revoked by Admin', 300),
            at: new Date(),
          },
        },
      },
      { returnDocument: 'after' }
    );

    await mirrorToolsProToFirestore({
      uid,
      isSubscribed: false,
      expiresAt: null,
      planName: config.planName,
      firestore: req.app?.locals?.firestore || null,
    });

    return res.status(200).json({ success: true, subscriber: updated });
  } catch (err) {
    console.error('Admin tools subscription action error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to update subscription status.' });
  }
});

module.exports = router;
