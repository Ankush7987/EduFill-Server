const mongoose = require('mongoose');
const LiveAgent = require('../models/LiveAgent');
const LiveRequest = require('../models/LiveRequest');
const {
  routeRequestToNextAgent,
  expireStaleWaitTimeoutRequests,
  STATUS,
} = require('../services/liveDispatcher');

let timer = null;
let lastWaitingSweepAt = 0;

function startLiveOfferTimeoutJob() {
  if (timer) return;

  const interval = Number(process.env.LIVE_TIMEOUT_SWEEP_MS || 2000);
  const heartbeatSeconds = Number(process.env.AGENT_HEARTBEAT_SECONDS || 90);

  timer = setInterval(async () => {
    if (mongoose.connection.readyState !== 1) return;
    try {
      // 1. First mark requests waiting > 2 minutes as BusyTimeout so student sees Book Slot CTA
      await expireStaleWaitTimeoutRequests();

      const now = new Date();
      // 2. Rotate internal unaccepted offers between online agents within the 2-min window
      const expired = await LiveRequest.find({
        status: STATUS.OFFERED,
        offerExpiresAt: { $lte: now },
      })
        .sort({ offerExpiresAt: 1 })
        .limit(50);

      for (const req of expired) {
        routeRequestToNextAgent(req._id, {
          reason: 'agent_rotation_timeout',
          force: true,
        }).catch(console.error);
      }

      // 3. Re-try searching requests if an online agent became free
      if (Date.now() - lastWaitingSweepAt >= 4000) {
        lastWaitingSweepAt = Date.now();
        const staleBefore = new Date(Date.now() - heartbeatSeconds * 1000);
        const hasAvailableAgent = await LiveAgent.exists({
          agentType: 'online',
          active: true,
          isLiveOnline: true,
          liveStatus: 'online',
          isBusy: false,
          onBreak: { $ne: true },
          $or: [
            { lastHeartbeatAt: { $gte: staleBefore } },
            { lastLiveOfferAt: { $gte: staleBefore } },
          ],
        });

        if (hasAvailableAgent) {
          const retryCutoff = new Date(Date.now() - 4000);
          const waitingList = await LiveRequest.find({
            status: STATUS.SEARCHING,
            offerAgentId: null,
            $or: [{ lastRoutingAt: null }, { lastRoutingAt: { $lte: retryCutoff } }],
          })
            .sort({ createdAt: 1 })
            .limit(10);

          for (const req of waitingList) {
            routeRequestToNextAgent(req._id, {
              reason: 'waiting_retry',
              resetSkippedIfWaiting: true,
            }).catch(console.error);
          }
        }
      }
    } catch (error) {
      console.error('Live offer timeout job failed:', error.message);
    }
  }, interval);

  console.log(`⏱️ Live offer & 2-min busy timeout job started (${interval}ms).`);
}

module.exports = { startLiveOfferTimeoutJob };
