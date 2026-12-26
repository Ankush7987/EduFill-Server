'use strict';

const assert = require('node:assert/strict');
const {
  escapeTelegramHtml,
  maskIndianPhone,
  getTelegramConfig,
  sendTelegramMessage,
  formatLiveSearchAlertHtml,
  formatSlotBookingAlertHtml,
  dispatchLiveSearchTelegramAlert,
  dispatchSlotBookingTelegramAlert,
} = require('../services/telegramAlertService');

async function runTests() {
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChat = process.env.TELEGRAM_CHAT_ID;
  const prevEnabled = process.env.TELEGRAM_ALERTS_ENABLED;
  const prevShowPhone = process.env.TELEGRAM_SHOW_FULL_PHONE;

  try {
    // 1. Graceful skip when not configured
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.TELEGRAM_ALERTS_ENABLED;
    delete process.env.TELEGRAM_SHOW_FULL_PHONE;

    const missingCfg = getTelegramConfig();
    assert.equal(missingCfg.configured, false);
    const skipped = await sendTelegramMessage('Hello');
    assert.equal(skipped.skipped, true);
    console.log('PASS | 1. Gracefully skips when TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing');

    // 2. HTML escaping + masked phone formatting
    assert.equal(escapeTelegramHtml('B.Sc & <NEET>'), 'B.Sc &amp; &lt;NEET&gt;');
    assert.equal(maskIndianPhone('9876543210'), '+91 987***3210');

    // 3. Live Search & Slot Booking alert delivery to multiple chat IDs
    process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN';
    process.env.TELEGRAM_CHAT_ID = '111222333, -100999888777';

    const capturedCalls = [];
    const mockFetch = async (url, init) => {
      capturedCalls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      };
    };

    const liveRes = await dispatchLiveSearchTelegramAlert(
      {
        _id: 'req_101',
        name: 'Aman <Verma>',
        mobile: '9876543210',
        exam: 'NEET UG & AIIMS',
        category: 'General',
        institute: 'Online',
        amountPaise: 23000,
        sharedWithAgent: true,
        offerAgentName: 'Riya',
      },
      { fetchImpl: mockFetch }
    );
    assert.equal(liveRes.ok, true);
    assert.equal(capturedCalls.length, 2);
    assert.ok(capturedCalls[0].url.endsWith('/bot123456:TEST_TOKEN/sendMessage'));
    assert.equal(capturedCalls[0].body.chat_id, '111222333');
    assert.equal(capturedCalls[1].body.chat_id, '-100999888777');
    assert.ok(capturedCalls[0].body.text.includes('New Live Expert Search!'));
    assert.ok(capturedCalls[0].body.text.includes('Aman &lt;Verma&gt;'));
    assert.ok(capturedCalls[0].body.text.includes('NEET UG &amp; AIIMS'));
    assert.ok(capturedCalls[0].body.text.includes('+91 987***3210'));
    assert.ok(capturedCalls[0].body.text.includes('₹230'));
    assert.ok(capturedCalls[0].body.text.includes('Offered to Riya'));
    console.log('PASS | 2. Live Search Telegram alert formats safely and sends to multi-chat targets');

    capturedCalls.length = 0;
    const slotRes = await dispatchSlotBookingTelegramAlert(
      {
        bookingId: 'EDU-SLOT-998811',
        fullName: 'Priya Sharma',
        phone: '9123456789',
        formType: 'CUET UG 2026',
        category: 'OBC',
        selectedDate: '2026-12-28',
        selectedSlot: '11:30 AM',
        institute: 'Online',
        amountPaise: 15000,
        hasUploadedDocuments: false,
      },
      { fetchImpl: mockFetch }
    );
    assert.equal(slotRes.ok, true);
    assert.equal(capturedCalls.length, 2);
    assert.ok(capturedCalls[0].body.text.includes('New Slot Booking Alert!'));
    assert.ok(capturedCalls[0].body.text.includes('EDU-SLOT-998811'));
    assert.ok(capturedCalls[0].body.text.includes('2026-12-28 at 11:30 AM'));
    assert.ok(capturedCalls[0].body.text.includes('₹150'));
    console.log('PASS | 3. Slot Booking Telegram alert formats date, slot, bookingId & fee cleanly');

    // 4. Failing Telegram API never throws
    const failingFetch = async () => {
      throw new Error('Telegram timeout');
    };
    const safeFail = await dispatchSlotBookingTelegramAlert(
      { bookingId: 'EDU-SLOT-FAIL', fullName: 'Test' },
      { fetchImpl: failingFetch }
    );
    assert.equal(safeFail.ok, false);
    assert.equal(safeFail.skipped, false);
    console.log('PASS | 4. Telegram network error is safely caught without crashing booking flow');

    console.log('\nALL_4_TELEGRAM_ALERT_TESTS_PASSED');
  } finally {
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevChat;
    if (prevEnabled === undefined) delete process.env.TELEGRAM_ALERTS_ENABLED;
    else process.env.TELEGRAM_ALERTS_ENABLED = prevEnabled;
    if (prevShowPhone === undefined) delete process.env.TELEGRAM_SHOW_FULL_PHONE;
    else process.env.TELEGRAM_SHOW_FULL_PHONE = prevShowPhone;
  }
}

runTests().catch((err) => {
  console.error('TEST_FAILURE:', err);
  process.exit(1);
});
