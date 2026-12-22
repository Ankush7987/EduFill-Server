'use strict';

const admin = require('firebase-admin');
const ToolsSubscriptionConfig = require('../models/ToolsSubscriptionConfig');
const { TOOL_IDS } = require('../models/ToolsSubscriptionConfig');
const ToolsSubscription = require('../models/ToolsSubscription');

const DEFAULT_CONFIG = {
  key: 'default',
  enabled: true,
  planName: 'Edufills Smart Tools Pro',
  tagline: 'Unlimited HD downloads across all 4 Smart Exam Form Tools',
  monthlyPricePaise: 4900,
  durationDays: 30,
  freeTrialDownloads: 0,
  blurLockedPreviews: true,
  lockedTools: [...TOOL_IDS],
};

function sanitizeConfigDoc(doc = null) {
  const src = doc || DEFAULT_CONFIG;
  const lockedToolsRaw = Array.isArray(src.lockedTools) ? src.lockedTools : TOOL_IDS;
  const lockedTools = lockedToolsRaw.filter((t) => TOOL_IDS.includes(String(t)));
  return {
    enabled: src.enabled !== false,
    planName: String(src.planName || DEFAULT_CONFIG.planName).trim() || DEFAULT_CONFIG.planName,
    tagline: String(src.tagline || DEFAULT_CONFIG.tagline).trim() || DEFAULT_CONFIG.tagline,
    monthlyPricePaise:
      Number.isFinite(Number(src.monthlyPricePaise)) && Number(src.monthlyPricePaise) >= 100
        ? Math.round(Number(src.monthlyPricePaise))
        : DEFAULT_CONFIG.monthlyPricePaise,
    durationDays:
      Number.isInteger(Number(src.durationDays)) && Number(src.durationDays) >= 1
        ? Number(src.durationDays)
        : DEFAULT_CONFIG.durationDays,
    freeTrialDownloads:
      Number.isInteger(Number(src.freeTrialDownloads)) && Number(src.freeTrialDownloads) >= 0
        ? Number(src.freeTrialDownloads)
        : DEFAULT_CONFIG.freeTrialDownloads,
    blurLockedPreviews: src.blurLockedPreviews !== false,
    lockedTools,
  };
}

async function getOrCreateToolsConfig() {
  const existing = await ToolsSubscriptionConfig.findOne({ key: 'default' }).lean().catch(() => null);
  if (existing) return sanitizeConfigDoc(existing);
  try {
    const created = await ToolsSubscriptionConfig.create({ ...DEFAULT_CONFIG });
    return sanitizeConfigDoc(created.toObject ? created.toObject() : created);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function computeSubscriptionSnapshot(subDoc = null, config = DEFAULT_CONFIG, now = new Date()) {
  const cleanConfig = sanitizeConfigDoc(config);
  const nowMs = now.getTime();
  const expiresMs = subDoc?.expiresAt ? new Date(subDoc.expiresAt).getTime() : 0;
  const rawStatus = String(subDoc?.status || 'none');
  const isActive = rawStatus === 'active' && Number.isFinite(expiresMs) && expiresMs > nowMs;
  const effectiveStatus = isActive
    ? 'active'
    : rawStatus === 'active' && expiresMs > 0 && expiresMs <= nowMs
      ? 'expired'
      : rawStatus || 'none';

  const daysLeft = isActive ? Math.max(1, Math.ceil((expiresMs - nowMs) / (24 * 60 * 60 * 1000))) : 0;
  const freeDownloadsUsed = Math.max(0, Number(subDoc?.freeDownloadsUsed || 0));
  const freeRemaining = Math.max(0, cleanConfig.freeTrialDownloads - freeDownloadsUsed);

  const perToolAccess = {};
  for (const toolId of TOOL_IDS) {
    const toolRequiresSub = cleanConfig.enabled && cleanConfig.lockedTools.includes(toolId);
    const canDownload = !toolRequiresSub || isActive || freeRemaining > 0;
    const shouldBlurPreview = toolRequiresSub && !isActive && freeRemaining <= 0 && cleanConfig.blurLockedPreviews;
    perToolAccess[toolId] = {
      requiresSubscription: toolRequiresSub,
      canDownload,
      shouldBlurPreview,
    };
  }

  return {
    config: cleanConfig,
    subscription: {
      uid: subDoc?.uid || '',
      isSubscribed: isActive,
      status: effectiveStatus,
      planName: subDoc?.planName || cleanConfig.planName,
      startedAt: subDoc?.startedAt || null,
      expiresAt: subDoc?.expiresAt || null,
      daysLeft,
      grantedBy: subDoc?.grantedBy || '',
      pricePaidPaise: Number(subDoc?.pricePaidPaise || 0),
      freeDownloadsUsed,
      freeRemaining,
      totalDownloadsCount: Math.max(0, Number(subDoc?.totalDownloadsCount || 0)),
    },
    perToolAccess,
  };
}

async function mirrorToolsProToFirestore({ uid, isSubscribed, expiresAt, planName, firestore = null }) {
  try {
    const db = firestore || (admin.apps?.length ? admin.firestore() : null);
    if (!db || !uid) return;
    const payload = {
      toolsProActive: Boolean(isSubscribed),
      toolsProPlan: planName || 'Edufills Smart Tools Pro',
      toolsProExpiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      updatedAt: new Date().toISOString(),
    };
    await Promise.allSettled([
      db.collection('users').doc(uid).set(payload, { merge: true }),
      db.collection('Users').doc(uid).set(payload, { merge: true }),
    ]);
  } catch {
    // Non-fatal mirror
  }
}

async function activateOrExtendToolsSubscription({
  uid,
  email = '',
  name = '',
  phone = '',
  durationDays = 30,
  pricePaidPaise = 0,
  planName = 'Edufills Smart Tools Pro',
  paymentId = '',
  orderId = '',
  grantedBy = 'razorpay',
  actorUid = '',
  actorRole = 'student',
  grantNote = '',
  firestore = null,
}) {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) throw new Error('User UID is required to activate Tools Pro.');

  const now = new Date();
  const safeDays = Math.max(1, Math.min(365, Math.round(Number(durationDays) || 30)));
  const existing = await ToolsSubscription.findOne({ uid: cleanUid }).lean().catch(() => null);

  // Prevent duplicate extension from the same payment/order
  if (paymentId && existing?.lastPaymentId && existing.lastPaymentId === paymentId) {
    return existing;
  }

  const existingExpMs = existing?.expiresAt ? new Date(existing.expiresAt).getTime() : 0;
  const isCurrentlyActive = existing?.status === 'active' && existingExpMs > now.getTime();
  const baseStartMs = isCurrentlyActive ? existingExpMs : now.getTime();
  const nextExpiresAt = new Date(baseStartMs + safeDays * 24 * 60 * 60 * 1000);

  const updateDoc = {
    $set: {
      uid: cleanUid,
      ...(email ? { email: String(email).trim().toLowerCase() } : {}),
      ...(name ? { name: String(name).trim().slice(0, 140) } : {}),
      ...(phone ? { phone: String(phone).trim().slice(0, 20) } : {}),
      status: 'active',
      planName: String(planName || DEFAULT_CONFIG.planName).trim(),
      pricePaidPaise: Number.isFinite(Number(pricePaidPaise)) ? Math.max(0, Math.round(Number(pricePaidPaise))) : 0,
      startedAt: isCurrentlyActive && existing?.startedAt ? existing.startedAt : now,
      expiresAt: nextExpiresAt,
      ...(paymentId ? { lastPaymentId: paymentId } : {}),
      ...(orderId ? { lastOrderId: orderId } : {}),
      grantedBy,
      ...(grantNote ? { grantNote: String(grantNote).trim().slice(0, 300) } : {}),
    },
    $push: {
      auditLog: {
        action: isCurrentlyActive ? 'extended' : 'activated',
        actorUid: actorUid || cleanUid,
        actorRole,
        note: grantNote || `Granted ${safeDays} days via ${grantedBy}`,
        at: now,
      },
    },
  };

  const updated = await ToolsSubscription.findOneAndUpdate(
    { uid: cleanUid },
    updateDoc,
    { upsert: true, returnDocument: 'after' }
  );

  await mirrorToolsProToFirestore({
    uid: cleanUid,
    isSubscribed: true,
    expiresAt: nextExpiresAt,
    planName,
    firestore,
  });

  return updated;
}

module.exports = {
  TOOL_IDS,
  DEFAULT_CONFIG,
  sanitizeConfigDoc,
  getOrCreateToolsConfig,
  computeSubscriptionSnapshot,
  activateOrExtendToolsSubscription,
  mirrorToolsProToFirestore,
};
