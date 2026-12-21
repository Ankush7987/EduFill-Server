'use strict';

const FAKE_SEQUENTIAL_PHONES = new Set([
  '0123456789',
  '1234567890',
  '6789012345',
  '7890123456',
  '8901234567',
  '9012345678',
  '9876543210',
  '8765432109',
  '7654321098',
  '6543210987',
]);

/**
 * Normalizes a raw Indian mobile input into 10 digits without silently truncating
 * oversized garbage strings (e.g. 13 random digits stays invalid).
 */
function normalizeIndianMobile(raw = '') {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return '';
}

function validateIndianMobile(raw = '') {
  const normalizedPhone = normalizeIndianMobile(raw);
  if (!normalizedPhone || !/^[6-9]\d{9}$/.test(normalizedPhone)) {
    return {
      valid: false,
      code: 'INVALID_PHONE',
      normalizedPhone,
      message: 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.',
    };
  }

  // Reject repeated dummy numbers like 9999999999, 8888888888, 9888888888
  if (/(\d)\1{7,}/.test(normalizedPhone) || FAKE_SEQUENTIAL_PHONES.has(normalizedPhone)) {
    return {
      valid: false,
      code: 'INVALID_PHONE',
      normalizedPhone,
      message: 'Please enter your real mobile number. Dummy or sequential numbers are not accepted.',
    };
  }

  return {
    valid: true,
    code: 'OK',
    normalizedPhone,
    message: '',
  };
}

function phoneLookupVariants(cleanPhone) {
  const num = Number(cleanPhone);
  return [
    cleanPhone,
    ...(Number.isSafeInteger(num) ? [num] : []),
    `+91${cleanPhone}`,
    `91${cleanPhone}`,
    `0${cleanPhone}`,
    `+91 ${cleanPhone}`,
  ];
}

module.exports = {
  normalizeIndianMobile,
  validateIndianMobile,
  phoneLookupVariants,
};
