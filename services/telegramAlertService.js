'use strict';

const TELEGRAM_API_BASE = 'https://api.telegram.org';

function escapeTelegramHtml(value = '') {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function maskIndianPhone(rawPhone = '') {
  const digits = String(rawPhone || '').replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) return 'Not shared';
  if (process.env.TELEGRAM_SHOW_FULL_PHONE === 'true') {
    return `+91 ${digits}`;
  }
  return `+91 ${digits.slice(0, 3)}***${digits.slice(-4)}`;
}

function formatInrFromPaiseOrRupees({ amountPaise, paymentAmount } = {}) {
  const paiseNum = Number(amountPaise);
  if (Number.isFinite(paiseNum) && paiseNum > 0) {
    return `₹${Math.round(paiseNum / 100)}`;
  }
  const rupeeNum = Number(paymentAmount);
  if (Number.isFinite(rupeeNum) && rupeeNum > 0) {
    return `₹${Math.round(rupeeNum)}`;
  }
  return 'Configured on server';
}

function getTelegramConfig() {
  const enabledFlag = String(process.env.TELEGRAM_ALERTS_ENABLED || 'true').trim().toLowerCase();
  if (enabledFlag === 'false' || enabledFlag === '0' || enabledFlag === 'off') {
    return { configured: false, reason: 'disabled', botToken: '', chatIds: [] };
  }

  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatIds = String(process.env.TELEGRAM_CHAT_ID || '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^-?\d+$/.test(id));

  if (!botToken || chatIds.length === 0) {
    return {
      configured: false,
      reason: !botToken ? 'missing_bot_token' : 'missing_or_invalid_chat_id',
      botToken,
      chatIds,
    };
  }

  return { configured: true, reason: 'ok', botToken, chatIds };
}

async function sendTelegramMessage(htmlText, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const cfg = getTelegramConfig();
  if (!cfg.configured) {
    return { ok: false, skipped: true, reason: cfg.reason };
  }

  if (typeof fetchImpl !== 'function') {
    return { ok: false, skipped: true, reason: 'fetch_unavailable' };
  }

  const endpoint = `${TELEGRAM_API_BASE}/bot${cfg.botToken}/sendMessage`;
  const results = [];

  for (const chatId of cfg.chatIds) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          chat_id: chatId,
          text: String(htmlText || '').slice(0, 4000),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });
      const json = await res.json().catch(() => null);
      results.push({
        chatId,
        ok: Boolean(res.ok && json?.ok !== false),
        status: res.status,
        description: json?.description || '',
      });
    } catch (err) {
      results.push({
        chatId,
        ok: false,
        status: 0,
        description: err?.message || 'network_error',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: results.some((r) => r.ok),
    skipped: false,
    results,
  };
}

function formatLiveSearchAlertHtml(reqObj = {}) {
  const studentName = escapeTelegramHtml(reqObj.name || 'Student');
  const phoneLabel = escapeTelegramHtml(maskIndianPhone(reqObj.mobile || reqObj.userPhone));
  const examLabel = escapeTelegramHtml(reqObj.exam || 'Exam Form');
  const categoryLabel = escapeTelegramHtml(reqObj.category || 'General');
  const instituteLabel = escapeTelegramHtml(reqObj.institute || 'Online');
  const amountLabel = escapeTelegramHtml(
    formatInrFromPaiseOrRupees({
      amountPaise: reqObj.amountPaise,
      paymentAmount: reqObj.paymentAmount,
    })
  );
  const docsLabel = reqObj.sharedWithAgent || reqObj.hasUploadedDocuments ? 'Yes (Shared)' : 'No (Pending)';
  const routingLabel = reqObj.offerAgentName
    ? `Offered to ${escapeTelegramHtml(reqObj.offerAgentName)}`
    : reqObj.noAgentAvailable
      ? 'Searching (No Free Online Agent Yet)'
      : 'Searching Online Experts';
  const reqId = escapeTelegramHtml(String(reqObj._id || reqObj.id || ''));

  return [
    '🔴 <b>New Live Expert Search!</b>',
    '',
    `• <b>Student:</b> ${studentName} (${phoneLabel})`,
    `• <b>Exam:</b> ${examLabel} (${categoryLabel})`,
    `• <b>Institute:</b> ${instituteLabel}`,
    `• <b>Est. Fee:</b> ${amountLabel}`,
    `• <b>Docs Shared:</b> ${docsLabel}`,
    `• <b>Status:</b> ${routingLabel}`,
    reqId ? `• <b>Request ID:</b> <code>${reqId}</code>` : '',
    '',
    '👉 <a href="https://edufills.com/agent">Open Agent Panel</a>',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatSlotBookingAlertHtml(bookingObj = {}) {
  const bookingId = escapeTelegramHtml(bookingObj.bookingId || bookingObj.docId || '');
  const studentName = escapeTelegramHtml(bookingObj.fullName || bookingObj.name || 'Student');
  const phoneLabel = escapeTelegramHtml(maskIndianPhone(bookingObj.phone || bookingObj.mobile));
  const examLabel = escapeTelegramHtml(bookingObj.formType || bookingObj.exam || 'Slot Booking');
  const categoryLabel = escapeTelegramHtml(bookingObj.category || 'General');
  const slotDate = escapeTelegramHtml(bookingObj.selectedDate || bookingObj.slotDate || '-');
  const slotTime = escapeTelegramHtml(bookingObj.selectedSlot || bookingObj.slotTime || '-');
  const instituteLabel = escapeTelegramHtml(bookingObj.institute || 'Online');
  const amountLabel = escapeTelegramHtml(
    formatInrFromPaiseOrRupees({
      amountPaise: bookingObj.amountPaise,
      paymentAmount: bookingObj.paymentAmount,
    })
  );
  const docsLabel = bookingObj.sharedWithAgent || bookingObj.hasUploadedDocuments ? 'Yes (Shared)' : 'No (Pending)';

  return [
    '📅 <b>New Slot Booking Alert!</b>',
    '',
    `• <b>Booking ID:</b> <code>${bookingId}</code>`,
    `• <b>Student:</b> ${studentName} (${phoneLabel})`,
    `• <b>Exam:</b> ${examLabel} (${categoryLabel})`,
    `• <b>Slot:</b> ${slotDate} at ${slotTime}`,
    `• <b>Institute:</b> ${instituteLabel}`,
    `• <b>Est. Fee:</b> ${amountLabel}`,
    `• <b>Docs Shared:</b> ${docsLabel}`,
    '',
    '👉 <a href="https://edufills.com/agent">Assign / Handle in Agent Panel</a>',
  ].join('\n');
}

function dispatchLiveSearchTelegramAlert(reqObj, opts = {}) {
  if (process.env.NODE_ENV === 'test' && !opts.fetchImpl) {
    return Promise.resolve({ ok: false, skipped: true, reason: 'test_env' });
  }
  const html = formatLiveSearchAlertHtml(reqObj);
  return sendTelegramMessage(html, opts).catch((err) => {
    console.warn('Telegram live alert error (non-blocking):', err?.message || err);
    return { ok: false, skipped: false, error: err?.message || 'error' };
  });
}

function dispatchSlotBookingTelegramAlert(bookingObj, opts = {}) {
  if (process.env.NODE_ENV === 'test' && !opts.fetchImpl) {
    return Promise.resolve({ ok: false, skipped: true, reason: 'test_env' });
  }
  const html = formatSlotBookingAlertHtml(bookingObj);
  return sendTelegramMessage(html, opts).catch((err) => {
    console.warn('Telegram slot alert error (non-blocking):', err?.message || err);
    return { ok: false, skipped: false, error: err?.message || 'error' };
  });
}

module.exports = {
  escapeTelegramHtml,
  maskIndianPhone,
  getTelegramConfig,
  sendTelegramMessage,
  formatLiveSearchAlertHtml,
  formatSlotBookingAlertHtml,
  dispatchLiveSearchTelegramAlert,
  dispatchSlotBookingTelegramAlert,
};
