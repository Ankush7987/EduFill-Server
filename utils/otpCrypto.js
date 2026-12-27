'use strict';

const crypto = require('node:crypto');

const EPHEMERAL_FALLBACK = crypto.randomBytes(32).toString('hex');

function getEncryptionKey() {
  const material =
    process.env.FORM_CHAT_ENCRYPTION_KEY ||
    process.env.INTERNAL_API_KEY ||
    process.env.RAZORPAY_KEY_SECRET ||
    (process.env.NODE_ENV === 'production' ? '' : EPHEMERAL_FALLBACK);

  if (!material) {
    const err = new Error('Server OTP encryption key is not configured.');
    err.status = 503;
    throw err;
  }
  return crypto.createHash('sha256').update(`edufills_form_chat:${material}`).digest();
}

function encryptSensitiveText(plainText) {
  const clean = String(plainText ?? '').trim();
  if (!clean) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    cipher: encrypted.toString('hex'),
  };
}

function decryptSensitiveText(payload) {
  if (!payload || !payload.iv || !payload.tag || !payload.cipher) return null;
  try {
    const iv = Buffer.from(String(payload.iv), 'hex');
    const tag = Buffer.from(String(payload.tag), 'hex');
    const ciphertext = Buffer.from(String(payload.cipher), 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

module.exports = {
  encryptSensitiveText,
  decryptSensitiveText,
};
