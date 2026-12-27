'use strict';

const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const express = require('express');
const admin = require('firebase-admin');
const rateLimit = require('express-rate-limit');
const FormChatSession = require('../models/FormChatSession');
const { requireUserAuth, isAdmin, isAgent } = require('../middleware/firebaseAuth');
const { findBookingRecord } = require('../services/bookingLookupService');
const { encryptSensitiveText, decryptSensitiveText } = require('../utils/otpCrypto');
const { verifyImageDataUrlMagicBytes } = require('../utils/fileSignature');

const router = express.Router();
const chatEvents = new EventEmitter();
chatEvents.setMaxListeners(500);

const STAGE_LABELS = {
  assigned: {
    step: 1,
    title: 'Expert Assigned',
    defaultNote: 'Expert assigned and reviewing your documents.',
  },
  filling_details: {
    step: 2,
    title: 'Filling Details',
    defaultNote: 'Personal, academic, and category details are being filled.',
  },
  docs_uploading: {
    step: 3,
    title: 'Uploading Docs',
    defaultNote: 'Photo, signature, and required documents are being uploaded.',
  },
  otp_verification: {
    step: 4,
    title: 'OTP & Preview Check',
    defaultNote: 'Final preview & OTP/fee verification in progress.',
  },
  submitted: {
    step: 5,
    title: 'Form Submitted',
    defaultNote: 'Your form has been submitted successfully!',
  },
};

const OTP_TTL_MS = 5 * 60 * 1000;
const ALLOWED_IMAGE_DATA_URL = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_IMAGE_DATA_LEN = 1_050_000; // ~750KB image binary

const sanitizeText = (val, maxLen = 1500) =>
  String(val ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, maxLen);

const chatReadLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.FORM_CHAT_READ_LIMIT || 90),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many chat refreshes. Please pause briefly.' },
});

const chatWriteLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.FORM_CHAT_WRITE_LIMIT || 35),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many messages sent. Please wait a few seconds.' },
});

const chatStreamLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.FORM_CHAT_STREAM_LIMIT || 40),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many stream reconnects. Please pause briefly.' },
});

function emitChatUpdate(bookingId) {
  if (!bookingId) return;
  chatEvents.emit(`session-updated:${String(bookingId)}`, {
    bookingId: String(bookingId),
    updatedAt: Date.now(),
  });
}

router.use(requireUserAuth);

async function resolveAndAuthorizeBooking(req, res) {
  const bookingId = sanitizeText(req.params.bookingId, 160);
  const bookingCollection = sanitizeText(req.query.collection || req.body?.bookingCollection || '', 80);
  if (!bookingId) {
    res.status(400).json({ success: false, message: 'Booking or Request ID is required.' });
    return null;
  }

  const booking = await findBookingRecord({
    bookingId,
    bookingCollection,
    firestore: req.app?.locals?.firestore || null,
  });

  if (!booking) {
    res.status(404).json({ success: false, message: 'Form session not found.' });
    return null;
  }

  const uid = String(req.user.uid || '');
  const adminUser = isAdmin(req.auth);
  const agentUser = isAgent(req.auth);
  const ownerUid = String(booking.ownerUid || booking.studentUid || '').trim();
  const isStudentOwner = Boolean(ownerUid && ownerUid === uid);
  const requestedRole = String(req.body?.viewAs || req.query?.as || '').trim().toLowerCase();

  let actorRole = null;
  if (requestedRole === 'student' && (isStudentOwner || adminUser)) {
    actorRole = 'student';
  } else if (requestedRole === 'agent' && (adminUser || agentUser)) {
    const empId = String(req.auth.employeeId || '').trim();
    const assignedId = String(booking.assignedAgentId || '').trim();
    if (!adminUser && assignedId && empId && assignedId !== empId && !isStudentOwner) {
      res.status(403).json({
        success: false,
        message: 'Access denied: this form session is assigned to another expert.',
      });
      return null;
    }
    actorRole = 'agent';
  } else if (isStudentOwner && !agentUser && !adminUser) {
    actorRole = 'student';
  } else if (adminUser) {
    actorRole = 'agent';
  } else if (agentUser) {
    const empId = String(req.auth.employeeId || '').trim();
    const assignedId = String(booking.assignedAgentId || '').trim();
    if (assignedId && empId && assignedId !== empId && !isStudentOwner) {
      res.status(403).json({
        success: false,
        message: 'Access denied: this form session is assigned to another expert.',
      });
      return null;
    }
    actorRole = 'agent';
  } else if (isStudentOwner) {
    actorRole = 'student';
  }

  if (!actorRole) {
    res.status(403).json({
      success: false,
      message: 'Access denied: you are not authorized to access this form chat.',
    });
    return null;
  }

  return { booking, actorRole, uid };
}

function maskOtp(rawOtp = '') {
  const str = String(rawOtp || '').trim();
  if (str.length <= 2) return '••••';
  return `${'•'.repeat(Math.max(4, str.length - 2))}${str.slice(-2)}`;
}

async function pulseFirestoreChatSignal(booking, extra = {}, firestoreOverride = null) {
  if (process.env.NODE_ENV === 'test' || !admin.apps?.length) return;
  try {
    const db = firestoreOverride || admin.firestore();
    const nowIso = new Date().toISOString();
    const patch = {
      lastChatAt: nowIso,
      ...extra,
    };

    const raw = booking?.rawRecord || {};
    const fsTargets = [];
    if (booking.bookingCollection === 'LiveRequest') {
      const fsId = String(raw.firebaseRequestId || booking.bookingId || '').trim();
      if (fsId) fsTargets.push(db.collection('Live_Form_Requests').doc(fsId));

      const mirrored = await db
        .collection('Other_Students')
        .where('liveRequestId', '==', booking.bookingId)
        .limit(3)
        .get()
        .catch(() => null);
      if (mirrored && !mirrored.empty) {
        mirrored.docs.forEach((d) => fsTargets.push(d.ref));
      }
    } else if (booking.bookingCollection) {
      fsTargets.push(db.collection(booking.bookingCollection).doc(booking.bookingId));
    }

    await Promise.allSettled(fsTargets.map((ref) => ref.set(patch, { merge: true })));
  } catch {
    // Non-blocking pulse
  }
}

function serializeSession(sessionDoc, booking, actorRole) {
  const plain = typeof sessionDoc.toObject === 'function' ? sessionDoc.toObject() : sessionDoc;
  const nowMs = Date.now();
  const isFormCompleted = ['completed', 'filled'].includes(
    String(booking?.status || booking?.rawRecord?.status || '').toLowerCase()
  );

  const staleOtpIds = [];
  const messages = (Array.isArray(plain.messages) ? plain.messages : []).map((msg) => {
    const normalizedRole = msg.senderRole === 'admin' ? 'agent' : msg.senderRole;
    const resolvedSenderName =
      normalizedRole === 'student'
        ? (msg.senderName && msg.senderName !== booking.assignedAgentName
            ? msg.senderName
            : booking.studentName || 'Student')
        : normalizedRole === 'agent'
          ? msg.senderName || booking.assignedAgentName || 'Edufills Expert'
          : msg.senderName || 'Edufills Secure Desk';

    const base = {
      msgId: msg.msgId,
      senderRole: normalizedRole,
      senderName: resolvedSenderName,
      kind: msg.kind || 'text',
      text: msg.text || '',
      imageDataUrl: msg.imageDataUrl || '',
      imageCaption: msg.imageCaption || '',
      createdAt: msg.createdAt,
    };

    if (msg.kind === 'otp') {
      const expiresMs = msg.otpExpiresAt ? new Date(msg.otpExpiresAt).getTime() : 0;
      const isConsumed = Boolean(msg.otpConsumedAt);
      const isExpired = isFormCompleted || !expiresMs || nowMs >= expiresMs;
      const otpStatus = isConsumed ? 'used' : isExpired ? 'expired' : 'active';
      const hasCipher = Boolean(msg.otpEncrypted?.cipher);

      if (otpStatus !== 'active' && hasCipher) {
        staleOtpIds.push(msg.msgId);
      }

      const decrypted =
        otpStatus === 'active' && hasCipher ? decryptSensitiveText(msg.otpEncrypted) : null;

      return {
        ...base,
        otpLabel: msg.otpLabel || 'Verification OTP',
        otpMasked: otpStatus === 'active' ? msg.otpMasked || '••••••' : '••••••',
        otpStatus,
        otpExpiresAt: msg.otpExpiresAt,
        expiresInSec: otpStatus === 'active' ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000)) : 0,
        otpValue: decrypted,
      };
    }

    return base;
  });

  // Lazily scrub expired/completed OTP ciphers so old secrets never sit in MongoDB
  if (staleOtpIds.length > 0 && plain._id) {
    FormChatSession.updateOne(
      { _id: plain._id },
      {
        $set: {
          'messages.$[elem].otpEncrypted': { iv: '', tag: '', cipher: '' },
          'messages.$[elem].otpMasked': '••••••',
        },
      },
      { arrayFilters: [{ 'elem.msgId': { $in: staleOtpIds } }] }
    ).catch(() => {});
  }

  const stageKey = isFormCompleted ? 'submitted' : plain.progressStage || 'assigned';
  const stageMeta = STAGE_LABELS[stageKey] || STAGE_LABELS.assigned;

  return {
    bookingId: booking.bookingId,
    bookingCollection: booking.bookingCollection,
    examTitle: booking.exam || plain.examTitle || 'Exam Form',
    studentName: booking.studentName || 'Student',
    agentName: booking.assignedAgentName || 'Edufills Expert',
    actorRole,
    progressStage: stageKey,
    progressStep: stageMeta.step,
    progressTitle: stageMeta.title,
    progressNote:
      stageKey === 'submitted' && plain.progressStage !== 'submitted'
        ? STAGE_LABELS.submitted.defaultNote
        : plain.progressNote || stageMeta.defaultNote,
    stages: Object.entries(STAGE_LABELS).map(([key, meta]) => ({
      key,
      step: meta.step,
      title: meta.title,
      completed: meta.step <= stageMeta.step,
      current: key === stageKey,
    })),
    messages,
    updatedAt: plain.updatedAt || new Date().toISOString(),
  };
}

async function getOrCreateSession(booking) {
  let session = await FormChatSession.findOne({ bookingId: booking.bookingId });
  if (!session) {
    try {
      session = await FormChatSession.create({
        bookingId: booking.bookingId,
        bookingCollection: booking.bookingCollection,
        studentUid: booking.ownerUid || booking.studentUid || '',
        assignedAgentId: booking.assignedAgentId || '',
        examTitle: booking.exam || 'Exam Form',
        progressStage: 'assigned',
        progressNote: STAGE_LABELS.assigned.defaultNote,
        messages: [
          {
            msgId: `sys_${crypto.randomBytes(6).toString('hex')}`,
            senderRole: 'system',
            senderName: 'Edufills Secure Desk',
            kind: 'stage',
            text: `Secure chat started for ${booking.exam || 'your form'}. Share OTPs or screenshots safely — OTPs auto-expire in 5 minutes.`,
            createdAt: new Date(),
          },
        ],
      });
    } catch {
      session = await FormChatSession.findOne({ bookingId: booking.bookingId });
    }
  }
  return session;
}

router.get('/:bookingId/stream', chatStreamLimiter, async (req, res) => {
  try {
    const authCtx = await resolveAndAuthorizeBooking(req, res);
    if (!authCtx) return;

    const { booking, actorRole } = authCtx;
    const initialSession = await getOrCreateSession(booking);

    req.setTimeout?.(0);
    res.setTimeout?.(0);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (eventName, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      res.flush?.();
    };

    res.write(': connected\n\n');
    res.flush?.();
    writeEvent('session', serializeSession(initialSession, booking, actorRole));

    const channel = `session-updated:${booking.bookingId}`;
    let closed = false;
    let syncing = false;
    let queuedSync = false;

    const pushFreshSession = async () => {
      if (closed) return;
      if (syncing) {
        queuedSync = true;
        return;
      }
      syncing = true;
      try {
        const fresh = await FormChatSession.findOne({ bookingId: booking.bookingId });
        if (!closed && fresh) {
          writeEvent('session', serializeSession(fresh, booking, actorRole));
        }
      } catch {
        // Ignore transient read errors on stream
      } finally {
        syncing = false;
        if (queuedSync && !closed) {
          queuedSync = false;
          pushFreshSession();
        }
      }
    };

    chatEvents.on(channel, pushFreshSession);

    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed) {
        res.write(': ping\n\n');
      }
    }, 20_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      chatEvents.off(channel, pushFreshSession);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
  } catch (err) {
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: 'Failed to open live chat stream.' });
    }
    return res.end();
  }
});

router.get('/:bookingId', chatReadLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const authCtx = await resolveAndAuthorizeBooking(req, res);
    if (!authCtx) return;

    const session = await getOrCreateSession(authCtx.booking);
    return res.status(200).json({
      success: true,
      session: serializeSession(session, authCtx.booking, authCtx.actorRole),
    });
  } catch (err) {
    console.error('Form chat load error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to load form chat.' });
  }
});

router.post('/:bookingId/message', chatWriteLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const authCtx = await resolveAndAuthorizeBooking(req, res);
    if (!authCtx) return;
    const { booking, actorRole, uid } = authCtx;

    const session = await getOrCreateSession(booking);
    const kind = ['text', 'otp', 'image'].includes(req.body?.kind) ? req.body.kind : 'text';
    const explicitSender = sanitizeText(req.body?.senderName, 80);
    const senderName =
      actorRole === 'student'
        ? explicitSender || booking.studentName || sanitizeText(req.auth?.name, 80) || 'Student'
        : explicitSender || booking.assignedAgentName || sanitizeText(req.auth?.name, 80) || 'Edufills Expert';

    const now = new Date();
    const newMsg = {
      msgId: `msg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      senderRole: actorRole,
      senderUid: uid,
      senderName,
      kind,
      createdAt: now,
    };

    if (kind === 'text') {
      const text = sanitizeText(req.body?.text, 1500);
      if (!text) {
        return res.status(400).json({ success: false, message: 'Message cannot be empty.' });
      }
      newMsg.text = text;
    } else if (kind === 'otp') {
      const otpValue = sanitizeText(req.body?.otpValue, 32);
      if (!otpValue || otpValue.length < 3) {
        return res.status(400).json({ success: false, message: 'Please enter a valid OTP or code.' });
      }
      const otpLabel = sanitizeText(req.body?.otpLabel || 'Verification OTP', 80);
      newMsg.otpLabel = otpLabel;
      newMsg.otpMasked = maskOtp(otpValue);
      newMsg.otpEncrypted = encryptSensitiveText(otpValue);
      newMsg.otpExpiresAt = new Date(now.getTime() + OTP_TTL_MS);
      newMsg.text = `Shared ${otpLabel} securely (auto-expires in 5 min).`;
    } else if (kind === 'image') {
      const rawImg = String(req.body?.imageDataUrl || '').trim();
      if (!ALLOWED_IMAGE_DATA_URL.test(rawImg) || rawImg.length > MAX_IMAGE_DATA_LEN) {
        return res.status(400).json({
          success: false,
          message: 'Please attach a valid compressed JPG, PNG, or WebP screenshot (under 750 KB).',
        });
      }
      const sigCheck = verifyImageDataUrlMagicBytes(rawImg);
      if (!sigCheck.valid) {
        return res.status(400).json({
          success: false,
          message: sigCheck.reason,
        });
      }
      newMsg.imageDataUrl = rawImg;
      newMsg.imageCaption = sanitizeText(req.body?.imageCaption || '', 200);
      newMsg.text = newMsg.imageCaption || 'Shared a screenshot';
    }

    const updated = await FormChatSession.findOneAndUpdate(
      { _id: session._id },
      {
        $push: { messages: { $each: [newMsg], $slice: -200 } },
        $set: {
          ...(booking.assignedAgentId ? { assignedAgentId: booking.assignedAgentId } : {}),
        },
      },
      { returnDocument: 'after' }
    );

    pulseFirestoreChatSignal(
      booking,
      { chatPulseBy: actorRole },
      req.app?.locals?.firestore || null
    ).catch(() => {});

    emitChatUpdate(booking.bookingId);

    return res.status(201).json({
      success: true,
      session: serializeSession(updated, booking, actorRole),
    });
  } catch (err) {
    console.error('Form chat send error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to send message.' });
  }
});

router.post('/:bookingId/progress', chatWriteLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const authCtx = await resolveAndAuthorizeBooking(req, res);
    if (!authCtx) return;
    const { booking, actorRole, uid } = authCtx;

    if (!['agent', 'admin'].includes(actorRole)) {
      return res.status(403).json({
        success: false,
        message: 'Only the assigned expert or admin can update form stage.',
      });
    }

    const stage = sanitizeText(req.body?.stage, 40);
    if (!STAGE_LABELS[stage]) {
      return res.status(400).json({ success: false, message: 'Invalid progress stage.' });
    }

    const session = await getOrCreateSession(booking);
    const isFormCompleted = ['completed', 'filled'].includes(
      String(booking?.status || booking?.rawRecord?.status || '').toLowerCase()
    );
    const currentStageKey = isFormCompleted ? 'submitted' : session.progressStage || 'assigned';
    const currentStep = STAGE_LABELS[currentStageKey]?.step || 1;
    const nextStep = STAGE_LABELS[stage].step;

    if (nextStep < currentStep) {
      return res.status(400).json({
        success: false,
        code: 'STAGE_REGRESSION_BLOCKED',
        message: `Form progress cannot move backward from "${STAGE_LABELS[currentStageKey]?.title || currentStageKey}" to "${STAGE_LABELS[stage].title}".`,
      });
    }

    const note = sanitizeText(req.body?.note || STAGE_LABELS[stage].defaultNote, 300);
    const senderName =
      booking.assignedAgentName || sanitizeText(req.auth?.name || '', 80) || 'Edufills Expert';

    const now = new Date();
    const stageMsg = {
      msgId: `stg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      senderRole: 'system',
      senderUid: uid,
      senderName,
      kind: 'stage',
      text: `${STAGE_LABELS[stage].title}: ${note}`,
      createdAt: now,
    };

    const updated = await FormChatSession.findOneAndUpdate(
      { _id: session._id },
      {
        $set: {
          progressStage: stage,
          progressNote: note,
          progressUpdatedAt: now,
        },
        $push: { messages: { $each: [stageMsg], $slice: -200 } },
      },
      { returnDocument: 'after' }
    );

    pulseFirestoreChatSignal(
      booking,
      { progressStage: stage, progressNote: note, chatPulseBy: actorRole },
      req.app?.locals?.firestore || null
    ).catch(() => {});

    emitChatUpdate(booking.bookingId);

    return res.status(200).json({
      success: true,
      session: serializeSession(updated, booking, actorRole),
    });
  } catch (err) {
    console.error('Form chat progress error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to update form progress.' });
  }
});

router.post('/:bookingId/otp/:msgId/consume', chatWriteLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const authCtx = await resolveAndAuthorizeBooking(req, res);
    if (!authCtx) return;
    const { booking, actorRole } = authCtx;

    const msgId = sanitizeText(req.params.msgId, 80);
    if (!msgId) {
      return res.status(400).json({ success: false, message: 'Message ID is required.' });
    }

    const session = await getOrCreateSession(booking);
    const now = new Date();

    const updated = await FormChatSession.findOneAndUpdate(
      { _id: session._id, 'messages.msgId': msgId },
      {
        $set: {
          'messages.$.otpConsumedAt': now,
          'messages.$.otpEncrypted': { iv: '', tag: '', cipher: '' },
          'messages.$.otpMasked': '••••••',
        },
      },
      { returnDocument: 'after' }
    );

    pulseFirestoreChatSignal(
      booking,
      { chatPulseBy: actorRole },
      req.app?.locals?.firestore || null
    ).catch(() => {});

    emitChatUpdate(booking.bookingId);

    return res.status(200).json({
      success: true,
      session: serializeSession(updated || session, booking, actorRole),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to expire OTP.' });
  }
});

module.exports = router;
