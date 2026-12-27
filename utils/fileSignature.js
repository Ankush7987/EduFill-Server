'use strict';

/**
 * Verifies file signatures (magic bytes) for uploaded buffers / base64 payloads
 * so spoofed Content-Type headers or extensions cannot bypass upload checks.
 */

function isPdfBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return false;
  // Allow optional leading whitespace/BOM before %PDF-
  const head = buf.subarray(0, Math.min(buf.length, 64));
  const idx = head.indexOf('%PDF-');
  return idx >= 0 && idx <= 16;
}

function detectImageTypeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }

  return null;
}

function verifyImageDataUrlMagicBytes(dataUrl) {
  const match = String(dataUrl || '').match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return { valid: false, reason: 'Invalid image data URL format.' };
  const declared = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
  const base64Body = match[2].replace(/\s+/g, '');
  let buf;
  try {
    buf = Buffer.from(base64Body, 'base64');
  } catch {
    return { valid: false, reason: 'Malformed base64 image payload.' };
  }
  const detected = detectImageTypeFromBuffer(buf);
  if (!detected || detected !== declared) {
    return { valid: false, reason: 'Uploaded image file signature does not match declared image type.' };
  }
  return { valid: true, type: detected, byteLength: buf.length };
}

function verifyBase64ImageMagicBytes(base64Raw) {
  const clean = String(base64Raw || '').includes(',')
    ? String(base64Raw).split(',')[1].replace(/\s+/g, '')
    : String(base64Raw || '').replace(/\s+/g, '');
  if (!clean) return { valid: false, reason: 'Empty base64 image payload.' };
  let buf;
  try {
    // Only inspect header bytes plus small tail instead of full copy when large, or full decode up to caller limit
    buf = Buffer.from(clean.slice(0, 64), 'base64');
  } catch {
    return { valid: false, reason: 'Malformed base64 image data.' };
  }
  const detected = detectImageTypeFromBuffer(buf);
  if (!detected) {
    return { valid: false, reason: 'Only valid PNG, JPEG, or WebP images are supported.' };
  }
  return { valid: true, type: detected };
}

module.exports = {
  isPdfBuffer,
  detectImageTypeFromBuffer,
  verifyImageDataUrlMagicBytes,
  verifyBase64ImageMagicBytes,
};
