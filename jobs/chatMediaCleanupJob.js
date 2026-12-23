'use strict';

const mongoose = require('mongoose');
const FormChatSession = require('../models/FormChatSession');

let cleanupTimer = null;
let initialTimer = null;
let running = false;

/**
 * Prunes inline base64 screenshots from completed (`submitted`) form chat sessions
 * older than the configured retention window (default: 30 days) so MongoDB Atlas
 * free-tier storage (512 MB) does not fill up with historical media blobs.
 */
async function runChatMediaCleanupSweep({
  retentionDays = Number(process.env.CHAT_MEDIA_RETENTION_DAYS || 30),
  batchLimit = 25,
} = {}) {
  if (running) return { prunedSessions: 0, prunedImages: 0, skipped: true };
  if (mongoose.connection.readyState !== 1) {
    return { prunedSessions: 0, prunedImages: 0, skipped: true };
  }

  running = true;
  let prunedSessions = 0;
  let prunedImages = 0;

  try {
    const safeDays = Math.max(7, Math.min(365, Number.isFinite(retentionDays) ? retentionDays : 30));
    const cutoffDate = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

    const candidates = await FormChatSession.find({
      progressStage: 'submitted',
      updatedAt: { $lte: cutoffDate },
      'messages.imageDataUrl': { $regex: /^data:image\//i },
    })
      .sort({ updatedAt: 1 })
      .limit(batchLimit);

    for (const session of candidates) {
      let modified = false;
      for (const msg of session.messages || []) {
        if (
          msg &&
          typeof msg.imageDataUrl === 'string' &&
          /^data:image\//i.test(msg.imageDataUrl) &&
          (!msg.createdAt || new Date(msg.createdAt) <= cutoffDate)
        ) {
          msg.imageDataUrl = '';
          if (!msg.text) {
            msg.text = '[Screenshot archived after 30-day retention window]';
          }
          prunedImages += 1;
          modified = true;
        }
      }

      if (modified) {
        await session.save();
        prunedSessions += 1;
      }
    }

    if (prunedImages > 0) {
      console.log(
        `[ChatMediaCleanup] Archived ${prunedImages} inline screenshots across ${prunedSessions} completed sessions.`
      );
    }
  } catch (err) {
    console.warn('[ChatMediaCleanup] Sweep warning:', err.message);
  } finally {
    running = false;
  }

  return { prunedSessions, prunedImages, skipped: false };
}

function startChatMediaCleanupJob() {
  if (cleanupTimer || initialTimer) return;

  const intervalMs = Math.max(
    60 * 60 * 1000,
    Number(process.env.CHAT_MEDIA_CLEANUP_INTERVAL_MS || 12 * 60 * 60 * 1000)
  );

  // Run first check 90s after startup so boot time & cold start stay unaffected
  initialTimer = setTimeout(() => {
    initialTimer = null;
    runChatMediaCleanupSweep().catch(() => {});
  }, 90_000);
  initialTimer.unref?.();

  cleanupTimer = setInterval(() => {
    runChatMediaCleanupSweep().catch(() => {});
  }, intervalMs);
  cleanupTimer.unref?.();
}

module.exports = {
  runChatMediaCleanupSweep,
  startChatMediaCleanupJob,
};
