const crypto = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');
const {
  DEFAULT_MAX_BYTES,
  parseVaultRef,
  isValidStoredDocumentRef,
  sanitizeDocKey,
  buildCloudinaryPrivateDownloadUrl,
  uploadPrivateDocumentBuffer,
} = require('../services/vaultStorageService');
const Exam = require('../models/Exam');
const LiveAgent = require('../models/LiveAgent');
const LiveRequest = require('../models/LiveRequest');
const LiveOffer = require('../models/LiveOffer');
const PaymentConfig = require('../models/PaymentConfig');
const AgentLoginOtp = require('../models/AgentLoginOtp');
const firebaseStudentAuth = require('../middleware/firebaseStudentAuth');
const { isDisposableEmailSync } = require('../utils/emailValidator');
const { sendTransactionalEmail, formatErrorDetail, getEmailTransportDiagnostics } = require('../utils/mailer');
const {
  resolveServerAmountPaise,
  normalizeCategoryLabel,
} = require('../services/paymentPriceConfig');
const {
  findBookingRecord,
  normalizeBookingCollection,
} = require('../services/bookingLookupService');
const {
  firebaseAuth,
  requireAdmin,
  requireAgent,
  requireInternalKey,
  isAdmin,
} = require('../middleware/firebaseAuth');
const { verifyAdminAccess } = require('../middleware/adminAuth');
const { studentWriteLimiter } = require('../middleware/securityMiddleware');
const { hashSecret, verifySecret } = require('../utils/passwordHash');
const {
  routeRequestToNextAgent,
  acceptRequest,
  skipRequest,
  completeRequest,
  unblockAgent,
  mirrorFirestoreRequest,
  STATUS,
  isSpecificInstituteName,
} = require('../services/liveDispatcher');
const {
  getTelegramConfig,
  sendTelegramMessage,
  dispatchLiveSearchTelegramAlert,
  dispatchSlotBookingTelegramAlert,
} = require('../services/telegramAlertService');

const router = express.Router();

function ok(res, data = {}) {
  return res.status(200).json({ success: true, ...data });
}

function fail(res, status, message, error = null) {
  const payload = { success: false, message };
  if (process.env.NODE_ENV !== 'production' && error?.message) payload.error = error.message;
  return res.status(status).json(payload);
}

function hasDocs(docs = {}) {
  return Object.entries(docs || {}).some(([k, v]) => {
    if (!v || String(k).endsWith('Meta')) return false;
    return isValidStoredDocumentRef(v);
  });
}

function sanitizeSharedDocuments(rawDocs) {
  const clean = {};
  if (!rawDocs || typeof rawDocs !== 'object') return clean;

  const entries = Array.isArray(rawDocs)
    ? rawDocs.map((item, idx) => [String(item?.key || item?.id || `doc_${idx + 1}`), item])
    : Object.entries(rawDocs);

  for (const [rawKey, rawVal] of entries.slice(0, 30)) {
    const key = String(rawKey || '')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 60);
    if (!key || ['__proto__', 'constructor', 'prototype'].includes(key) || key.endsWith('Meta')) continue;

    if (typeof rawVal === 'string') {
      const refStr = sanitizeString(rawVal, 1500);
      if (isValidStoredDocumentRef(refStr)) {
        clean[key] = refStr;
      }
    } else if (rawVal && typeof rawVal === 'object') {
      const refStr = sanitizeString(rawVal.ref || rawVal.url || rawVal.secure_url || rawVal.downloadURL || '', 1500);
      if (!isValidStoredDocumentRef(refStr)) continue;
      const label = sanitizeString(rawVal.label || rawVal.title || key, 80);
      if (label && label !== key) {
        clean[key] = { label, url: refStr, uploadedAt: sanitizeString(rawVal.uploadedAt || new Date().toISOString(), 40) };
      } else {
        clean[key] = refStr;
      }
    }
  }
  return clean;
}

function normalizeExamMatchKey(value = '') {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isSameExamMatch(record = {}, { examId = '', exam = '' } = {}) {
  const targetId = sanitizeString(examId, 120);
  const recId = sanitizeString(record?.examId, 120);
  if (targetId && recId && targetId === recId) return true;
  const targetKey = normalizeExamMatchKey(exam);
  const recKey = normalizeExamMatchKey(record?.exam || record?.formType || record?.examName);
  return Boolean(targetKey && recKey && targetKey === recKey);
}

const ACTIVE_SLOT_STATUSES = new Set(['Pending', 'Confirmed', 'Arrived', 'In Progress']);
const ACTIVE_LIVE_STATUSES = [STATUS.SEARCHING, STATUS.OFFERED, STATUS.ACCEPTED, STATUS.IN_PROGRESS];

async function findStudentActiveSameExamForm(uid, { examId = '', exam = '', includeLive = true } = {}) {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return null;

  if (admin.apps?.length) {
    try {
      const db = admin.firestore();
      const snap = await db.collection('Slot_Bookings').where('userId', '==', cleanUid).get();
      for (const d of snap.docs) {
        const data = d.data() || {};
        const status = String(data.status || 'Pending').trim();
        if (!ACTIVE_SLOT_STATUSES.has(status)) continue;
        if (isSameExamMatch(data, { examId, exam })) {
          return {
            id: d.id,
            bookingId: data.bookingId || d.id,
            bookingCollection: 'Slot_Bookings',
            serviceType: 'slot',
            exam: data.formType || data.exam || exam,
            examId: data.examId || '',
            category: data.category || 'General',
            institute: data.institute || '',
            status,
            tokenNumber: data.tokenNumber || '',
            assignedTo: data.assignedTo || data.assignedAgentName || '',
            selectedDate: data.selectedDate || data.slotDate || '',
            selectedSlot: data.selectedSlot || data.slotTime || '',
            paymentStatus: data.paymentStatus || 'Pending',
            applicationNumber: data.applicationNumber || '',
            remarks: data.officialRemarks || '',
            createdAt: data.createdAt?.toDate?.()?.toISOString?.() || data.createdAt || null,
          };
        }
      }
    } catch (err) {
      console.warn('Slot active form lookup failed:', err?.message || err);
    }
  }

  if (includeLive) {
    const activeLive = await LiveRequest.find({
      $or: [{ firebaseUserId: cleanUid }, { userId: cleanUid }],
      status: { $in: ACTIVE_LIVE_STATUSES },
    }).sort({ createdAt: -1 }).limit(10);

    for (const r of activeLive) {
      const obj = typeof r?.toObject === 'function' ? r.toObject() : r;
      if (isSameExamMatch(obj, { examId, exam })) {
        return {
          id: String(obj._id),
          bookingId: String(obj._id),
          bookingCollection: 'LiveRequest',
          serviceType: 'live',
          exam: obj.exam || exam,
          examId: obj.examId || '',
          category: obj.category || 'General',
          institute: obj.institute || '',
          status: obj.status || STATUS.SEARCHING,
          tokenNumber: '',
          assignedTo: obj.acceptedAgentName || obj.agentName || '',
          selectedDate: '',
          selectedSlot: '',
          paymentStatus: obj.paymentStatus || 'Due',
          applicationNumber: obj.applicationNumber || '',
          remarks: obj.officialRemarks || '',
          createdAt: obj.createdAt || null,
        };
      }
    }
  }

  return null;
}

function serializeLiveRequestForStudent(rawRequest) {
  const plain = typeof rawRequest?.toObject === 'function' ? rawRequest.toObject() : { ...rawRequest };
  return {
    ...plain,
    agentName: plain.acceptedAgentName || plain.agentName || plain.completedByAgentName || '',
    assignedTo: plain.acceptedAgentName || plain.assignedTo || '',
    bookingCollection: 'LiveRequest',
    serviceType: 'live',
  };
}

router.get('/health', (req, res) => ok(res, { message: 'Edufills Live API is working', time: new Date().toISOString() }));

const agentLoginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.AGENT_LOGIN_RATE_LIMIT || 10),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_RATE_LIMIT !== '1',
  skipSuccessfulRequests: true,
  message: { success: false, message: 'Too many failed agent login attempts. Please wait a few minutes.' },
});

const agentOtpLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: Number(process.env.AGENT_OTP_RATE_LIMIT || 12),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_RATE_LIMIT !== '1',
  message: { success: false, message: 'Too many OTP requests. Please wait a few minutes.' },
});

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const OTP_TTL_MS = 5 * 60_000;
const OTP_RESEND_COOLDOWN_MS = 30_000;

function getOtpHmacSecret() {
  const secret =
    process.env.AGENT_OTP_SECRET ||
    process.env.JWT_SECRET ||
    process.env.INTERNAL_API_KEY ||
    (process.env.NODE_ENV === 'production' ? '' : 'edufills-dev-otp-secret');
  if (!secret) {
    const err = new Error('Server Agent OTP signing secret is not configured.');
    err.status = 503;
    throw err;
  }
  return secret;
}

function hashAgentOtp(challengeId, otp) {
  return crypto
    .createHmac('sha256', getOtpHmacSecret())
    .update(`${String(challengeId)}:${String(otp)}`)
    .digest('hex');
}

function maskEmailAddress(email = '') {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.indexOf('@');
  if (at <= 0) return '***';
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, Math.min(5, local.length - visible.length)))}@${domain}`;
}

function escapeHtmlText(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendAgentOtpEmail({ to, agentName, otp }) {
  const safeName = sanitizeString(agentName || 'Agent', 80);
  const safeHtmlName = escapeHtmlText(safeName);
  const subject = `Edufills Agent Login OTP: ${otp}`;
  const text = [
    `Hello ${safeName},`,
    '',
    `Your Edufills Agent Terminal verification OTP is: ${otp}`,
    'This OTP is valid for 5 minutes and can only be used once.',
    '',
    'If you did not try to log in, please notify your Administrator immediately and change your PIN.',
  ].join('\n');
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:16px;background:#ffffff;">
      <h2 style="margin:0 0 8px;color:#0f172a;font-size:20px;">Edufills Agent Security Verification</h2>
      <p style="margin:0 0 18px;color:#475569;font-size:14px;">Hello <strong>${safeHtmlName}</strong>, use this 6-digit OTP to complete your Agent Terminal sign-in:</p>
      <div style="text-align:center;padding:16px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;margin-bottom:18px;">
        <span style="font-size:30px;font-weight:800;letter-spacing:8px;color:#065f46;">${otp}</span>
      </div>
      <p style="margin:0;color:#64748b;font-size:12px;">Valid for 5 minutes • Do not share this code with anyone.</p>
    </div>
  `;
  return sendTransactionalEmail({ to, subject, text, html });
}

function sanitizeString(value, maxLength = 500) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

const isObjectId = (value) => /^[0-9a-fA-F]{24}$/.test(String(value || ''));

function agentMatchesIdentity(agent, identity = {}) {
  if (!agent || !identity?.uid) return false;
  const email = String(identity.email || '').toLowerCase();
  const claimEmployeeId = String(identity.employeeId || identity.employee_id || '');
  return String(agent.firebaseUid || '') === String(identity.uid)
    || (email && String(agent.email || '').toLowerCase() === email)
    || (claimEmployeeId && String(agent.employeeId || '') === claimEmployeeId);
}

async function findAgentByKey(key) {
  const filter = isObjectId(key) ? { _id: key } : { employeeId: sanitizeString(key, 120) };
  return LiveAgent.findOne(filter);
}

async function requireAgentOwnership(req, res, next) {
  try {
    const agent = await findAgentByKey(req.params.agentKey);
    if (!agent) return fail(res, 404, 'Agent not found.');
    if (!isAdmin(req.auth) && !agentMatchesIdentity(agent, req.auth)) {
      return fail(res, 403, 'You do not have access to this agent account.');
    }
    req.liveAgent = agent;
    return next();
  } catch (error) {
    return fail(res, 500, 'Unable to verify agent access.', error);
  }
}

async function loadActiveInstitutesInfo() {
  const byKey = new Map();
  const upsert = (rawName, patch = {}) => {
    const clean = sanitizeString(rawName, 120);
    if (!isSpecificInstituteName(clean)) return;
    const key = clean.toLowerCase();
    const existing = byKey.get(key) || {
      name: clean,
      agentCount: 0,
      liveAgentCount: 0,
    };
    existing.agentCount += Number(patch.agentCount || 0);
    existing.liveAgentCount += Number(patch.liveAgentCount || 0);
    byKey.set(key, existing);
  };

  const trackedEmployeeIds = new Set();
  if (mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test') {
    const agents = await LiveAgent.find({ active: { $ne: false } })
      .select('employeeId institute isLiveOnline liveStatus')
      .lean()
      .catch(() => []);
    for (const a of agents) {
      if (a.employeeId) trackedEmployeeIds.add(String(a.employeeId));
      const isLive = Boolean(a.isLiveOnline && a.liveStatus === 'online');
      upsert(a.institute, { agentCount: 1, liveAgentCount: isLive ? 1 : 0 });
    }
  }

  if (admin.apps?.length) {
    const db = admin.firestore();
    const [empSnap, campSnap] = await Promise.all([
      db.collection('Employees').get().catch(() => ({ forEach: () => {} })),
      db.collection('Camp_Requests').where('status', '==', 'Completed').get().catch(() => ({ forEach: () => {} })),
    ]);
    empSnap.forEach((d) => {
      const emp = d.data() || {};
      if (emp.active === false) return;
      if (trackedEmployeeIds.has(String(d.id))) {
        upsert(emp.institute, { agentCount: 0 });
        return;
      }
      const isLive = Boolean(emp.isLiveOnline && emp.liveStatus === 'online');
      upsert(emp.institute, { agentCount: 1, liveAgentCount: isLive ? 1 : 0 });
    });
    campSnap.forEach((d) => {
      const camp = d.data() || {};
      upsert(camp.instituteName, { agentCount: 0 });
    });
  }

  const institutes = Array.from(byKey.values())
    .map((item) => ({
      name: item.name,
      agentCount: item.agentCount,
      hasAgents: item.agentCount > 0,
      hasLiveAgent: item.liveAgentCount > 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return { institutes, byKey };
}

router.get('/institutes', async (req, res) => {
  try {
    const { institutes } = await loadActiveInstitutesInfo();
    return ok(res, { institutes });
  } catch (error) {
    return fail(res, 500, 'Unable to load institutes.', error);
  }
});

// ===========================
// STUDENT API
// ===========================

router.post(['/student/request', '/student/live-requests'], firebaseStudentAuth, studentWriteLimiter, async (req, res) => {
  try {
    const name = sanitizeString(req.body?.name, 120);
    const mobile = sanitizeString(req.body?.mobile, 20).replace(/\D/g, '').slice(-10);
    const exam = sanitizeString(req.body?.exam, 200);
    const examId = sanitizeString(req.body?.examId, 120);
    const category = req.body?.category || 'General';
    const institute = sanitizeString(req.body?.institute, 120);
    const documents = req.body?.documents && typeof req.body.documents === 'object' && !Array.isArray(req.body.documents) ? req.body.documents : {};
    const rawVault = req.body?.vaultDocuments;
    if (!name || !/^[6-9]\d{9}$/.test(mobile) || !exam) {
      return fail(res, 400, 'Valid name, 10-digit mobile and exam are required.');
    }

    const activeSlotSameExam = await findStudentActiveSameExamForm(req.student.uid, {
      examId,
      exam,
      includeLive: false,
    });
    if (activeSlotSameExam) {
      return res.status(409).json({
        success: false,
        code: 'ACTIVE_FORM_IN_PROGRESS',
        message: `Your form for ${exam} is currently processing. Check your form status before submitting another request.`,
        activeForm: activeSlotSameExam,
      });
    }

    const active = await LiveRequest.findOne({
      $or: [{ firebaseUserId: req.student.uid }, { userId: req.student.uid }],
      status: { $in: [STATUS.SEARCHING, STATUS.OFFERED, STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
    }).sort({ createdAt: -1 });

    if (active) {
      return ok(res, {
        request: serializeLiveRequestForStudent(active),
        message: 'Existing active request returned.',
      });
    }

    const cleanCategory = normalizeCategoryLabel(category);
    const cleanExamId = sanitizeString(examId, 120);
    const [configDoc, examDoc] = await Promise.all([
      PaymentConfig.findOne({ key: 'default' }).lean().catch(() => null),
      mongoose.connection.readyState === 1 && cleanExamId && isObjectId(cleanExamId)
        ? Exam.findById(cleanExamId).select('title examName slug feeBreakdown fees').lean().catch(() => null)
        : Promise.resolve(null),
    ]);

    const {
      amountPaise,
      formFeePaise,
      fillupChargePaise,
      examId: resolvedExamId,
    } = resolveServerAmountPaise({
      serviceType: exam,
      exam,
      examId: cleanExamId,
      category: cleanCategory,
      examDoc,
      configDoc,
    });

    const explicitShare = Boolean(req.body?.shareWithAgent === true);
    const cleanDirectDocs = sanitizeSharedDocuments(documents);
    const cleanVaultObj = sanitizeSharedDocuments(rawVault);
    const sharedDocs = explicitShare ? { ...cleanVaultObj, ...cleanDirectDocs } : {};
    const docsShared = explicitShare && hasDocs(sharedDocs);

    const request = await LiveRequest.create({
      firebaseUserId: req.student.uid,
      userId: req.student.uid,
      userEmail: req.student.email || sanitizeString(req.body?.userEmail, 160) || '',
      userPhone: sanitizeString(req.body?.userPhone, 20) || mobile,
      name,
      mobile,
      exam,
      examId: resolvedExamId || cleanExamId,
      category: cleanCategory,
      institute,
      paymentStatus: 'Due',
      paymentAmount: String(Math.round(amountPaise / 100)),
      formFeePaise,
      fillupChargePaise,
      documents: sharedDocs,
      vaultDocuments: sharedDocs,
      hasUploadedDocuments: docsShared,
      sharedWithAgent: docsShared,
      sharedDocumentsAt: docsShared ? new Date() : null,
      status: STATUS.SEARCHING,
      routingStatus: 'created',
    });

    const routed = await routeRequestToNextAgent(request._id, {
      reason: 'student_api_new_request',
      force: true,
      resetSkippedIfWaiting: true,
    }).catch((err) => {
      console.error('Initial live request routing failed:', err.message);
      return null;
    });

    const rawRequest = routed || request;
    setImmediate(() => {
      dispatchLiveSearchTelegramAlert({
        ...(typeof rawRequest?.toObject === 'function' ? rawRequest.toObject() : rawRequest),
        amountPaise,
      }).catch(() => {});
    });
    return res.status(201).json({ success: true, request: serializeLiveRequestForStudent(rawRequest) });
  } catch (error) {
    console.error(error);
    return fail(res, 500, 'Request create failed.', error);
  }
});

router.get(['/student/requests', '/student/live-requests'], firebaseStudentAuth, async (req, res) => {
  try {
    // Also check if any searching request exceeded 2-minute wait timeout
    const { WAIT_TIMEOUT_MS, expireStaleWaitTimeoutRequests } = require('../services/liveDispatcher');
    if (WAIT_TIMEOUT_MS > 0) {
      await expireStaleWaitTimeoutRequests().catch(() => {});
    }
    const rawRequests = await LiveRequest.find({
      $or: [{ firebaseUserId: req.student.uid }, { userId: req.student.uid }],
    })
      .sort({ createdAt: -1 })
      .limit(100);
    const requests = rawRequests.map(serializeLiveRequestForStudent);
    return ok(res, {
      requests,
      waitTimeoutMs: WAIT_TIMEOUT_MS || 120000,
    });
  } catch (error) {
    return fail(res, 500, 'Unable to load requests.', error);
  }
});

// Explicit Student Document Sharing (+ optional Save to Vault)
// Agents & Admins ONLY see documents after the student shares them on this booking/request.
router.post('/student/bookings/:bookingId/share-documents', firebaseStudentAuth, studentWriteLimiter, async (req, res) => {
  try {
    const bookingId = sanitizeString(req.params.bookingId, 160);
    const bookingCollection = normalizeBookingCollection(req.body?.bookingCollection || '');
    const saveToVault = Boolean(req.body?.saveToVault === true);
    const cleanDocs = sanitizeSharedDocuments(req.body?.documents || {});

    if (!bookingId) {
      return fail(res, 400, 'Booking or Request ID is required.');
    }
    if (!hasDocs(cleanDocs)) {
      return fail(res, 400, 'Please attach or select at least one valid document to share.');
    }

    const booking = await findBookingRecord({
      bookingId,
      bookingCollection,
      firestore: req.app?.locals?.firestore || null,
    });
    if (!booking) {
      return fail(res, 404, 'Booking or Live Request not found.');
    }
    if (!booking.ownerUid || booking.ownerUid !== String(req.student.uid)) {
      return fail(res, 403, 'Access denied: this booking belongs to another student.');
    }

    const existingDocs = sanitizeSharedDocuments(
      booking.rawRecord?.documents || booking.rawRecord?.vaultDocuments || {}
    );
    const mergedSharedDocs = { ...existingDocs, ...cleanDocs };
    const now = new Date();
    const nowIso = now.toISOString();

    if (booking.bookingCollection === 'LiveRequest') {
      await LiveRequest.updateOne(
        { _id: booking.bookingId },
        {
          $set: {
            documents: mergedSharedDocs,
            vaultDocuments: mergedSharedDocs,
            hasUploadedDocuments: true,
            sharedWithAgent: true,
            sharedDocumentsAt: now,
          },
        }
      );
    }

    const fsDb = req.app?.locals?.firestore || (admin.apps?.length ? admin.firestore() : null);
    if (fsDb) {
      const fsPatch = {
        documents: mergedSharedDocs,
        vaultDocuments: mergedSharedDocs,
        hasUploadedDocuments: true,
        sharedWithAgent: true,
        sharedDocumentsAt: nowIso,
        documentSource: 'student_shared',
      };

      if (booking.bookingCollection === 'LiveRequest') {
        const fsReqId = String(booking.rawRecord?.firebaseRequestId || '').trim();
        if (fsReqId) {
          await fsDb.collection('Live_Form_Requests').doc(fsReqId).set(fsPatch, { merge: true }).catch(() => {});
        }
        const mirrored = await fsDb
          .collection('Other_Students')
          .where('liveRequestId', '==', booking.bookingId)
          .limit(3)
          .get()
          .catch(() => null);
        if (mirrored && !mirrored.empty) {
          await Promise.allSettled(mirrored.docs.map((d) => d.ref.set(fsPatch, { merge: true })));
        }
      } else if (booking.bookingCollection) {
        await fsDb
          .collection(booking.bookingCollection)
          .doc(booking.bookingId)
          .set(fsPatch, { merge: true })
          .catch(() => {});
      }

      if (saveToVault) {
        // Save standard + shared URL strings safely in Student's Vault profile
        const vaultPatchDocs = {};
        for (const [k, v] of Object.entries(cleanDocs)) {
          vaultPatchDocs[k] = typeof v === 'string' ? v : v.url;
        }
        const vaultUpdate = {
          documents: vaultPatchDocs,
          updatedAt: nowIso,
        };
        await Promise.allSettled([
          fsDb.collection('Users').doc(String(req.student.uid)).set(vaultUpdate, { merge: true }),
          fsDb.collection('users').doc(String(req.student.uid)).set(vaultUpdate, { merge: true }),
        ]);
      }
    }

    return ok(res, {
      bookingId: booking.bookingId,
      bookingCollection: booking.bookingCollection,
      documents: mergedSharedDocs,
      sharedWithAgent: true,
      sharedDocumentsAt: nowIso,
      savedToVault: saveToVault,
    });
  } catch (error) {
    console.error('Share documents error:', error.message);
    return fail(res, 500, 'Unable to share documents right now.', error);
  }
});

// ===========================
// PRIVATE VAULT UPLOAD & EXPIRING SIGNED-URL ACCESS
// ===========================
const vaultUploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: DEFAULT_MAX_BYTES,
    files: 1,
    fields: 12,
    fieldSize: 32 * 1024,
  },
});

const vaultUploadLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.VAULT_UPLOAD_RATE_LIMIT || 40),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_RATE_LIMIT !== '1',
  message: { success: false, message: 'Too many document uploads. Please wait a few minutes.' },
});

const vaultSignedUrlLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.VAULT_SIGNED_URL_LIMIT || 90),
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_RATE_LIMIT !== '1',
  message: { success: false, message: 'Too many document access requests. Please pause briefly.' },
});

function buildDocKeyCandidates(docKey = '') {
  const clean = sanitizeDocKey(docKey);
  const aliases = {
    profilePic: 'profilePicUrl',
    profilePicUrl: 'profilePic',
    signature: 'signatureUrl',
    signatureUrl: 'signature',
    aadharCard: 'aadharUrl',
    aadharUrl: 'aadharCard',
    tenthMarkSheet: 'tenthUrl',
    tenthUrl: 'tenthMarkSheet',
    twelfthMarkSheet: 'twelfthUrl',
    twelfthUrl: 'twelfthMarkSheet',
    domicile: 'domicileUrl',
    domicileUrl: 'domicile',
    casteCert: 'casteUrl',
    casteUrl: 'casteCert',
  };
  return Array.from(new Set([clean, docKey, aliases[clean]].filter(Boolean)));
}

function findStoredDocumentValue(docsMap = {}, docKey = '') {
  if (!docsMap || typeof docsMap !== 'object') return null;
  for (const candidate of buildDocKeyCandidates(docKey)) {
    if (docsMap[candidate] && !String(candidate).endsWith('Meta')) {
      return docsMap[candidate];
    }
  }
  return null;
}

function callerIsAssignedAgentForBooking(booking, authObj = {}) {
  if (!authObj || !authObj.uid) return false;
  if (String(authObj.uid || '').startsWith('agent_') && authObj.mfaVerified !== true) return false;
  const empId = sanitizeString(authObj.employeeId || authObj.employee_id || '', 120);
  const bookingEmpId = sanitizeString(booking?.assignedAgentId || booking?.rawRecord?.assignedAgentId || '', 120);
  if (empId && bookingEmpId && empId === bookingEmpId) return true;
  const bookingAgentName = sanitizeString(booking?.assignedAgentName || booking?.rawRecord?.assignedTo || '', 120).toLowerCase();
  const authName = sanitizeString(authObj.name || '', 120).toLowerCase();
  if (bookingAgentName && authName && bookingAgentName === authName) return true;
  return false;
}

router.post(
  '/documents/upload',
  firebaseAuth,
  vaultUploadLimiter,
  (req, res, next) => {
    vaultUploadMemory.single('file')(req, res, (err) => {
      if (err) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return fail(res, status, err.code === 'LIMIT_FILE_SIZE' ? 'Document must be smaller than 8 MB.' : err.message || 'Invalid upload.');
      }
      return next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file || !Buffer.isBuffer(req.file.buffer)) {
        return fail(res, 400, 'Please select a PNG, JPEG, WebP, or PDF file to upload.');
      }

      const docKey = sanitizeDocKey(req.body?.docKey || 'document');
      const bookingId = sanitizeString(req.body?.bookingId || '', 160);
      const bookingCollection = normalizeBookingCollection(req.body?.bookingCollection || '');
      const saveToVault = String(req.body?.saveToVault || '').toLowerCase() === 'true';

      const fsDb = req.app?.locals?.firestore || (admin.apps?.length ? admin.firestore() : null);
      let ownerUid = String(req.user.uid);
      let targetBooking = null;

      if (bookingId) {
        targetBooking = await findBookingRecord({
          bookingId,
          bookingCollection,
          firestore: fsDb,
        });
        if (!targetBooking) {
          return fail(res, 404, 'Booking not found.');
        }
        const callerIsOwner = Boolean(targetBooking.ownerUid && targetBooking.ownerUid === String(req.user.uid));
        const callerIsAdmin = isAdmin(req.auth);
        const callerIsAgent = !callerIsOwner && callerIsAssignedAgentForBooking(targetBooking, req.auth);

        if (!callerIsOwner && !callerIsAdmin && !callerIsAgent) {
          return fail(res, 403, 'Access denied: you are not authorized to upload documents for this booking.');
        }
        ownerUid = targetBooking.ownerUid || ownerUid;
      } else if (req.body?.targetUid && String(req.body.targetUid) !== String(req.user.uid)) {
        if (!isAdmin(req.auth)) {
          return fail(res, 403, 'Access denied: cannot upload into another student vault.');
        }
        ownerUid = sanitizeString(req.body.targetUid, 120);
      }

      const uploaded = await uploadPrivateDocumentBuffer({
        buffer: req.file.buffer,
        ownerUid,
        docKey,
      });

      if (saveToVault && fsDb) {
        const nowIso = new Date().toISOString();
        const vaultPatch = {
          [`documents.${docKey}`]: uploaded.ref,
          [`documents.${docKey}Meta`]: {
            ref: uploaded.ref,
            storageType: uploaded.storageType,
            publicId: uploaded.publicId,
            resourceType: uploaded.resourceType,
            format: uploaded.format,
            bytes: uploaded.bytes,
            uploadedAt: uploaded.uploadedAt,
          },
          updatedAt: nowIso,
        };
        await Promise.allSettled([
          fsDb.collection('Users').doc(ownerUid).set({ documents: { [docKey]: uploaded.ref, [`${docKey}Meta`]: vaultPatch[`documents.${docKey}Meta`] }, updatedAt: nowIso }, { merge: true }),
          fsDb.collection('users').doc(ownerUid).set({ documents: { [docKey]: uploaded.ref, [`${docKey}Meta`]: vaultPatch[`documents.${docKey}Meta`] }, updatedAt: nowIso }, { merge: true }),
        ]);
      }

      return res.status(201).json({
        success: true,
        docKey,
        url: uploaded.ref,
        ref: uploaded.ref,
        storageType: uploaded.storageType,
        publicId: uploaded.publicId,
        resourceType: uploaded.resourceType,
        format: uploaded.format,
        bytes: uploaded.bytes,
        uploadedAt: uploaded.uploadedAt,
      });
    } catch (error) {
      const status = Number(error?.status || 500);
      if (status >= 500) console.error('Private document upload error:', error?.message || error);
      return fail(res, status, status < 500 ? error.message : 'Unable to upload document privately right now.', error);
    }
  }
);

router.get('/documents/signed-url', firebaseAuth, vaultSignedUrlLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const docKey = sanitizeString(req.query?.docKey || '', 80);
    const bookingId = sanitizeString(req.query?.bookingId || '', 160);
    const bookingCollection = normalizeBookingCollection(req.query?.bookingCollection || '');
    const targetUid = sanitizeString(req.query?.targetUid || '', 120);
    const attachment = String(req.query?.download || '') === '1' || String(req.query?.download || '') === 'true';

    if (!docKey) {
      return fail(res, 400, 'docKey query parameter is required.');
    }

    const fsDb = req.app?.locals?.firestore || (admin.apps?.length ? admin.firestore() : null);
    let storedRawVal = null;

    if (bookingId) {
      const booking = await findBookingRecord({
        bookingId,
        bookingCollection,
        firestore: fsDb,
      });
      if (!booking) {
        return fail(res, 404, 'Booking not found.');
      }

      const callerIsOwner = Boolean(booking.ownerUid && booking.ownerUid === String(req.user.uid));
      const callerIsAdmin = isAdmin(req.auth);
      const callerIsAssignedAgent = callerIsAssignedAgentForBooking(booking, req.auth);

      if (!callerIsOwner && !callerIsAdmin && !callerIsAssignedAgent) {
        return fail(res, 403, 'Access denied: this booking document does not belong to you.');
      }

      if (callerIsAssignedAgent && !callerIsOwner && !callerIsAdmin) {
        const raw = booking.rawRecord || {};
        const explicitlyShared =
          raw.sharedWithAgent === true ||
          (raw.sharedWithAgent !== false && hasDocs(raw.documents || raw.vaultDocuments));
        if (!explicitlyShared) {
          return fail(res, 403, 'Student has not shared documents on this booking yet.');
        }
      }

      const combinedDocs = {
        ...(booking.rawRecord?.vaultDocuments || {}),
        ...(booking.rawRecord?.documents || {}),
      };
      storedRawVal = findStoredDocumentValue(combinedDocs, docKey);
    } else {
      const effectiveUid = targetUid || String(req.user.uid);
      if (effectiveUid !== String(req.user.uid) && !isAdmin(req.auth)) {
        return fail(res, 403, 'Access denied: cannot access another student vault.');
      }
      if (!fsDb) {
        return fail(res, 503, 'Document vault store is unavailable.');
      }

      for (const colName of ['Users', 'users']) {
        const snap = await fsDb.collection(colName).doc(effectiveUid).get().catch(() => null);
        if (snap?.exists) {
          const data = snap.data() || {};
          storedRawVal = findStoredDocumentValue(data.documents || data.vaultDocuments || {}, docKey);
          if (storedRawVal) break;
        }
      }
    }

    if (!storedRawVal) {
      return fail(res, 404, 'Requested document not found on this user or booking.');
    }

    const parsed = parseVaultRef(storedRawVal);
    if (!parsed) {
      return fail(res, 404, 'Document reference is invalid or unavailable.');
    }

    if (parsed.kind === 'private') {
      const signed = buildCloudinaryPrivateDownloadUrl({
        publicId: parsed.publicId,
        format: parsed.format,
        resourceType: parsed.resourceType,
        type: 'private',
        attachment,
      });
      return ok(res, {
        storage: 'private',
        url: signed.url,
        expiresAt: signed.expiresAt,
        expiresInSeconds: signed.expiresInSeconds,
        resourceType: parsed.resourceType,
        format: parsed.format,
      });
    }

    // Legacy public URL — ONLY returned after ownership/booking-membership verification above!
    return ok(res, {
      storage: 'legacy_public',
      url: parsed.url,
      expiresAt: null,
      expiresInSeconds: null,
      resourceType: parsed.resourceType || 'image',
      format: parsed.format || '',
    });
  } catch (error) {
    const status = Number(error?.status || 500);
    if (status >= 500) console.error('Signed URL error:', error?.message || error);
    return fail(res, status, status < 500 ? error.message : 'Unable to generate document access link.', error);
  }
});

// ===========================
// SLOT BOOKING API (Protected + No PII in availability)
// ===========================
router.get('/slots/availability', async (req, res) => {
  try {
    const selectedDate = sanitizeString(req.query?.date, 20);
    if (!selectedDate || !/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
      return ok(res, { bookedSlots: [] });
    }
    if (!admin.apps?.length) {
      return ok(res, { bookedSlots: [] });
    }
    const db = admin.firestore();
    const snap = await db.collection('Slot_Bookings').where('selectedDate', '==', selectedDate).get();
    const bookedSlots = [];
    snap.forEach((docSnap) => {
      const b = docSnap.data() || {};
      if (['Pending', 'Confirmed'].includes(String(b.status || '').trim()) && b.selectedSlot) {
        bookedSlots.push(b.selectedSlot);
      }
    });
    return ok(res, { bookedSlots: Array.from(new Set(bookedSlots)) });
  } catch (error) {
    return fail(res, 500, 'Unable to check slot availability.', error);
  }
});

router.post('/slots/book', firebaseStudentAuth, studentWriteLimiter, async (req, res) => {
  try {
    const formType = sanitizeString(req.body?.formType || req.body?.exam, 160);
    const examId = sanitizeString(req.body?.examId, 120);
    const category = normalizeCategoryLabel(req.body?.category || 'General');
    const fullName = sanitizeString(req.body?.fullName, 120);
    const phone = sanitizeString(req.body?.phone, 20).replace(/\D/g, '').slice(-10);
    const email = sanitizeString(req.body?.email || req.student.email, 160).toLowerCase();
    const selectedDate = sanitizeString(req.body?.selectedDate, 20);
    const selectedSlot = sanitizeString(req.body?.selectedSlot, 40);
    const message = sanitizeString(req.body?.message, 500);
    const institute = sanitizeString(req.body?.institute, 120);

    if (!formType || !fullName || !/^[6-9]\d{9}$/.test(phone) || !selectedDate || !selectedSlot) {
      return fail(res, 400, 'Please fill all required slot booking fields cleanly.');
    }
    if (!admin.apps?.length) {
      return fail(res, 503, 'Booking service unavailable.');
    }

    const activeSameExam = await findStudentActiveSameExamForm(req.student.uid, {
      examId,
      exam: formType,
      includeLive: true,
    });
    if (activeSameExam) {
      return res.status(409).json({
        success: false,
        code: 'ACTIVE_FORM_IN_PROGRESS',
        message: `Your form for ${formType} is currently processing. Check your status until it is marked Filled.`,
        activeForm: activeSameExam,
      });
    }

    const db = admin.firestore();
    const existingSnap = await db.collection('Slot_Bookings').where('selectedDate', '==', selectedDate).get();
    const conflict = existingSnap.docs.some((d) => {
      const data = d.data() || {};
      return data.selectedSlot === selectedSlot && ['Pending', 'Confirmed'].includes(String(data.status || '').trim());
    });
    if (conflict) {
      return fail(res, 409, 'This slot has just been booked. Please select another slot.');
    }

    const [configDoc, examDoc] = await Promise.all([
      PaymentConfig.findOne({ key: 'default' }).lean().catch(() => null),
      mongoose.connection.readyState === 1 && examId && isObjectId(examId)
        ? Exam.findById(examId).select('title examName slug feeBreakdown fees').lean().catch(() => null)
        : Promise.resolve(null),
    ]);

    const {
      amountPaise,
      formFeePaise,
      fillupChargePaise,
      examId: resolvedExamId,
    } = resolveServerAmountPaise({
      serviceType: formType,
      exam: formType,
      examId,
      category,
      examDoc,
      configDoc,
    });

    const nowStr = Date.now().toString().slice(-6);
    const rand = Math.floor(100 + Math.random() * 900);
    const bookingId = `EDU-SLOT-${nowStr}${rand}`;

    const slotShareExplicit = Boolean(req.body?.shareWithAgent === true);
    const slotSharedDocs = slotShareExplicit ? sanitizeSharedDocuments(req.body?.documents || {}) : {};
    const slotHasSharedDocs = slotShareExplicit && hasDocs(slotSharedDocs);

    const docPayload = {
      bookingId,
      userId: String(req.student.uid),
      uid: String(req.student.uid),
      formType,
      exam: formType,
      examId: resolvedExamId || examId,
      category,
      institute: institute || 'Online',
      fullName,
      phone,
      mobile: phone,
      email: email || null,
      selectedDate,
      selectedSlot,
      slotDate: selectedDate,
      slotTime: selectedSlot,
      message: message || null,
      documents: slotSharedDocs,
      vaultDocuments: slotSharedDocs,
      hasUploadedDocuments: slotHasSharedDocs,
      sharedWithAgent: slotHasSharedDocs,
      ...(slotHasSharedDocs ? { sharedDocumentsAt: new Date().toISOString() } : {}),
      status: 'Pending',
      source: 'Book Slot Page',
      paymentStatus: 'Pending',
      paymentAmount: String(Math.round(amountPaise / 100)),
      formFeePaise,
      fillupChargePaise,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    };

    const ref = await db.collection('Slot_Bookings').add(docPayload);
    setImmediate(() => {
      dispatchSlotBookingTelegramAlert({
        ...docPayload,
        docId: ref.id,
        amountPaise,
      }).catch(() => {});
    });
    return res.status(201).json({
      success: true,
      booking: {
        docId: ref.id,
        bookingCollection: 'Slot_Bookings',
        serviceType: 'slot',
        ...docPayload,
        createdAt: new Date().toISOString(),
        amountPaise,
      },
    });
  } catch (error) {
    console.error('Slot book error:', error.message);
    return fail(res, 500, 'Could not book slot right now.', error);
  }
});

router.get('/slots/my', firebaseStudentAuth, async (req, res) => {
  try {
    if (!admin.apps?.length) return ok(res, { bookings: [] });
    const db = admin.firestore();
    const snap = await db
      .collection('Slot_Bookings')
      .where('userId', '==', String(req.student.uid))
      .get();

    const bookings = snap.docs
      .map((d) => {
        const data = d.data() || {};
        return {
          docId: d.id,
          bookingId: data.bookingId || d.id,
          bookingCollection: 'Slot_Bookings',
          serviceType: 'slot',
          examName: data.formType || data.exam || 'Slot Booking',
          examId: data.examId || '',
          category: data.category || 'General',
          institute: data.institute || '',
          tokenNumber: data.tokenNumber || '',
          assignedTo:
            String(data.assignedTo || data.assignedAgentName || data.acceptedAgentName || '').trim().toLowerCase() ===
            'unassigned'
              ? ''
              : String(data.assignedTo || data.assignedAgentName || data.acceptedAgentName || '').trim(),
          assignedAgentName:
            String(data.assignedAgentName || data.acceptedAgentName || data.assignedTo || '').trim().toLowerCase() ===
            'unassigned'
              ? ''
              : String(data.assignedAgentName || data.acceptedAgentName || data.assignedTo || '').trim(),
          acceptedAgentName: String(data.acceptedAgentName || '').trim(),
          assignedAgentId: String(data.assignedAgentId || data.acceptedAgentId || '').trim(),
          applicationNumber: data.applicationNumber || '',
          fullName: data.fullName || '',
          phone: data.phone || '',
          email: data.email || '',
          selectedDate: data.selectedDate || '',
          selectedSlot: data.selectedSlot || '',
          message: data.message || '',
          officialRemarks: data.officialRemarks || '',
          status: data.status || 'Pending',
          paymentStatus: data.paymentStatus || 'Pending',
          paymentAmount: data.paymentAmount || '',
          paymentId: data.paymentId || '',
          formFeePaise: Number(data.formFeePaise || 0),
          fillupChargePaise: Number(data.fillupChargePaise || 0),
          documents: data.documents || data.vaultDocuments || {},
          sharedWithAgent: Boolean(data.sharedWithAgent || hasDocs(data.documents || {})),
          sharedDocumentsAt: data.sharedDocumentsAt || null,
          createdAt: data.createdAt?.toDate?.()?.toISOString?.() || data.createdAt || null,
        };
      })
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return ok(res, { bookings });
  } catch (error) {
    return fail(res, 500, 'Unable to load slot bookings.', error);
  }
});

router.get('/slots/track/:bookingId', firebaseStudentAuth, async (req, res) => {
  try {
    const cleanId = sanitizeString(req.params.bookingId, 120);
    if (!cleanId) return fail(res, 400, 'Booking ID is required.');
    if (!admin.apps?.length) return fail(res, 503, 'Booking service unavailable.');
    const db = admin.firestore();
    const byCode = await db.collection('Slot_Bookings').where('bookingId', '==', cleanId).limit(1).get();
    let docSnap = byCode.empty ? null : byCode.docs[0];
    if (!docSnap) {
      const byDoc = await db.collection('Slot_Bookings').doc(cleanId).get().catch(() => null);
      if (byDoc?.exists) docSnap = byDoc;
    }
    if (!docSnap) return fail(res, 404, 'Booking not found.');
    const data = docSnap.data() || {};
    const owner = String(data.userId || data.uid || '');
    if (owner && owner !== String(req.student.uid)) {
      return fail(res, 403, 'Access denied for this booking.');
    }
    return ok(res, {
      booking: {
        docId: docSnap.id,
        bookingId: data.bookingId || docSnap.id,
        examName: data.formType || data.exam || 'Slot Booking',
        examId: data.examId || '',
        category: data.category || 'General',
        fullName: data.fullName || '',
        selectedDate: data.selectedDate || '',
        selectedSlot: data.selectedSlot || '',
        status: data.status || 'Pending',
        paymentStatus: data.paymentStatus || 'Pending',
        paymentAmount: data.paymentAmount || '',
        paymentId: data.paymentId || '',
        formFeePaise: Number(data.formFeePaise || 0),
        fillupChargePaise: Number(data.fillupChargePaise || 0),
        officialRemarks: data.officialRemarks || '',
        createdAt: data.createdAt?.toDate?.()?.toISOString?.() || null,
      },
    });
  } catch (error) {
    return fail(res, 500, 'Unable to track booking.', error);
  }
});

router.patch(['/student/request/:id/cancel', '/student/live-requests/:id/cancel', '/student/live-request/:id/cancel'], firebaseStudentAuth, async (req, res) => {
  try {
    const cleanId = sanitizeString(req.params.id, 160);
    if (!cleanId) return fail(res, 400, 'Request ID is required.');
    const idFilter = isObjectId(cleanId)
      ? { $or: [{ _id: cleanId }, { firebaseRequestId: cleanId }] }
      : { firebaseRequestId: cleanId };

    const request = await LiveRequest.findOneAndUpdate(
      {
        $and: [
          idFilter,
          { $or: [{ firebaseUserId: req.student.uid }, { userId: req.student.uid }] },
        ],
        status: { $in: [STATUS.SEARCHING, STATUS.OFFERED] },
      },
      {
        $set: {
          status: STATUS.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: 'student_cancelled',
          offerAgentId: null,
          offerAgentEmployeeId: null,
          offerAgentName: null,
          offerExpiresAt: null,
          offerToken: null,
        },
      },
      { returnDocument: 'after' }
    );

    if (!request) return fail(res, 409, 'Request cannot be cancelled now.');

    if (request.firebaseRequestId && admin.apps?.length) {
      await admin.firestore().collection('Live_Form_Requests').doc(request.firebaseRequestId).set({
        status: 'Cancelled',
        cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    return ok(res, { request });
  } catch (error) {
    return fail(res, 500, 'Cancel failed.', error);
  }
});

// ===========================
// AGENT API
// ===========================

// Server-side Admin endpoint: create employee with scrypt-hashed PIN (never plaintext)
router.post('/admin/employees', verifyAdminAccess, async (req, res) => {
  try {
    if (!admin.apps?.length) {
      return fail(res, 503, 'Authentication service is unavailable.');
    }

    const name = sanitizeString(req.body?.name, 120);
    const email = sanitizeString(req.body?.email || '', 160).toLowerCase();
    const rawPin = sanitizeString(req.body?.pin, 30);
    const institute = sanitizeString(req.body?.institute || 'Online', 120) || 'Online';
    const role = sanitizeString(req.body?.role || 'Form Filling (NEET/JEE)', 120);

    if (!name || rawPin.length < 4) {
      return fail(res, 400, 'Employee name and an Access PIN of at least 4 characters are required.');
    }
    if (!email || !EMAIL_RE.test(email) || isDisposableEmailSync(email)) {
      return fail(
        res,
        400,
        'A valid official email address (non-disposable) is required so the agent can receive Login OTPs.'
      );
    }

    const db = admin.firestore();
    const existingSnap = await db.collection('Employees').get();
    const duplicate = existingSnap.docs.some((d) => {
      const data = d.data() || {};
      const existingName = String(data.name || '').trim().toLowerCase();
      const existingEmail = String(data.email || '').trim().toLowerCase();
      return existingName === name.toLowerCase() || existingEmail === email;
    });
    if (duplicate) {
      return fail(res, 409, 'An employee with this name or email already exists.');
    }

    const pinHash = await hashSecret(rawPin);
    const docPayload = {
      name,
      email,
      pinHash,
      institute,
      role,
      assignedCount: 0,
      active: true,
      leaves: [],
      breakMinutesToday: 0,
      createdAt: admin.firestore.FieldValue?.serverTimestamp
        ? admin.firestore.FieldValue.serverTimestamp()
        : new Date().toISOString(),
    };

    const ref = await db.collection('Employees').add(docPayload);
    return ok(res, {
      employee: {
        id: ref.id,
        name,
        email,
        institute,
        role,
        assignedCount: 0,
        active: true,
      },
      message: 'Employee added with hashed PIN and verified OTP email.',
    });
  } catch (error) {
    return fail(res, 500, 'Failed to create employee.', error);
  }
});

// Admin endpoint to add/update official email (or role/institute/PIN) on an existing employee
router.patch('/admin/employees/:id', verifyAdminAccess, async (req, res) => {
  try {
    if (!admin.apps?.length) {
      return fail(res, 503, 'Authentication service is unavailable.');
    }
    const empId = sanitizeString(req.params.id, 120);
    if (!empId) return fail(res, 400, 'Employee ID is required.');

    const db = admin.firestore();
    const empRef = db.collection('Employees').doc(empId);
    const empSnap = await empRef.get();
    if (!empSnap.exists) return fail(res, 404, 'Employee not found.');

    const patch = {};
    if (req.body?.email !== undefined) {
      const nextEmail = sanitizeString(req.body.email, 160).toLowerCase();
      if (!nextEmail || !EMAIL_RE.test(nextEmail) || isDisposableEmailSync(nextEmail)) {
        return fail(res, 400, 'Please enter a valid non-disposable email address.');
      }
      const allSnap = await db.collection('Employees').get();
      const emailConflict = allSnap.docs.some((d) => {
        if (d.id === empId) return false;
        return String(d.data()?.email || '').trim().toLowerCase() === nextEmail;
      });
      if (emailConflict) {
        return fail(res, 409, 'This email address is already assigned to another agent.');
      }
      patch.email = nextEmail;
    }

    if (req.body?.name !== undefined) {
      const nextName = sanitizeString(req.body.name, 120);
      if (!nextName) return fail(res, 400, 'Name cannot be empty.');
      patch.name = nextName;
    }
    if (req.body?.institute !== undefined) {
      patch.institute = sanitizeString(req.body.institute, 120) || 'Online';
    }
    if (req.body?.role !== undefined) {
      patch.role = sanitizeString(req.body.role, 120) || 'Form Filling (NEET/JEE)';
    }
    if (req.body?.active !== undefined) {
      patch.active = Boolean(req.body.active);
    }
    if (req.body?.pin !== undefined && sanitizeString(req.body.pin, 30)) {
      const rawPin = sanitizeString(req.body.pin, 30);
      if (rawPin.length < 4) return fail(res, 400, 'PIN must be at least 4 characters.');
      patch.pinHash = await hashSecret(rawPin);
      if (admin.firestore.FieldValue?.delete) {
        patch.pin = admin.firestore.FieldValue.delete();
      }
    }

    if (Object.keys(patch).length === 0) {
      return fail(res, 400, 'No valid update fields provided.');
    }

    patch.updatedAt = admin.firestore.FieldValue?.serverTimestamp
      ? admin.firestore.FieldValue.serverTimestamp()
      : new Date().toISOString();

    await empRef.set(patch, { merge: true });

    const liveAgentSet = {};
    if (patch.email) liveAgentSet.email = patch.email;
    if (patch.name) liveAgentSet.name = patch.name;
    if (patch.institute) liveAgentSet.institute = patch.institute;
    if (patch.active !== undefined) liveAgentSet.active = patch.active;
    if (Object.keys(liveAgentSet).length > 0 && mongoose.connection.readyState === 1) {
      await LiveAgent.updateOne({ employeeId: empId }, { $set: liveAgentSet }).catch(() => {});
    }

    const updatedData = { ...(empSnap.data() || {}), ...patch };
    const { pin: _p, pinHash: _ph, ...safeEmp } = updatedData;
    return ok(res, { employee: { id: empId, ...safeEmp } });
  } catch (error) {
    return fail(res, 500, 'Failed to update employee.', error);
  }
});

// Admin non-secret email transport diagnostics & live test-email endpoint
router.get('/admin/email-status', verifyAdminAccess, (req, res) => {
  const diag =
    typeof getEmailTransportDiagnostics === 'function'
      ? getEmailTransportDiagnostics()
      : { configured: false, providers: [], senderHint: '' };
  return ok(res, diag);
});

router.post('/admin/test-email', verifyAdminAccess, async (req, res) => {
  try {
    const rawTarget = sanitizeString(req.body?.to || req.auth?.email || '', 160).toLowerCase();
    if (!rawTarget || !EMAIL_RE.test(rawTarget)) {
      return fail(res, 400, 'Please provide a valid recipient email address.');
    }
    const result = await sendTransactionalEmail({
      to: rawTarget,
      subject: 'Edufills Agent OTP Email Test',
      text: `This is a test email from Edufills Backend (${new Date().toISOString()}). Your Agent Panel OTP email delivery is working!`,
      html: `<div style="font-family:Arial,sans-serif;padding:20px;border:1px solid #e2e8f0;border-radius:12px;"><h3 style="margin:0 0 8px;color:#065f46;">Edufills Email Test Successful</h3><p style="margin:0;color:#475569;font-size:14px;">Your Agent Panel OTP email transport is working properly (${new Date().toISOString()}).</p></div>`,
    });
    return ok(res, {
      to: rawTarget,
      provider: result?.provider || 'configured',
      message: `Test email sent successfully to ${rawTarget}.`,
    });
  } catch (mailErr) {
    const detail = formatErrorDetail(mailErr);
    const status = mailErr?.code === 'EMAIL_SERVICE_UNCONFIGURED' ? 503 : 502;
    return fail(res, status, detail || 'Unable to send test email right now.');
  }
});

async function issueAgentAuthSession(db, matchedDoc, empData) {
  const firebaseUid = `agent_${matchedDoc.id}`;
  const empEmail = sanitizeString(empData.email || '', 160).toLowerCase();
  const institute = sanitizeString(empData.institute || 'Online', 120) || 'Online';
  const isOnlineRole =
    empData.agentType === 'online' ||
    empData.isOnlineAgent === true ||
    institute.toLowerCase().includes('online');
  const resolvedType = isOnlineRole ? 'online' : 'camp';

  const agentDoc = await LiveAgent.findOneAndUpdate(
    { employeeId: matchedDoc.id },
    {
      $set: {
        employeeId: matchedDoc.id,
        name: sanitizeString(empData.name || 'Agent', 120),
        institute,
        phone: sanitizeString(empData.phone || empData.mobile || '', 30),
        email: empEmail,
        firebaseUid,
        skills: Array.isArray(empData.skills) && empData.skills.length ? empData.skills : ['ALL'],
        agentType: resolvedType,
        active: true,
        lastHeartbeatAt: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' }
  );

  const activeForLogin = agentDoc?._id
    ? await LiveRequest.find({
        acceptedAgentId: agentDoc._id,
        status: { $in: [STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
      }).limit(1)
    : [];
  const verifiedBusy = activeForLogin.length > 0;
  if (agentDoc?.isBusy && !verifiedBusy) {
    await LiveAgent.updateOne(
      { _id: agentDoc._id },
      { $set: { isBusy: false, currentLiveRequestId: null } }
    ).catch(() => {});
    await db
      .collection('Employees')
      .doc(matchedDoc.id)
      .set({ busy: false, isBusy: false, currentLiveRequestId: null, currentStudentId: null }, { merge: true })
      .catch(() => {});
  }

  const customToken = await admin.auth().createCustomToken(firebaseUid, {
    agent: true,
    staff: true,
    role: 'agent',
    employeeId: matchedDoc.id,
    mfaVerified: true,
    ...(empEmail ? { email: empEmail } : {}),
  });

  const { pin: _hiddenPin, pinHash: _hiddenPinHash, ...safeEmpData } = empData;

  return {
    customToken,
    agent: {
      id: matchedDoc.id,
      employeeId: matchedDoc.id,
      ...safeEmpData,
      agentType: resolvedType,
      isOnlineAgent: isOnlineRole,
      isLiveOnline: Boolean(agentDoc?.isLiveOnline || empData.isLiveOnline),
      isBusy: verifiedBusy,
      busy: verifiedBusy,
      currentLiveRequestId: verifiedBusy ? agentDoc?.currentLiveRequestId || null : null,
    },
  };
}

// Step 1: Server-side Agent Login (Name + Email + PIN) -> sends 6-digit Email OTP (does NOT issue token until verified)
router.post('/agent/login', agentLoginLimiter, async (req, res) => {
  try {
    const cleanName = sanitizeString(req.body?.name || req.body?.agentName, 120);
    const cleanEmail = sanitizeString(req.body?.email || '', 160).toLowerCase();
    const cleanPin = sanitizeString(req.body?.pin, 30);

    if (!cleanName || !cleanPin) {
      return fail(res, 400, 'Agent Name and Access PIN are required.');
    }
    if (!admin.apps?.length) {
      return fail(res, 503, 'Authentication service is unavailable.');
    }

    const db = admin.firestore();
    const snap = await db.collection('Employees').get();
    const normalizedInput = cleanName.toLowerCase();

    const matchingDocs = [];
    for (const docSnap of snap.docs) {
      const data = docSnap.data() || {};
      const docName = String(data.name || '').trim().toLowerCase();
      const docEmail = String(data.email || '').trim().toLowerCase();
      if (docName === normalizedInput || (docEmail && docEmail === normalizedInput)) {
        matchingDocs.push(docSnap);
      }
    }

    // Prefer active employees (and email-matching ones when email is supplied) over deactivated duplicates
    const matchedDoc =
      (cleanEmail &&
        matchingDocs.find((d) => {
          const dt = d.data() || {};
          return dt.active !== false && String(dt.email || '').trim().toLowerCase() === cleanEmail;
        })) ||
      matchingDocs.find((d) => (d.data() || {}).active !== false) ||
      matchingDocs[0] ||
      null;

    if (!matchedDoc) {
      return fail(res, 401, 'Invalid Agent Name or Access PIN.');
    }

    const empData = matchedDoc.data() || {};
    if (empData.active === false) {
      return fail(res, 403, 'This agent account has been deactivated.');
    }

    const storedCredential = empData.pinHash || empData.pin;
    const isPinValid = await verifySecret(cleanPin, storedCredential);
    if (!isPinValid) {
      return fail(res, 401, 'Invalid Agent Name or Access PIN.');
    }

    // Require email registered in Admin Panel before granting login access
    const registeredEmail = sanitizeString(empData.email || '', 160).toLowerCase();
    if (!registeredEmail || !EMAIL_RE.test(registeredEmail)) {
      return res.status(403).json({
        success: false,
        code: 'AGENT_EMAIL_REQUIRED',
        message:
          'Aapka email Admin Panel me add nahi hai. Pehle Admin Panel -> Team & Agents me jakar apna email add karwayein, uske baad hi login OTP aayega.',
      });
    }

    if (cleanEmail && cleanEmail !== registeredEmail) {
      return res.status(401).json({
        success: false,
        code: 'EMAIL_MISMATCH',
        message: 'Entered email does not match your registered email in Admin Panel.',
      });
    }

    // Upgrade legacy plaintext PIN records transparently to scrypt hash
    if (!empData.pinHash && empData.pin !== undefined) {
      const upgradedHash = await hashSecret(cleanPin);
      const deletePinVal = admin.firestore.FieldValue?.delete
        ? admin.firestore.FieldValue.delete()
        : null;
      await db
        .collection('Employees')
        .doc(matchedDoc.id)
        .set({ pinHash: upgradedHash, pin: deletePinVal }, { merge: true })
        .catch(() => {});
    }

    const challengeId = crypto.randomBytes(24).toString('hex');
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashAgentOtp(challengeId, otp);
    const now = Date.now();

    await AgentLoginOtp.create({
      challengeId,
      employeeId: matchedDoc.id,
      agentName: sanitizeString(empData.name || cleanName, 120),
      email: registeredEmail,
      otpHash,
      attempts: 0,
      maxAttempts: 5,
      consumed: false,
      resendAvailableAt: new Date(now + OTP_RESEND_COOLDOWN_MS),
      expiresAt: new Date(now + OTP_TTL_MS),
    });

    try {
      await sendAgentOtpEmail({
        to: registeredEmail,
        agentName: empData.name || cleanName,
        otp,
      });
    } catch (mailErr) {
      await AgentLoginOtp.deleteOne({ challengeId }).catch(() => {});
      const detail = formatErrorDetail(mailErr);
      console.error('Agent OTP email send error:', detail);
      const status = mailErr?.code === 'EMAIL_SERVICE_UNCONFIGURED' ? 503 : 502;
      return fail(res, status, detail || 'Unable to send OTP email right now.');
    }

    return ok(res, {
      otpRequired: true,
      challengeId,
      maskedEmail: maskEmailAddress(registeredEmail),
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      resendCooldownSeconds: Math.round(OTP_RESEND_COOLDOWN_MS / 1000),
      message: 'A 6-digit OTP has been sent to your registered email.',
    });
  } catch (error) {
    console.error('Agent login error:', error.message);
    return fail(res, 500, 'Unable to sign in agent right now.', error);
  }
});

// Step 2: Verify 6-digit Email OTP -> issues isolated Firebase Custom Token
router.post('/agent/verify-otp', agentOtpLimiter, async (req, res) => {
  try {
    const challengeId = sanitizeString(req.body?.challengeId, 100);
    const cleanOtp = sanitizeString(req.body?.otp, 12).replace(/\D/g, '');

    if (!challengeId || !/^\d{6}$/.test(cleanOtp)) {
      return fail(res, 400, 'Valid challenge ID and 6-digit OTP are required.');
    }
    if (!admin.apps?.length) {
      return fail(res, 503, 'Authentication service is unavailable.');
    }

    const challenge = await AgentLoginOtp.findOne({ challengeId });
    if (!challenge || challenge.consumed || new Date(challenge.expiresAt).getTime() <= Date.now()) {
      return fail(res, 400, 'OTP expired or invalid. Please sign in again.');
    }

    if (challenge.attempts >= challenge.maxAttempts) {
      await AgentLoginOtp.updateOne({ _id: challenge._id }, { $set: { consumed: true } }).catch(() => {});
      return fail(res, 429, 'Too many incorrect OTP attempts. Please sign in again.');
    }

    const candidateHash = hashAgentOtp(challengeId, cleanOtp);
    const expectedBuf = Buffer.from(String(challenge.otpHash), 'hex');
    const actualBuf = Buffer.from(candidateHash, 'hex');
    const matches =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!matches) {
      const nextAttempts = challenge.attempts + 1;
      const exhausted = nextAttempts >= challenge.maxAttempts;
      await AgentLoginOtp.updateOne(
        { _id: challenge._id },
        { $set: { attempts: nextAttempts, ...(exhausted ? { consumed: true } : {}) } }
      );
      return fail(
        res,
        exhausted ? 429 : 401,
        exhausted
          ? 'Too many incorrect OTP attempts. Please sign in again.'
          : `Incorrect OTP. ${challenge.maxAttempts - nextAttempts} attempt(s) remaining.`
      );
    }

    const claimed = await AgentLoginOtp.findOneAndUpdate(
      { _id: challenge._id, consumed: false },
      { $set: { consumed: true } },
      { new: true }
    );
    if (!claimed) {
      return fail(res, 400, 'This OTP has already been used. Please sign in again.');
    }

    const db = admin.firestore();
    const matchedDoc = await db.collection('Employees').doc(String(challenge.employeeId)).get();
    if (!matchedDoc.exists) {
      return fail(res, 403, 'Agent account no longer exists.');
    }
    const empData = matchedDoc.data() || {};
    if (empData.active === false) {
      return fail(res, 403, 'This agent account has been deactivated.');
    }

    const session = await issueAgentAuthSession(db, matchedDoc, empData);
    return ok(res, session);
  } catch (error) {
    console.error('Agent OTP verify error:', error.message);
    return fail(res, 500, 'Unable to verify OTP right now.', error);
  }
});

// Step 2b: Resend 6-digit Email OTP (enforces 30s cooldown)
router.post('/agent/resend-otp', agentOtpLimiter, async (req, res) => {
  try {
    const challengeId = sanitizeString(req.body?.challengeId, 100);
    if (!challengeId) return fail(res, 400, 'Challenge ID is required.');

    const challenge = await AgentLoginOtp.findOne({ challengeId });
    if (!challenge || challenge.consumed || new Date(challenge.expiresAt).getTime() <= Date.now()) {
      return fail(res, 400, 'OTP session expired. Please sign in again.');
    }

    const waitMs = new Date(challenge.resendAvailableAt).getTime() - Date.now();
    if (waitMs > 0) {
      return fail(res, 429, `Please wait ${Math.ceil(waitMs / 1000)}s before requesting a new OTP.`);
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashAgentOtp(challengeId, otp);
    const now = Date.now();

    await AgentLoginOtp.updateOne(
      { _id: challenge._id },
      {
        $set: {
          otpHash,
          attempts: 0,
          resendAvailableAt: new Date(now + OTP_RESEND_COOLDOWN_MS),
          expiresAt: new Date(now + OTP_TTL_MS),
        },
      }
    );

    try {
      await sendAgentOtpEmail({
        to: challenge.email,
        agentName: challenge.agentName,
        otp,
      });
    } catch (mailErr) {
      const detail = formatErrorDetail(mailErr);
      console.error('Agent OTP resend error:', detail);
      const status = mailErr?.code === 'EMAIL_SERVICE_UNCONFIGURED' ? 503 : 502;
      return fail(res, status, detail || 'Unable to resend OTP email right now.');
    }

    return ok(res, {
      maskedEmail: maskEmailAddress(challenge.email),
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      resendCooldownSeconds: Math.round(OTP_RESEND_COOLDOWN_MS / 1000),
      message: 'A new 6-digit OTP has been sent to your registered email.',
    });
  } catch (error) {
    return fail(res, 500, formatErrorDetail(error) || 'Unable to resend OTP right now.', error);
  }
});

// Server-verified session restore for Agent Terminal (prevents forged client sessions)
router.get('/agent/me', firebaseAuth, requireAgent, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const claimedEmployeeId = sanitizeString(req.auth?.employeeId || req.auth?.employee_id || '', 120);
    const uid = sanitizeString(req.auth?.uid || '', 160);
    const email = sanitizeString(req.auth?.email || '', 160).toLowerCase();

    let agentDoc = await LiveAgent.findOne({
      $or: [
        ...(claimedEmployeeId ? [{ employeeId: claimedEmployeeId }] : []),
        ...(uid ? [{ firebaseUid: uid }] : []),
        ...(email ? [{ email }] : []),
      ],
    });

    const targetEmployeeId = claimedEmployeeId || sanitizeString(agentDoc?.employeeId || '', 120);
    let empId = targetEmployeeId;
    let empData = null;

    if (admin.apps?.length) {
      const db = admin.firestore();
      if (empId) {
        const snap = await db.collection('Employees').doc(empId).get().catch(() => null);
        if (snap?.exists) {
          empData = snap.data() || {};
        }
      } else if (email) {
        const qSnap = await db.collection('Employees').where('email', '==', email).limit(1).get().catch(() => null);
        if (qSnap && !qSnap.empty) {
          empId = qSnap.docs[0].id;
          empData = qSnap.docs[0].data() || {};
        }
      }
    }

    if (empData && empData.active === false) {
      return fail(res, 403, 'This agent account has been deactivated.');
    }

    if (empData && !isAdmin(req.auth)) {
      const registeredEmail = sanitizeString(empData.email || '', 160).toLowerCase();
      if (!registeredEmail) {
        return res.status(403).json({
          success: false,
          code: 'AGENT_EMAIL_REQUIRED',
          message: 'Aapka email Admin Panel me add nahi hai. Pehle Admin Panel me email add karwayein.',
        });
      }
      if (email && email !== registeredEmail) {
        return res.status(403).json({
          success: false,
          code: 'AGENT_OTP_REQUIRED',
          message: 'Registered email updated. Please log in again with your new Email OTP.',
        });
      }
    }

    if (!empData && !agentDoc) {
      if (!isAdmin(req.auth)) {
        return fail(res, 403, 'Agent profile not found or access revoked.');
      }
    }

    if (!agentDoc && empId && empData) {
      const institute = sanitizeString(empData.institute || 'Online', 120) || 'Online';
      const isOnlineRole =
        empData.agentType === 'online' ||
        empData.isOnlineAgent === true ||
        institute.toLowerCase().includes('online');
      agentDoc = await LiveAgent.findOneAndUpdate(
        { employeeId: empId },
        {
          $set: {
            employeeId: empId,
            name: sanitizeString(empData.name || req.auth?.name || 'Agent', 120),
            institute,
            phone: sanitizeString(empData.phone || empData.mobile || '', 30),
            email: sanitizeString(empData.email || email, 160).toLowerCase(),
            firebaseUid: uid,
            skills: Array.isArray(empData.skills) && empData.skills.length ? empData.skills : ['ALL'],
            agentType: isOnlineRole ? 'online' : 'camp',
            active: true,
          },
        },
        { upsert: true, returnDocument: 'after' }
      ).catch(() => null);
    }

    const resolvedInstitute = sanitizeString(empData?.institute || agentDoc?.institute || 'Online', 120) || 'Online';
    const isOnlineRole =
      empData?.agentType === 'online' ||
      empData?.isOnlineAgent === true ||
      agentDoc?.agentType === 'online' ||
      resolvedInstitute.toLowerCase().includes('online');
    const resolvedType = isOnlineRole ? 'online' : 'camp';

    const activeForLogin = agentDoc?._id
      ? await LiveRequest.find({
          acceptedAgentId: agentDoc._id,
          status: { $in: [STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
        }).limit(1)
      : [];
    const verifiedBusy = activeForLogin.length > 0;

    const { pin: _hiddenPin, pinHash: _hiddenPinHash, ...safeEmpData } = empData || {};
    const resolvedId = empId || agentDoc?.employeeId || String(agentDoc?._id || '');

    return ok(res, {
      agent: {
        id: resolvedId,
        employeeId: resolvedId,
        name: agentDoc?.name || safeEmpData.name || req.auth?.name || 'Agent',
        institute: resolvedInstitute,
        phone: agentDoc?.phone || safeEmpData.phone || safeEmpData.mobile || '',
        email: agentDoc?.email || safeEmpData.email || email,
        skills: safeEmpData.skills || agentDoc?.skills || ['ALL'],
        ...safeEmpData,
        agentType: resolvedType,
        isOnlineAgent: isOnlineRole,
        isLiveOnline: Boolean(agentDoc?.isLiveOnline || safeEmpData.isLiveOnline),
        isBusy: verifiedBusy,
        busy: verifiedBusy,
        currentLiveRequestId: verifiedBusy ? agentDoc?.currentLiveRequestId || null : null,
      },
    });
  } catch (error) {
    console.error('Agent session verify error:', error.message);
    return fail(res, 500, 'Unable to verify agent session right now.', error);
  }
});

// Agent panel should call this once after existing Firestore login.
// Body: { employeeId, name, institute, phone, skills }
router.post('/agent/sync', firebaseAuth, requireAgent, async (req, res) => {
  try {
    const {
      employeeId,
      name,
      institute = 'Online',
      phone = '',
      skills = ['ALL'],
      agentType: rawAgentType,
      isOnlineAgent,
    } = req.body;
    if (!employeeId || !name) return fail(res, 400, 'employeeId and name are required.');

    const existing = await LiveAgent.findOne({ employeeId });
    const claimedEmployeeId = String(req.auth.employeeId || req.auth.employee_id || '');
    if (!isAdmin(req.auth) && existing && !agentMatchesIdentity(existing, req.auth)) {
      return fail(res, 403, 'This employee account belongs to another user.');
    }
    if (!isAdmin(req.auth) && !existing && claimedEmployeeId !== String(employeeId)) {
      return fail(res, 403, 'Only an administrator can create an agent account without a matching employeeId claim.');
    }

    const typeText = String(rawAgentType || '').toLowerCase();
    const instituteText = String(institute || '').toLowerCase();
    const agentType = isOnlineAgent === true || typeText.includes('online') || instituteText.includes('online')
      ? 'online'
      : 'camp';

    let agent = await LiveAgent.findOneAndUpdate(
      { employeeId },
      {
        $set: {
          employeeId,
          name,
          institute,
          phone: sanitizeString(phone, 30),
          email: String(req.auth.email || '').toLowerCase(),
          firebaseUid: req.auth.uid,
          skills: Array.isArray(skills) && skills.length ? skills : ['ALL'],
          agentType,
          active: true,
          lastHeartbeatAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    // Self-heal stale busy flag whenever no active Accepted / In Progress request exists for this agent
    if (agent?.isBusy) {
      const activeAssigned = await LiveRequest.find({
        acceptedAgentId: agent._id,
        status: { $in: [STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
      }).limit(1);
      if (!activeAssigned.length) {
        agent =
          (await LiveAgent.findOneAndUpdate(
            { _id: agent._id },
            { $set: { isBusy: false, currentLiveRequestId: null } },
            { returnDocument: 'after' }
          )) || { ...agent, isBusy: false, currentLiveRequestId: null };
      }
    }

    return ok(res, { agent });
  } catch (error) {
    return fail(res, 500, 'Agent sync failed.', error);
  }
});

router.patch(['/agent/:agentKey/live', '/agent/:agentKey/live-status'], firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const { isLiveOnline } = req.body;

    const liveSet = {
      isLiveOnline: Boolean(isLiveOnline),
      liveStatus: isLiveOnline ? 'online' : 'offline',
      lastHeartbeatAt: new Date(),
      ...(isLiveOnline ? { agentType: 'online' } : { isBusy: false, currentLiveRequestId: null }),
    };

    const agent = await LiveAgent.findOneAndUpdate(
      { _id: req.liveAgent._id },
      { $set: liveSet },
      { returnDocument: 'after' }
    );

    if (!agent) return fail(res, 404, 'Agent not found. Call /agent/sync first.');

    if (isLiveOnline) {
      const waitingList = await LiveRequest.find({
        status: { $in: [STATUS.SEARCHING, STATUS.OFFERED] },
        $or: [{ offerAgentId: null }, { offerExpiresAt: { $lte: new Date() } }],
      }).sort({ createdAt: 1 }).limit(10);

      for (const waiting of waitingList) {
        await routeRequestToNextAgent(waiting._id, {
          reason: 'agent_came_live',
          force: true,
          resetSkippedIfWaiting: true,
        }).catch(console.error);
      }
    }

    return ok(res, { agent });
  } catch (error) {
    return fail(res, 500, 'Live status update failed.', error);
  }
});

router.post('/agent/:agentKey/heartbeat', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    await LiveAgent.updateOne({ _id: req.liveAgent._id }, { $set: { lastHeartbeatAt: new Date() } });
    return ok(res);
  } catch (error) {
    return fail(res, 500, 'Heartbeat failed.', error);
  }
});

router.get('/agent/:agentKey/offers', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    // Keep active polling agent's heartbeat fresh so background tab timer throttling never stalls routing.
    await LiveAgent.updateOne({ _id: req.liveAgent._id }, { $set: { lastHeartbeatAt: new Date() } });

    const now = new Date();
    const rawOffers = await LiveRequest.find({
      offerAgentId: req.liveAgent._id,
      status: STATUS.OFFERED,
      offerExpiresAt: { $gt: now },
    }).sort({ offerExpiresAt: 1 }).lean();

    const offers = rawOffers.map((item) => ({
      ...item,
      offerSeconds: Math.max(1, Math.ceil((new Date(item.offerExpiresAt).getTime() - now.getTime()) / 1000)),
    }));

    return ok(res, { offers });
  } catch (error) {
    return fail(res, 500, 'Unable to load offers.', error);
  }
});

router.get('/agent/:agentKey/queue', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const queue = await LiveRequest.find({
      acceptedAgentId: req.liveAgent._id,
      status: { $in: [STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
    }).sort({ acceptedAt: -1 });

    return ok(res, { queue });
  } catch (error) {
    return fail(res, 500, 'Unable to load queue.', error);
  }
});

// List open unassigned Slot Bookings visible to this agent
router.get('/agent/:agentKey/slots/available', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    if (!admin.apps?.length) return ok(res, { bookings: [] });
    const db = admin.firestore();
    const [snap, instInfo] = await Promise.all([
      db.collection('Slot_Bookings').get(),
      loadActiveInstitutesInfo(),
    ]);
    const agentInstKey = sanitizeString(req.liveAgent?.institute, 120).toLowerCase();

    const bookings = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() || {};
      const status = String(data.status || 'Pending').trim();
      const assigned = sanitizeString(data.assignedTo || data.assignedAgentName, 120);
      if (assigned || !['Pending', 'Confirmed', 'Arrived'].includes(status)) return;

      const slotInst = sanitizeString(data.institute, 120);
      const slotInstKey = slotInst.toLowerCase();
      const isSpecific = isSpecificInstituteName(slotInst);
      const instStats = isSpecific ? instInfo.byKey.get(slotInstKey) : null;
      const hasAgentsForSlotInst = Boolean(instStats && instStats.agentCount > 0);
      const matchesThisAgentInst = Boolean(isSpecific && agentInstKey && slotInstKey === agentInstKey);

      // If this NEET/camp institute has active agents in DB, prioritize/assign visibility to those institute agents.
      if (hasAgentsForSlotInst && !matchesThisAgentInst) return;

      bookings.push({
        id: docSnap.id,
        docId: docSnap.id,
        collectionName: 'Slot_Bookings',
        bookingId: data.bookingId || docSnap.id,
        fullName: data.fullName || data.name || 'Student',
        mobile: data.mobile || data.phone || '',
        phone: data.phone || data.mobile || '',
        email: data.email || '',
        exam: data.exam || data.formType || 'Slot Booking',
        examId: data.examId || '',
        category: data.category || 'General',
        institute: slotInst || 'Online',
        instituteMatch: matchesThisAgentInst,
        selectedDate: data.selectedDate || data.slotDate || '',
        selectedSlot: data.selectedSlot || data.slotTime || '',
        slotDate: data.slotDate || data.selectedDate || '',
        slotTime: data.slotTime || data.selectedSlot || '',
        message: data.message || '',
        status,
        paymentStatus: data.paymentStatus || 'Pending',
        paymentAmount: data.paymentAmount || '',
        formFeePaise: Number(data.formFeePaise || 0),
        fillupChargePaise: Number(data.fillupChargePaise || 0),
        paymentId: data.paymentId || '',
        userId: data.userId || data.uid || null,
        documents: data.documents || data.vaultDocuments || {},
        sharedWithAgent: Boolean(data.sharedWithAgent || hasDocs(data.documents || {})),
        sharedDocumentsAt: data.sharedDocumentsAt || null,
        createdAt: data.createdAt?.toDate?.()?.toISOString?.() || data.createdAt || null,
      });
    });

    bookings.sort((a, b) => {
      if (Boolean(b.instituteMatch) !== Boolean(a.instituteMatch)) {
        return Number(Boolean(b.instituteMatch)) - Number(Boolean(a.instituteMatch));
      }
      const dateCmp = String(a.selectedDate || '').localeCompare(String(b.selectedDate || ''));
      if (dateCmp !== 0) return dateCmp;
      return (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0);
    });

    return ok(res, { bookings });
  } catch (error) {
    return fail(res, 500, 'Unable to load available slot bookings.', error);
  }
});

// Atomically accept an open Slot Booking so only one agent owns it and it disappears from all others
router.post('/agent/:agentKey/slots/:slotId/accept', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const slotId = sanitizeString(req.params.slotId, 160);
    if (!slotId) return fail(res, 400, 'Slot ID is required.');
    if (!admin.apps?.length) return fail(res, 503, 'Booking service unavailable.');

    const db = admin.firestore();
    const slotRef = db.collection('Slot_Bookings').doc(slotId);
    const agentEmployeeId = req.liveAgent.employeeId || String(req.liveAgent._id);
    const agentName = req.liveAgent.name;

    const applyClaim = (data = {}) => {
      const status = String(data.status || 'Pending').trim();
      if (['Cancelled', 'Completed', 'Absent'].includes(status)) {
        const err = new Error('This slot booking is no longer open.');
        err.statusCode = 409;
        throw err;
      }
      const existingAssignee = sanitizeString(data.assignedTo || data.assignedAgentName, 120);
      if (existingAssignee && existingAssignee.toLowerCase() !== agentName.toLowerCase()) {
        const err = new Error(`Already accepted by ${existingAssignee}.`);
        err.statusCode = 409;
        throw err;
      }
      const tokenNumber = data.tokenNumber || `EDU-${Math.floor(100000 + Math.random() * 900000)}`;
      const nextStatus = status === 'Arrived' ? 'Arrived' : 'Confirmed';
      const acceptedAtIso = new Date().toISOString();
      const patch = {
        assignedTo: agentName,
        assignedAgentId: agentEmployeeId,
        assignedAgentName: agentName,
        tokenNumber,
        status: nextStatus,
        acceptedAt: admin.firestore?.FieldValue?.serverTimestamp ? admin.firestore.FieldValue.serverTimestamp() : acceptedAtIso,
        updatedAt: admin.firestore?.FieldValue?.serverTimestamp ? admin.firestore.FieldValue.serverTimestamp() : acceptedAtIso,
      };
      return {
        patch,
        response: {
          ...data,
          id: slotId,
          docId: slotId,
          collectionName: 'Slot_Bookings',
          fullName: data.fullName || data.name || 'Student',
          mobile: data.mobile || data.phone || '',
          phone: data.phone || data.mobile || '',
          exam: data.exam || data.formType || 'Slot Booking',
          slotDate: data.slotDate || data.selectedDate || '',
          slotTime: data.slotTime || data.selectedSlot || '',
          assignedTo: agentName,
          assignedAgentId: agentEmployeeId,
          assignedAgentName: agentName,
          tokenNumber,
          status: nextStatus,
          acceptedAt: acceptedAtIso,
        },
      };
    };

    let acceptedBooking;
    if (typeof db.runTransaction === 'function') {
      acceptedBooking = await db.runTransaction(async (tx) => {
        const snap = await tx.get(slotRef);
        if (!snap.exists) {
          const err = new Error('Slot booking not found.');
          err.statusCode = 404;
          throw err;
        }
        const { patch, response } = applyClaim(snap.data() || {});
        tx.set(slotRef, patch, { merge: true });
        return response;
      });
    } else {
      const snap = await slotRef.get();
      if (!snap.exists) return fail(res, 404, 'Slot booking not found.');
      const { patch, response } = applyClaim(snap.data() || {});
      await slotRef.set(patch, { merge: true });
      acceptedBooking = response;
    }

    return ok(res, { booking: acceptedBooking });
  } catch (error) {
    const code = Number(error?.statusCode) || 500;
    return fail(res, code, error?.message || 'Unable to accept slot booking.', error);
  }
});

router.post('/agent/:agentKey/request/:requestId/accept', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const result = await acceptRequest({
      requestId: isObjectId(req.params.requestId) ? req.params.requestId : null,
      firebaseRequestId: isObjectId(req.params.requestId) ? null : req.params.requestId,
      agentId: req.liveAgent._id,
    });

    return ok(res, { request: result });
  } catch (error) {
    return fail(res, 409, error.message || 'Accept failed.', error);
  }
});

router.post('/agent/:agentKey/request/:requestId/skip', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const result = await skipRequest({
      requestId: isObjectId(req.params.requestId) ? req.params.requestId : null,
      firebaseRequestId: isObjectId(req.params.requestId) ? null : req.params.requestId,
      agentId: req.liveAgent._id,
      reason: req.body.reason || 'manual_skip',
    });

    return ok(res, { request: result });
  } catch (error) {
    return fail(res, 409, error.message || 'Skip failed.', error);
  }
});

router.post('/agent/:agentKey/request/:requestId/complete', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const result = await completeRequest({
      requestId: isObjectId(req.params.requestId) ? req.params.requestId : null,
      firebaseRequestId: isObjectId(req.params.requestId) ? null : req.params.requestId,
      agentId: req.liveAgent._id,
      applicationNumber: req.body.applicationNumber,
      legacySafe: req.body?.legacySafe === true,
    });

    return ok(res, { request: result });
  } catch (error) {
    return fail(res, 409, error.message || 'Complete failed.', error);
  }
});


router.post('/agent/:agentKey/unblock', firebaseAuth, requireAgent, requireAgentOwnership, async (req, res) => {
  try {
    const result = await unblockAgent({
      agentId: req.liveAgent._id,
      requestId: req.body?.requestId && isObjectId(req.body.requestId) ? req.body.requestId : null,
      firebaseRequestId:
        req.body?.firebaseRequestId ||
        (req.body?.requestId && !isObjectId(req.body.requestId) ? req.body.requestId : null),
      applicationNumber: req.body?.applicationNumber || 'N/A',
      keepOnline: req.body?.keepOnline !== false,
    });

    return ok(res, result);
  } catch (error) {
    return fail(res, 500, 'Agent unblock failed.', error);
  }
});

// ===========================
// ADMIN / DEBUG API
// ===========================

router.get('/admin/requests', verifyAdminAccess, async (req, res) => {
  try {
    const requests = await LiveRequest.find().sort({ createdAt: -1 }).limit(200).populate('offerAgentId acceptedAgentId');
    return ok(res, { requests });
  } catch (error) {
    return fail(res, 500, 'Unable to load admin requests.', error);
  }
});

router.post('/admin/request/:id/dispatch', verifyAdminAccess, async (req, res) => {
  try {
    const result = await routeRequestToNextAgent(req.params.id, { reason: 'admin_force_dispatch', force: true });
    return ok(res, { request: result });
  } catch (error) {
    return fail(res, 500, 'Dispatch failed.', error);
  }
});

router.patch('/admin/request/:id', verifyAdminAccess, async (req, res) => {
  try {
    const id = sanitizeString(req.params.id, 160);
    if (!id) return fail(res, 400, 'Request ID is required.');

    const query = isObjectId(id)
      ? { $or: [{ _id: id }, { firebaseRequestId: id }] }
      : { firebaseRequestId: id };

    const existing = await LiveRequest.findOne(query);
    if (!existing) return fail(res, 404, 'Live request not found.');

    const allowedStatuses = new Set(Object.values(STATUS));
    const updates = {};

    if (req.body.status !== undefined) {
      const nextStatus = sanitizeString(req.body.status, 40);
      if (!allowedStatuses.has(nextStatus)) {
        return fail(res, 400, 'Invalid form status.');
      }
      updates.status = nextStatus;
      if (nextStatus === STATUS.COMPLETED && !existing.completedAt) {
        updates.completedAt = new Date();
      }
    }

    if (req.body.applicationNumber !== undefined) {
      updates.applicationNumber = sanitizeString(req.body.applicationNumber, 120) || null;
    }
    if (req.body.officialRemarks !== undefined) {
      updates.officialRemarks = sanitizeString(req.body.officialRemarks, 1000);
    }
    if (req.body.acknowledgementUrl !== undefined) {
      const rawAck = sanitizeString(req.body.acknowledgementUrl, 1200);
      if (rawAck && !/^https:\/\//i.test(rawAck)) {
        return fail(res, 400, 'Acknowledgement URL must start with https://');
      }
      updates.acknowledgementUrl = rawAck;
    }
    if (req.body.paymentStatus !== undefined) {
      updates.paymentStatus = sanitizeString(req.body.paymentStatus, 40);
    }
    if (req.body.paymentAmount !== undefined) {
      updates.paymentAmount = sanitizeString(req.body.paymentAmount, 40);
    }

    const updated = await LiveRequest.findByIdAndUpdate(
      existing._id,
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    );

    return ok(res, { request: updated });
  } catch (error) {
    return fail(res, 500, 'Unable to update live request.', error);
  }
});

// Firestore bridge endpoint: use if frontend still creates Live_Form_Requests directly.
router.post('/bridge/firestore-request/:firebaseRequestId', requireInternalKey, async (req, res) => {
  try {
    const request = await mirrorFirestoreRequest(req.params.firebaseRequestId, req.body || {});
    return ok(res, { request });
  } catch (error) {
    return fail(res, 500, 'Firestore bridge failed.', error);
  }
});

// Admin diagnostics: check/test Telegram Bot alert configuration cleanly
router.get('/admin/telegram/status', verifyAdminAccess, (_req, res) => {
  const cfg = getTelegramConfig();
  return ok(res, {
    configured: cfg.configured,
    reason: cfg.reason,
    chatCount: cfg.chatIds.length,
  });
});

router.post('/admin/telegram/test', verifyAdminAccess, async (_req, res) => {
  const cfg = getTelegramConfig();
  if (!cfg.configured) {
    return fail(
      res,
      400,
      `Telegram alerts are not configured (${cfg.reason}). Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Render.`
    );
  }
  const outcome = await sendTelegramMessage(
    '✅ <b>Edufills Telegram Alert Connected!</b>\n\nJab bhi koi student <b>Slot Book</b> ya <b>Live Expert Search</b> karega, aapko turant yahin update milega.'
  );
  if (!outcome.ok) {
    return fail(res, 502, outcome.results?.[0]?.description || 'Telegram sendMessage failed.');
  }
  return ok(res, { sent: true, results: outcome.results });
});

module.exports = router;
