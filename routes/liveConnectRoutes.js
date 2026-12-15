const express = require('express');
const admin = require('firebase-admin');
const LiveAgent = require('../models/LiveAgent');
const LiveRequest = require('../models/LiveRequest');
const LiveOffer = require('../models/LiveOffer');
const LiveChat = require('../models/LiveChat');
const firebaseStudentAuth = require('../middleware/firebaseStudentAuth');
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

router.get('/health', (req, res) => ok(res, { message: 'EduFill Live API is working', time: new Date().toISOString() }));

const MAX_CHAT_MESSAGE_LENGTH = Number(process.env.MAX_CHAT_MESSAGE_LENGTH || 2000);
const MAX_CHAT_HISTORY_MESSAGES = Number(process.env.MAX_CHAT_HISTORY_MESSAGES || 200);

function sanitizeString(value, maxLength = 500) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeSenderType(value) {
  const type = sanitizeString(value, 30).toLowerCase();

  if (['agent', 'expert', 'employee', 'staff'].includes(type)) return 'agent';
  if (['admin', 'administrator'].includes(type)) return 'admin';
  if (['system', 'bot'].includes(type)) return 'system';
  return 'student';
}

function makeRoomCandidates(roomId) {
  const clean = sanitizeString(roomId, 160);
  return Array.from(new Set([
    clean,
    `live:${clean}`,
    `request:${clean}`,
    `room:${clean}`,
    `room_${clean}`,
  ].filter(Boolean)));
}

function getRoomIdFromRequest(req) {
  return sanitizeString(
    req.params.roomId ||
    req.params.requestId ||
    req.body.roomId ||
    req.body.requestId ||
    req.body.firebaseRequestId,
    160
  );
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

async function findRequestForRoom(roomId) {
  const candidates = makeRoomCandidates(roomId);
  const mongoId = candidates.find(isObjectId);
  return LiveRequest.findOne({
    $or: [
      ...(mongoId ? [{ _id: mongoId }] : []),
      { firebaseRequestId: { $in: candidates } },
    ],
  });
}

async function authorizeChatAccess(req, res, next) {
  try {
    const roomId = getRoomIdFromRequest(req);
    if (!roomId) return fail(res, 400, 'roomId/requestId is required.');

    const request = await findRequestForRoom(roomId);
    if (!request) return fail(res, 404, 'Live request not found.');

    const userId = String(req.auth.uid || '');
    if (isAdmin(req.auth)) {
      req.liveChat = { roomId, request, role: 'admin', senderId: userId, senderName: sanitizeString(req.auth.name || req.auth.email || 'Administrator', 80) };
      return next();
    }
    if (userId && [request.firebaseUserId, request.userId].map(String).includes(userId)) {
      req.liveChat = { roomId, request, role: 'student', senderId: userId, senderName: sanitizeString(request.name || 'Student', 80) };
      return next();
    }

    const agent = await LiveAgent.findOne({
      $or: [{ firebaseUid: userId }, { email: String(req.auth.email || '').toLowerCase() }],
    });
    const assignedAgentIds = [request.acceptedAgentId, request.offerAgentId].filter(Boolean).map(String);
    if (agent && agentMatchesIdentity(agent, req.auth) && assignedAgentIds.includes(String(agent._id))) {
      req.liveChat = { roomId, request, agent, role: 'agent', senderId: String(agent._id), senderName: sanitizeString(agent.name || 'EduFill Agent', 80) };
      return next();
    }

    return fail(res, 403, 'You do not have access to this chat.');
  } catch (error) {
    return fail(res, 500, 'Unable to verify chat access.', error);
  }
}

function buildRestMessage(req) {
  const body = req.body || {};
  const identity = req.liveChat;
  return {
    senderId: sanitizeString(identity?.senderId || '', 120),
    senderName: sanitizeString(identity?.senderName || '', 80),
    senderType: normalizeSenderType(identity?.role || 'student'),
    text: sanitizeString(body.text || body.message || body.content || '', MAX_CHAT_MESSAGE_LENGTH),
    timestamp: new Date(),
  };
}

async function getRequestMeta(roomId) {
  try {
    const candidates = makeRoomCandidates(roomId);
    const mongoId = candidates.find((id) => /^[0-9a-fA-F]{24}$/.test(id));

    const request = await LiveRequest.findOne({
      $or: [
        ...(mongoId ? [{ _id: mongoId }] : []),
        { firebaseRequestId: { $in: candidates } },
      ],
    }).lean();

    if (!request) return {};

    return {
      requestId: String(request._id || ''),
      firebaseRequestId: request.firebaseRequestId || '',
      studentId: request.firebaseUserId || request.userId || '',
      agentId: String(request.acceptedAgentId || request.offerAgentId || ''),
      studentName: request.name || request.studentName || 'Student',
      agentName: request.acceptedAgentName || request.offerAgentName || 'Expert Agent',
    };
  } catch (error) {
    console.warn('Unable to read request meta for chat:', error.message);
    return {};
  }
}

function emitChatMessage(req, roomId, message) {
  const io = req.app.get('io') || req.app.locals.io;
  if (!io) return;

  const payload = { ...message, roomId };
  io.to(roomId).emit('receive_message', payload);
  io.to(roomId).emit('receiveMessage', payload);
  io.to(roomId).emit('chat:new_message', payload);
  io.to(roomId).emit('live:message', payload);
}

// ===========================
// LIVE CHAT REST API
// Works with both roomId and requestId so frontend can call any one of these:
// GET  /api/live/chat/:roomId/messages
// POST /api/live/chat/:roomId/message
// GET  /api/live/request/:requestId/chat
// POST /api/live/request/:requestId/chat/message
// ===========================

router.get(['/chat/:roomId', '/chat/:roomId/messages', '/request/:requestId/chat', '/request/:requestId/messages'], firebaseAuth, authorizeChatAccess, async (req, res) => {
  try {
    const roomId = getRoomIdFromRequest(req);
    if (!roomId) return fail(res, 400, 'roomId/requestId is required.');

    const candidates = makeRoomCandidates(roomId);
    const chat = await LiveChat.findOne({ roomId: { $in: candidates } }).lean();

    return ok(res, {
      roomId: chat?.roomId || roomId,
      chat: chat || null,
      messages: (chat?.messages || []).slice(-MAX_CHAT_HISTORY_MESSAGES),
    });
  } catch (error) {
    return fail(res, 500, 'Unable to load chat messages.', error);
  }
});

router.post(['/chat/:roomId/message', '/chat/:roomId/messages', '/request/:requestId/chat/message', '/request/:requestId/messages'], firebaseAuth, authorizeChatAccess, async (req, res) => {
  try {
    const roomId = getRoomIdFromRequest(req);
    const message = buildRestMessage(req);

    if (!roomId) return fail(res, 400, 'roomId/requestId is required.');
    if (!message.text) return fail(res, 400, 'Message text is required.');

    const meta = await getRequestMeta(roomId);

    await LiveChat.findOneAndUpdate(
      { roomId },
      {
        $set: {
          updatedAt: new Date(),
          isClosed: false,
        },
        $setOnInsert: {
          roomId,
          requestId: meta.requestId || String(req.liveChat.request._id),
          firebaseRequestId: meta.firebaseRequestId || req.liveChat.request.firebaseRequestId || '',
          studentId: meta.studentId || req.liveChat.request.firebaseUserId || req.liveChat.request.userId || '',
          agentId: meta.agentId || String(req.liveChat.request.acceptedAgentId || req.liveChat.request.offerAgentId || ''),
          studentName: sanitizeString(meta.studentName || req.liveChat.request.name || 'Student', 80),
          agentName: sanitizeString(meta.agentName || req.liveChat.request.acceptedAgentName || req.liveChat.request.offerAgentName || 'Expert Agent', 80),
          messages: [],
        },
        $push: {
          messages: {
            $each: [message],
            $slice: -MAX_CHAT_HISTORY_MESSAGES,
          },
        },
      },
      {
        upsert: true,
        new: true,
        runValidators: true,
        returnDocument: 'after',
      }
    );

    emitChatMessage(req, roomId, message);

    return res.status(201).json({ success: true, roomId, message });
  } catch (error) {
    return fail(res, 500, 'Message could not be sent.', error);
  }
});


// ===========================
// STUDENT API
// ===========================

router.post(['/student/request', '/student/live-requests'], firebaseStudentAuth, async (req, res) => {
  try {
    const { name, mobile, exam, documents = {}, vaultDocuments = {} } = req.body;
    if (!name || !mobile || !exam) return fail(res, 400, 'name, mobile and exam are required.');

    const active = await LiveRequest.findOne({
      firebaseUserId: req.student.uid,
      status: { $in: [STATUS.SEARCHING, STATUS.OFFERED, STATUS.ACCEPTED, STATUS.IN_PROGRESS] },
    }).sort({ createdAt: -1 });

    if (active) return ok(res, { request: active, message: 'Existing active request returned.' });

    const mergedDocs = { ...vaultDocuments, ...documents };

    const request = await LiveRequest.create({
      firebaseUserId: req.student.uid,
      userId: req.student.uid,
      userEmail: req.student.email || req.body.userEmail || '',
      userPhone: req.body.userPhone || mobile,
      name,
      mobile,
      exam,
      documents: mergedDocs,
      vaultDocuments: mergedDocs,
      hasUploadedDocuments: hasDocs(mergedDocs),
      status: STATUS.SEARCHING,
      routingStatus: 'created',
    });

    routeRequestToNextAgent(request._id, { reason: 'student_api_new_request' }).catch(console.error);

    return res.status(201).json({ success: true, request });
  } catch (error) {
    console.error(error);
    return fail(res, 500, 'Request create failed.', error);
  }
});

router.get(['/student/requests', '/student/live-requests'], firebaseStudentAuth, async (req, res) => {
  try {
    const requests = await LiveRequest.find({ firebaseUserId: req.student.uid }).sort({ createdAt: -1 }).limit(50);
    return ok(res, { requests });
  } catch (error) {
    return fail(res, 500, 'Unable to load requests.', error);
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

    try {
      const { emitToLiveStudent, emitToLiveAdmin } = require('../services/liveSocketHub');
      emitToLiveStudent(request.firebaseUserId || request.userId, 'live:request_cancelled', {
        requestId: String(request._id),
        firebaseRequestId: request.firebaseRequestId,
        status: 'Cancelled',
      });
      emitToLiveAdmin('live:request_cancelled', { requestId: String(request._id) });
    } catch (_) {}

    return ok(res, { request });
  } catch (error) {
    return fail(res, 500, 'Cancel failed.', error);
  }
});

// ===========================
// AGENT API
// ===========================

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

    const agent = await LiveAgent.findOneAndUpdate(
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
      const waiting = await LiveRequest.findOne({ status: STATUS.SEARCHING, offerAgentId: null }).sort({ createdAt: 1 });
      if (waiting) routeRequestToNextAgent(waiting._id, { reason: 'agent_came_live' }).catch(console.error);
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
    const offers = await LiveRequest.find({
      offerAgentId: req.liveAgent._id,
      status: STATUS.OFFERED,
      offerExpiresAt: { $gt: new Date() },
    }).sort({ offerExpiresAt: 1 });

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
      { new: true, runValidators: true }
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
