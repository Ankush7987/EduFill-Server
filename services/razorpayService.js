'use strict';

const crypto = require('crypto');
const Razorpay = require('razorpay');

function getRazorpayCredentials() {
  const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();

  if (!keyId || !keySecret) {
    const err = new Error('Razorpay payment gateway credentials are not configured on the server.');
    err.status = 401;
    throw err;
  }

  // Strictly enforce TEST MODE keys unless live mode is explicitly enabled in code review
  if (!keyId.startsWith('rzp_test_')) {
    const err = new Error('Only Razorpay TEST MODE keys (rzp_test_*) are permitted.');
    err.status = 401;
    throw err;
  }

  return { keyId, keySecret };
}

function getRazorpayClient() {
  const { keyId, keySecret } = getRazorpayCredentials();
  return {
    client: new Razorpay({ key_id: keyId, key_secret: keySecret }),
    keyId,
  };
}

function getWebhookSecret() {
  const secret = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    const err = new Error('Razorpay webhook secret is not configured.');
    err.status = 503;
    throw err;
  }
  return secret;
}

function timingSafeHexEquals(expectedHex, receivedHex) {
  if (!expectedHex || !receivedHex) return false;
  const a = Buffer.from(String(expectedHex).toLowerCase(), 'utf8');
  const b = Buffer.from(String(receivedHex).toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function mapRazorpaySdkError(sdkErr, fallbackMessage) {
  const statusCode = Number(sdkErr?.statusCode || sdkErr?.status || 500);
  const description =
    sdkErr?.error?.description ||
    sdkErr?.description ||
    sdkErr?.message ||
    fallbackMessage;
  const err = new Error(description);
  if (statusCode === 401 || /authentication failed|unauthorized/i.test(description)) {
    err.status = 401;
  } else if (statusCode === 400) {
    err.status = 400;
  } else {
    err.status = 500;
  }
  return err;
}

async function createOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
  const amountInt = Math.round(Number(amountPaise));
  if (!Number.isInteger(amountInt) || amountInt < 100) {
    const err = new Error('Minimum payment amount is 100 paise (₹1.00).');
    err.status = 400;
    throw err;
  }

  const { client, keyId } = getRazorpayClient();

  try {
    const order = await client.orders.create({
      amount: amountInt,
      currency: String(currency || 'INR').toUpperCase(),
      receipt: String(receipt || `rcpt_${Date.now()}`).slice(0, 40),
      payment_capture: 1,
      notes,
    });

    if (!order?.id) {
      const err = new Error('Failed to create Razorpay order.');
      err.status = 500;
      throw err;
    }

    return { order, keyId };
  } catch (sdkErr) {
    if (sdkErr.status) throw sdkErr;
    throw mapRazorpaySdkError(sdkErr, 'Failed to create Razorpay order.');
  }
}

async function createRefund({ razorpayPaymentId, amountPaise, notes = {} }) {
  const { client } = getRazorpayClient();

  try {
    const payload = { notes };
    if (Number.isFinite(Number(amountPaise)) && Number(amountPaise) > 0) {
      payload.amount = Math.round(Number(amountPaise));
    }

    const data = await client.payments.refund(String(razorpayPaymentId), payload);
    if (!data?.id) {
      const err = new Error('Failed to process Razorpay refund.');
      err.status = 500;
      throw err;
    }
    return data;
  } catch (sdkErr) {
    if (sdkErr.status) throw sdkErr;
    throw mapRazorpaySdkError(sdkErr, 'Failed to process Razorpay refund.');
  }
}

function verifyPaymentSignature({ orderId, paymentId, signature }) {
  const { keySecret } = getRazorpayCredentials();
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  return timingSafeHexEquals(expected, signature);
}

function verifyWebhookSignature({ rawBody, signature }) {
  const secret = getWebhookSecret();
  const bodyBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(bodyBuffer).digest('hex');
  return timingSafeHexEquals(expected, signature);
}

module.exports = {
  getRazorpayCredentials,
  createOrder,
  createRefund,
  verifyPaymentSignature,
  verifyWebhookSignature,
};
