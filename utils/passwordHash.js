'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;
const SCRYPT_PREFIX = 'scrypt$';

function timingSafeEqualStrings(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hashB = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function isHashedSecret(value) {
  return typeof value === 'string' && value.startsWith(SCRYPT_PREFIX);
}

async function hashSecret(plainText) {
  const raw = String(plainText ?? '').trim();
  if (!raw) {
    throw new Error('Cannot hash an empty secret.');
  }
  const saltHex = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(raw, saltHex, SCRYPT_KEYLEN);
  return `${SCRYPT_PREFIX}${saltHex}$${Buffer.from(derived).toString('hex')}`;
}

async function verifySecret(plainText, storedValue) {
  const candidate = String(plainText ?? '').trim();
  if (!candidate || storedValue === undefined || storedValue === null) {
    return false;
  }

  const storedStr = String(storedValue).trim();
  if (!storedStr) return false;

  if (!isHashedSecret(storedStr)) {
    return timingSafeEqualStrings(candidate, storedStr);
  }

  const parts = storedStr.split('$');
  if (parts.length !== 3) return false;
  const [, saltHex, hashHex] = parts;
  if (!saltHex || !hashHex) return false;

  try {
    const expectedBuf = Buffer.from(hashHex, 'hex');
    const derivedBuf = Buffer.from(await scryptAsync(candidate, saltHex, expectedBuf.length));
    if (derivedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

module.exports = {
  hashSecret,
  verifySecret,
  isHashedSecret,
};
