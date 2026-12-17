const express = require('express');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');
const Exam = require('../models/Exam');
const LiveAgent = require('../models/LiveAgent');
const LiveRequest = require('../models/LiveRequest');
const LiveOffer = require('../models/LiveOffer');
const PaymentConfig = require('../models/PaymentConfig');
const firebaseStudentAuth = require('../middleware/firebaseStudentAuth');
const {
  resolveServerAmountPaise,
  normalizeCategoryLabel,
} = require('../services/paymentPriceConfig');
const {
  firebaseAuth,
  requireAdmin,
  requireAgent,
  requireInternalKey,
  isAdmin,
} = require('../middleware/firebaseAuth');
const { verifyAdminAccess } = require('../middleware/adminAuth');
const {
  routeRequestToNextAgent,
  acceptRequest,
  skipRequest,
  completeRequest,
  unblockAgent,
  mirrorFirestoreRequest,
  STATUS,
} = require('../services/liveDispatcher');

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
  return Object.values(docs || {}).some(Boolean);
}

router.get('/health', (req, res) => ok(res, { message: 'Edufills Live API is working', time: new Date().toISOString() }));

const agentLoginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.AGENT_LOGIN_RATE_LIMIT || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many agent login attempts. Please wait a few minutes.' },
});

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

// ===========================
// STUDENT API
// ===========================

router.post(['/student/request', '/student/live-requests'], firebaseStudentAuth, async (req, res) => {
  try {
    const {
      name,
      mobile,
      exam,
      examId = '',
      category = 'General',
      documents = {},
      vaultDocuments = {},
    } = req.body;
    if (!name || !mobile || !exam) return fail(res, 400, 'name, mobile and exam are required.');

    const active = await LiveRequest.findOne({
      $or: [{ firebaseUserId: req.student.uid }, { userId: req.student.uid }],
      status: { $in: [STATUS.SEARCHING, STATUS.OFFERED, STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
    }).sort({ createdAt: -1 });

    if (active) return ok(res, { request: active, message: 'Existing active request returned.' });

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

    const mergedDocs = { ...vaultDocuments, ...documents };

    const request = await LiveRequest.create({
      firebaseUserId: req.student.uid,
      userId: req.student.uid,
      userEmail: req.student.email || req.body.userEmail || '',
      userPhone: req.body.userPhone || mobile,
      name,
      mobile,
      exam,
      examId: resolvedExamId || cleanExamId,
      category: cleanCategory,
      paymentStatus: 'Due',
      paymentAmount: String(Math.round(amountPaise / 100)),
      formFeePaise,
      fillupChargePaise,
      documents: mergedDocs,
      vaultDocuments: mergedDocs,
      hasUploadedDocuments: hasDocs(mergedDocs),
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

    return res.status(201).json({ success: true, request: routed || request });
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
    const requests = await LiveRequest.find({
      $or: [{ firebaseUserId: req.student.uid }, { userId: req.student.uid }],
    })
      .sort({ createdAt: -1 })
      .limit(100);
    return ok(res, {
      requests,
      waitTimeoutMs: WAIT_TIMEOUT_MS || 120000,
    });
  } catch (error) {
    return fail(res, 500, 'Unable to load requests.', error);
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

router.post('/slots/book', firebaseStudentAuth, async (req, res) => {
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

    if (!formType || !fullName || !/^[6-9]\d{9}$/.test(phone) || !selectedDate || !selectedSlot) {
      return fail(res, 400, 'Please fill all required slot booking fields cleanly.');
    }
    if (!admin.apps?.length) {
      return fail(res, 503, 'Booking service unavailable.');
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

    const docPayload = {
      bookingId,
      userId: String(req.student.uid),
      uid: String(req.student.uid),
      formType,
      exam: formType,
      examId: resolvedExamId || examId,
      category,
      fullName,
      phone,
      email: email || null,
      selectedDate,
      selectedSlot,
      message: message || null,
      status: 'Pending',
      source: 'Book Slot Page',
      paymentStatus: 'Pending',
      paymentAmount: String(Math.round(amountPaise / 100)),
      formFeePaise,
      fillupChargePaise,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const ref = await db.collection('Slot_Bookings').add(docPayload);
    return res.status(201).json({
      success: true,
      booking: {
        docId: ref.id,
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
          examName: data.formType || data.exam || 'Slot Booking',
          examId: data.examId || '',
          category: data.category || 'General',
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
    const request = await LiveRequest.findOneAndUpdate(
      {
        _id: req.params.id,
        firebaseUserId: req.student.uid,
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

// Server-side Agent authentication: verifies Name/Email + PIN against Firestore Employees
// and mints a Firebase Custom Token with { agent: true, staff: true, employeeId }.
router.post('/agent/login', agentLoginLimiter, async (req, res) => {
  try {
    const cleanName = sanitizeString(req.body?.name || req.body?.agentName, 120);
    const cleanPin = sanitizeString(req.body?.pin, 30);

    if (!cleanName || !cleanPin) {
      return fail(res, 400, 'Agent Name and Access PIN are required.');
    }
    if (!admin.apps?.length) {
      return fail(res, 503, 'Authentication service is unavailable.');
    }

    const db = admin.firestore();
    const candidates = [cleanPin];
    if (/^\d+$/.test(cleanPin)) candidates.push(Number(cleanPin));

    let matchedDoc = null;
    for (const pinVal of candidates) {
      const snap = await db.collection('Employees').where('pin', '==', pinVal).get();
      for (const docSnap of snap.docs) {
        const data = docSnap.data() || {};
        const docName = String(data.name || '').trim().toLowerCase();
        const docEmail = String(data.email || '').trim().toLowerCase();
        if (docName === cleanName.toLowerCase() || (docEmail && docEmail === cleanName.toLowerCase())) {
          matchedDoc = docSnap;
          break;
        }
      }
      if (matchedDoc) break;
    }

    if (!matchedDoc) {
      return fail(res, 401, 'Invalid Agent Name or Access PIN.');
    }

    const empData = matchedDoc.data() || {};
    if (empData.active === false) {
      return fail(res, 403, 'This agent account has been deactivated.');
    }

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
          name: sanitizeString(empData.name || cleanName, 120),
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
      await db.collection('Employees').doc(matchedDoc.id).set(
        { busy: false, isBusy: false, currentLiveRequestId: null, currentStudentId: null },
        { merge: true }
      ).catch(() => {});
    }

    const customToken = await admin.auth().createCustomToken(firebaseUid, {
      agent: true,
      staff: true,
      role: 'agent',
      employeeId: matchedDoc.id,
      ...(empEmail ? { email: empEmail } : {}),
    });

    const { pin: _hiddenPin, ...safeEmpData } = empData;

    return ok(res, {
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
    });
  } catch (error) {
    console.error('Agent login error:', error.message);
    return fail(res, 500, 'Unable to sign in agent right now.', error);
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

router.post('/admin/request/:id/dispatch', firebaseAuth, requireAdmin, async (req, res) => {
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

module.exports = router;
