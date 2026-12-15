'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const AppNotification = require('../models/AppNotification');
const NotificationEventLog = require('../models/NotificationEventLog');
const SavedExam = require('../models/SavedExam');
const SavedResult = require('../models/SavedResult');
const {
  NOTIFICATION_CHANNEL_ID,
  fetchActivePushTokens,
  dispatchExpoMessages,
} = require('./expoPushService');

const getDateString = (d) => {
  if (!d) return '';
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? String(d) : dt.toISOString().slice(0, 10);
};

const shortHash = (input = '') =>
  crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 10);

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

async function claimEventKey(eventKey, category, targetId, metadata = {}) {
  try {
    await NotificationEventLog.create({
      eventKey,
      category,
      targetId: String(targetId || ''),
      metadata,
    });
    return true;
  } catch (err) {
    if (err?.code === 11000) {
      return false; // Already processed / deduplicated
    }
    throw err;
  }
}

async function persistAndDispatch({
  eventKey,
  category,
  targetScreen,
  targetId,
  broadcastTitle,
  broadcastBody,
  savedTitle,
  savedBody,
  savedUserIds = [],
  firestore = null,
}) {
  const claimed = await claimEventKey(eventKey, category, targetId, {
    targetScreen,
    savedUserCount: savedUserIds.length,
  });

  if (!claimed) {
    return { skipped: true, reason: 'duplicate_event' };
  }

  const cleanTargetId = String(targetId || '');
  const uniqueSavedUids = Array.from(
    new Set(savedUserIds.map((u) => String(u || '').trim()).filter(Boolean))
  );
  const savedUidSet = new Set(uniqueSavedUids);

  // 1. Persist broadcast notification for all users
  const broadcastDoc = await AppNotification.create({
    title: broadcastTitle.slice(0, 220),
    body: broadcastBody.slice(0, 1000),
    category,
    targetScreen,
    targetId: cleanTargetId,
    actionType: 'screen',
    actionTarget: targetScreen,
    eventKey,
    audienceType: 'ALL',
    targetUserId: null,
  });

  // 2. Persist personalized notifications for users who saved this Exam / Result
  const personalizedIdByUid = new Map();
  if (uniqueSavedUids.length > 0 && savedTitle && savedBody) {
    const personalPayloads = uniqueSavedUids.map((uid) => ({
      title: savedTitle.slice(0, 220),
      body: savedBody.slice(0, 1000),
      category,
      targetScreen,
      targetId: cleanTargetId,
      actionType: 'screen',
      actionTarget: targetScreen,
      eventKey,
      audienceType: 'USER',
      targetUserId: uid,
    }));

    const insertedPersonal = await AppNotification.insertMany(personalPayloads, { ordered: false });
    insertedPersonal.forEach((doc) => {
      if (doc.targetUserId) {
        personalizedIdByUid.set(String(doc.targetUserId), String(doc._id));
      }
    });
  }

  // 3. Dispatch Expo Push asynchronously to all registered tokens (with zero duplicate per UID)
  const db = getFirestoreSafe(firestore);
  if (!db) {
    return {
      skipped: false,
      broadcastId: String(broadcastDoc._id),
      personalizedCount: personalizedIdByUid.size,
      pushSkipped: 'firestore_unavailable',
    };
  }

  const allTargets = await fetchActivePushTokens(db, 'all');
  if (allTargets.length === 0) {
    return {
      skipped: false,
      broadcastId: String(broadcastDoc._id),
      personalizedCount: personalizedIdByUid.size,
      totalDevices: 0,
    };
  }

  const savedTargets = [];
  const broadcastTargets = [];

  allTargets.forEach((t) => {
    if (savedUidSet.has(String(t.uid)) && personalizedIdByUid.has(String(t.uid))) {
      savedTargets.push(t);
    } else {
      broadcastTargets.push(t);
    }
  });

  const deepLinkRoute =
    targetScreen === 'ResultDetail'
      ? `/results/${cleanTargetId}`
      : targetScreen === 'ExamDetail'
        ? `/exam/${cleanTargetId}`
        : '/notifications';

  let sentCount = 0;
  let failedCount = 0;

  if (savedTargets.length > 0) {
    const personalMessages = savedTargets.map((target) => {
      const notifId = personalizedIdByUid.get(String(target.uid)) || String(broadcastDoc._id);
      return {
        to: target.token,
        sound: 'default',
        title: savedTitle.slice(0, 220),
        body: savedBody.slice(0, 1000),
        priority: 'high',
        channelId: NOTIFICATION_CHANNEL_ID,
        data: {
          targetScreen,
          targetId: cleanTargetId,
          notificationId: notifId,
          category,
          route: deepLinkRoute,
        },
      };
    });
    const resSaved = await dispatchExpoMessages(db, savedTargets, personalMessages);
    sentCount += resSaved.sentCount;
    failedCount += resSaved.failedCount;
  }

  if (broadcastTargets.length > 0) {
    const broadcastId = String(broadcastDoc._id);
    const broadcastMessages = broadcastTargets.map((target) => ({
      to: target.token,
      sound: 'default',
      title: broadcastTitle.slice(0, 220),
      body: broadcastBody.slice(0, 1000),
      priority: 'high',
      channelId: NOTIFICATION_CHANNEL_ID,
      data: {
        targetScreen,
        targetId: cleanTargetId,
        notificationId: broadcastId,
        category,
        route: deepLinkRoute,
      },
    }));
    const resBroadcast = await dispatchExpoMessages(db, broadcastTargets, broadcastMessages);
    sentCount += resBroadcast.sentCount;
    failedCount += resBroadcast.failedCount;
  }

  return {
    skipped: false,
    broadcastId: String(broadcastDoc._id),
    personalizedCount: personalizedIdByUid.size,
    sentCount,
    failedCount,
  };
}

/**
 * Automated notification hook for Exam create / update / publish.
 */
async function handleExamNotification({
  action = 'updated',
  prevExam = null,
  nextExam = null,
  sendAutoNotification,
  firestore = null,
}) {
  if (!nextExam || !nextExam._id) return { skipped: true, reason: 'missing_exam' };
  if (sendAutoNotification === false) return { skipped: true, reason: 'opted_out' };
  if (nextExam.isPublished === false || nextExam.status === 'Expired') {
    return { skipped: true, reason: 'not_live' };
  }

  const examId = String(nextExam._id);
  const title = String(nextExam.title || '').trim();
  const authority = String(
    nextExam.conductingBody || nextExam.board || nextExam.department || 'Official Board'
  ).trim();

  const wasPublished = prevExam ? prevExam.isPublished !== false : false;
  const isFirstPublish =
    (action === 'created' && nextExam.isPublished !== false) ||
    (action === 'updated' && prevExam && !wasPublished && nextExam.isPublished !== false);

  let category = null;
  let eventKey = '';
  let changeSummary = '';

  if (isFirstPublish) {
    category = 'NEW_EXAM';
    eventKey = `new_exam_${examId}`;
  } else if (action === 'updated' && prevExam) {
    const changes = [];
    if ((prevExam.status || '') !== (nextExam.status || '') || (prevExam.stageStatus || '') !== (nextExam.stageStatus || '')) {
      changes.push(`Status updated to ${nextExam.stageStatus || nextExam.status}`);
    }
    if (getDateString(prevExam.lastDate) !== getDateString(nextExam.lastDate)) {
      changes.push('Last date updated');
    }
    if (String(prevExam.examDate || '') !== String(nextExam.examDate || '')) {
      changes.push('Exam date updated');
    }
    if (String(prevExam.admitCardDate || '') !== String(nextExam.admitCardDate || '')) {
      changes.push('Admit card update');
    }

    if (changes.length > 0 || sendAutoNotification === true) {
      category = 'EXAM_UPDATE';
      changeSummary = changes.length > 0 ? changes.join(' / ') : 'Important exam details updated';
      const sig = shortHash(
        `${nextExam.status}|${nextExam.stageStatus}|${getDateString(nextExam.lastDate)}|${nextExam.examDate}|${nextExam.admitCardDate}|${
          sendAutoNotification === true ? Math.floor(Date.now() / 60000) : ''
        }`
      );
      eventKey = `exam_update_${examId}_${sig}`;
    }
  }

  if (!category) return { skipped: true, reason: 'minor_edit' };

  const savedDocs = await SavedExam.find({ examId: nextExam._id }).select('userId').lean();
  const savedUserIds = savedDocs.map((s) => s.userId);

  const broadcastTitle =
    category === 'NEW_EXAM' ? `New Exam Alert: ${title}` : `Exam Update: ${title}`;
  const broadcastBody =
    category === 'NEW_EXAM'
      ? `Applications open for ${authority} ${title}. Check eligibility & last date on Edufills.`
      : `${changeSummary} — View details on Edufills.`;

  const savedTitle =
    category === 'NEW_EXAM'
      ? `New Exam Alert: ${title}`
      : `Update on Your Saved Exam: ${title}`;
  const savedBody =
    category === 'NEW_EXAM'
      ? broadcastBody
      : `${changeSummary}. Tap to review your saved exam on Edufills.`;

  return persistAndDispatch({
    eventKey,
    category,
    targetScreen: 'ExamDetail',
    targetId: examId,
    broadcastTitle,
    broadcastBody,
    savedTitle,
    savedBody,
    savedUserIds,
    firestore,
  });
}

/**
 * Automated notification hook for ExamResult publish / Out Now / Link Updated.
 */
async function handleResultNotification({
  action = 'updated',
  prevResult = null,
  nextResult = null,
  sendAutoNotification,
  firestore = null,
}) {
  if (!nextResult || !nextResult._id) return { skipped: true, reason: 'missing_result' };
  if (sendAutoNotification === false) return { skipped: true, reason: 'opted_out' };
  if (!nextResult.isPublished || nextResult.isArchived) {
    return { skipped: true, reason: 'not_published' };
  }

  const resultId = String(nextResult._id);
  const title = String(nextResult.title || '').trim();
  const board = String(nextResult.board || 'Official Board').trim();

  const wasPublished = Boolean(prevResult && prevResult.isPublished && !prevResult.isArchived);
  const becameOutNow =
    nextResult.status === 'Out Now' &&
    (!wasPublished || !prevResult || prevResult.status !== 'Out Now');
  const becameLinkUpdated =
    nextResult.status === 'Link Updated' &&
    (!wasPublished || !prevResult || prevResult.status !== 'Link Updated' || sendAutoNotification === true);

  let category = null;
  let eventKey = '';

  if (becameOutNow) {
    category = 'RESULT_OUT';
    eventKey = `result_out_${resultId}`;
  } else if (becameLinkUpdated || (sendAutoNotification === true && action !== 'created')) {
    category = 'RESULT_UPDATE';
    const bucket5Min = Math.floor(Date.now() / (5 * 60 * 1000));
    eventKey = `result_link_updated_${resultId}_${bucket5Min}`;
  }

  if (!category) return { skipped: true, reason: 'no_result_trigger' };

  const savedDocs = await SavedResult.find({ resultId: nextResult._id }).select('userId').lean();
  const savedUserIds = savedDocs.map((s) => s.userId);

  const broadcastTitle =
    category === 'RESULT_OUT' ? `Result Out Now: ${title}` : `Result Link Updated: ${title}`;
  const broadcastBody =
    category === 'RESULT_OUT'
      ? `${board} result link is now live. Check official result link on Edufills.`
      : `Updated official server link available for ${title} on Edufills.`;

  const savedTitle =
    category === 'RESULT_OUT'
      ? `Your Saved Result is Out: ${title}`
      : `Saved Result Link Updated: ${title}`;
  const savedBody =
    category === 'RESULT_OUT'
      ? `${board} result you bookmarked is now Out Now! Tap to check official links on Edufills.`
      : `Updated official server link is live for your saved result ${title} on Edufills.`;

  return persistAndDispatch({
    eventKey,
    category,
    targetScreen: 'ResultDetail',
    targetId: resultId,
    broadcastTitle,
    broadcastBody,
    savedTitle,
    savedBody,
    savedUserIds,
    firestore,
  });
}

module.exports = {
  handleExamNotification,
  handleResultNotification,
  persistAndDispatch,
};
