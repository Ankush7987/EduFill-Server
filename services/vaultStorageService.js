'use strict';

const crypto = require('node:crypto');
const { isPdfBuffer, detectImageTypeFromBuffer } = require('../utils/fileSignature');

const DEFAULT_MAX_BYTES = Number(process.env.VAULT_MAX_UPLOAD_BYTES || 8 * 1024 * 1024); // 8 MB
const DEFAULT_EXPIRY_SECONDS = Number(process.env.VAULT_SIGNED_URL_TTL_SECONDS || 15 * 60); // 15 min
const PRIVATE_REF_PREFIX = 'edufills-vault://private/';

function getCloudinaryConfig() {
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || 'dvocl6wvq').trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || '').trim();
  return { cloudName, apiKey, apiSecret };
}

function sanitizeDocKey(raw = 'document') {
  const clean = String(raw || 'document')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  if (!clean || ['__proto__', 'constructor', 'prototype'].includes(clean)) {
    return 'document';
  }
  return clean;
}

function validateUploadBuffer({ buffer, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Uploaded file is empty.');
    err.status = 400;
    throw err;
  }
  if (buffer.length > maxBytes) {
    const mb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    const err = new Error(`File exceeds maximum allowed size (${mb} MB).`);
    err.status = 413;
    throw err;
  }

  if (isPdfBuffer(buffer)) {
    return { resourceType: 'raw', format: 'pdf', contentType: 'application/pdf', bytes: buffer.length };
  }

  const imgType = detectImageTypeFromBuffer(buffer);
  if (imgType) {
    const format = imgType === 'jpeg' ? 'jpg' : imgType;
    return {
      resourceType: 'image',
      format,
      contentType: `image/${imgType}`,
      bytes: buffer.length,
    };
  }

  const err = new Error('Unsupported file signature. Only valid PNG, JPEG, WebP images or PDF files are allowed.');
  err.status = 400;
  throw err;
}

function buildPrivateVaultRef({ resourceType, format, publicId }) {
  const cleanType = resourceType === 'raw' ? 'raw' : 'image';
  const cleanFmt = String(format || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const cleanId = String(publicId || '').replace(/^\/+/, '');
  return `${PRIVATE_REF_PREFIX}${cleanType}/${cleanFmt}/${cleanId}`;
}

function parseVaultRef(rawVal) {
  if (!rawVal) return null;

  if (typeof rawVal === 'object') {
    if (rawVal.storageType === 'cloudinary_private' && rawVal.publicId) {
      return {
        kind: 'private',
        resourceType: rawVal.resourceType === 'raw' ? 'raw' : 'image',
        format: String(rawVal.format || 'jpg').toLowerCase(),
        publicId: String(rawVal.publicId).replace(/^\/+/, ''),
        ref: rawVal.ref || buildPrivateVaultRef(rawVal),
      };
    }
    const inner = String(rawVal.ref || rawVal.url || rawVal.secure_url || rawVal.downloadURL || '').trim();
    if (!inner) return null;
    return parseVaultRef(inner);
  }

  const str = String(rawVal).trim();
  if (!str) return null;

  if (str.startsWith(PRIVATE_REF_PREFIX)) {
    const rest = str.slice(PRIVATE_REF_PREFIX.length);
    const firstSlash = rest.indexOf('/');
    const secondSlash = firstSlash >= 0 ? rest.indexOf('/', firstSlash + 1) : -1;
    if (firstSlash <= 0 || secondSlash <= firstSlash) return null;
    const resourceType = rest.slice(0, firstSlash) === 'raw' ? 'raw' : 'image';
    const format = rest.slice(firstSlash + 1, secondSlash).toLowerCase();
    const publicId = rest.slice(secondSlash + 1).replace(/^\/+/, '');
    if (!publicId || publicId.includes('..')) return null;
    return { kind: 'private', resourceType, format, publicId, ref: str };
  }

  if (/^https:\/\/[^\s<>"]+$/i.test(str)) {
    const legacyMatch = str.match(
      /^https:\/\/res\.cloudinary\.com\/([^/]+)\/(image|raw)\/(upload|authenticated|private)\/(?:v\d+\/)?(.+?)(?:\.([a-z0-9]+))?(?:[?#].*)?$/i
    );
    if (legacyMatch) {
      return {
        kind: 'legacy_cloudinary',
        cloudName: legacyMatch[1],
        resourceType: legacyMatch[2].toLowerCase() === 'raw' ? 'raw' : 'image',
        deliveryType: legacyMatch[3].toLowerCase(),
        publicId: legacyMatch[4],
        format: (legacyMatch[5] || (legacyMatch[2].toLowerCase() === 'raw' ? 'pdf' : 'jpg')).toLowerCase(),
        url: str,
      };
    }
    return { kind: 'legacy_url', url: str };
  }

  return null;
}

function isValidStoredDocumentRef(rawVal) {
  return Boolean(parseVaultRef(rawVal));
}

function signCloudinaryParams(params = {}, apiSecret) {
  if (!apiSecret) {
    const err = new Error('CLOUDINARY_API_SECRET is not configured on the server.');
    err.status = 503;
    throw err;
  }
  const toSign = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && String(params[k]) !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('sha1').update(`${toSign}${apiSecret}`).digest('hex');
}

function buildCloudinaryPrivateDownloadUrl({
  publicId,
  format = 'jpg',
  resourceType = 'image',
  type = 'private',
  expiresInSeconds = DEFAULT_EXPIRY_SECONDS,
  attachment = false,
  nowSeconds = Math.floor(Date.now() / 1000),
  cloudName: cloudOverride,
  apiKey: keyOverride,
  apiSecret: secretOverride,
} = {}) {
  const cfg = getCloudinaryConfig();
  const cloudName = cloudOverride || cfg.cloudName;
  const apiKey = keyOverride || cfg.apiKey;
  const apiSecret = secretOverride || cfg.apiSecret;

  if (!cloudName || !apiKey || !apiSecret) {
    const err = new Error('Private Vault credentials (CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET) are not configured.');
    err.status = 503;
    throw err;
  }
  if (!publicId) {
    const err = new Error('Missing private document identifier.');
    err.status = 400;
    throw err;
  }

  const clampedTtl = Math.max(60, Math.min(3600, Number(expiresInSeconds) || DEFAULT_EXPIRY_SECONDS));
  const timestamp = Number(nowSeconds);
  const expiresAt = timestamp + clampedTtl;

  const signPayload = {
    public_id: publicId,
    format: String(format || 'jpg').toLowerCase(),
    type,
    timestamp,
    expires_at: expiresAt,
    ...(attachment ? { attachment: 'true' } : {}),
  };

  const signature = signCloudinaryParams(signPayload, apiSecret);
  const query = new URLSearchParams({
    public_id: signPayload.public_id,
    format: signPayload.format,
    type: signPayload.type,
    timestamp: String(timestamp),
    expires_at: String(expiresAt),
    ...(attachment ? { attachment: 'true' } : {}),
    api_key: apiKey,
    signature,
  });

  return {
    url: `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${resourceType === 'raw' ? 'raw' : 'image'}/download?${query.toString()}`,
    expiresAt,
    expiresInSeconds: clampedTtl,
  };
}

function verifyCloudinaryPrivateDownloadUrl(
  signedUrl,
  { apiSecret: secretOverride, nowSeconds = Math.floor(Date.now() / 1000) } = {}
) {
  const apiSecret = secretOverride || getCloudinaryConfig().apiSecret;
  if (!apiSecret) return { valid: false, status: 503, code: 'NOT_CONFIGURED' };

  let parsed;
  try {
    parsed = new URL(String(signedUrl || ''));
  } catch {
    return { valid: false, status: 400, code: 'MALFORMED_URL' };
  }

  const sp = parsed.searchParams;
  const sig = String(sp.get('signature') || '').toLowerCase();
  const expiresAt = Number(sp.get('expires_at') || 0);
  const timestamp = sp.get('timestamp');
  const publicId = sp.get('public_id');
  const format = sp.get('format');
  const type = sp.get('type');
  const attachment = sp.get('attachment');

  if (!sig || !publicId || !timestamp || !expiresAt) {
    return { valid: false, status: 400, code: 'MISSING_PARAMS' };
  }

  if (Number(nowSeconds) > expiresAt) {
    return { valid: false, status: 401, code: 'URL_EXPIRED' };
  }

  const expected = signCloudinaryParams(
    {
      public_id: publicId,
      format,
      type,
      timestamp,
      expires_at: expiresAt,
      ...(attachment === 'true' ? { attachment: 'true' } : {}),
    },
    apiSecret
  ).toLowerCase();

  const expectedBuf = Buffer.from(expected, 'utf8');
  const sigBuf = Buffer.from(sig, 'utf8');
  if (expectedBuf.length !== sigBuf.length || !crypto.timingSafeEqual(expectedBuf, sigBuf)) {
    return { valid: false, status: 401, code: 'INVALID_SIGNATURE' };
  }

  return { valid: true, status: 200, expiresAt };
}

async function uploadPrivateDocumentBuffer({
  buffer,
  ownerUid,
  docKey = 'document',
  folderPrefix = 'edufills_private_vault',
  fetchImpl = globalThis.fetch,
  cloudName: cloudOverride,
  apiKey: keyOverride,
  apiSecret: secretOverride,
} = {}) {
  const checked = validateUploadBuffer({ buffer });
  const cfg = getCloudinaryConfig();
  const cloudName = cloudOverride || cfg.cloudName;
  const apiKey = keyOverride || cfg.apiKey;
  const apiSecret = secretOverride || cfg.apiSecret;

  if (!cloudName || !apiKey || !apiSecret) {
    const err = new Error('Private document upload is not configured on the server (CLOUDINARY_API_KEY / SECRET missing).');
    err.status = 503;
    throw err;
  }

  const safeUid = String(ownerUid || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  const safeKey = sanitizeDocKey(docKey);
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `${folderPrefix}/${safeUid}`;
  const publicIdShort = `${safeKey}_${timestamp}_${crypto.randomBytes(4).toString('hex')}`;

  const signature = signCloudinaryParams(
    {
      folder,
      public_id: publicIdShort,
      timestamp,
      type: 'private',
    },
    apiSecret
  );

  const blob = new Blob([buffer], { type: checked.contentType });
  const form = new FormData();
  form.append('file', blob, `${safeKey}.${checked.format}`);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('public_id', publicIdShort);
  form.append('type', 'private');
  form.append('signature', signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${checked.resourceType}/upload`;
  const upstream = await fetchImpl(endpoint, { method: 'POST', body: form });
  const json = await upstream.json().catch(() => ({}));

  if (!upstream.ok || !json?.public_id) {
    const err = new Error(json?.error?.message || 'Private Cloudinary upload failed.');
    err.status = 502;
    throw err;
  }

  const finalResourceType = json.resource_type === 'raw' ? 'raw' : checked.resourceType;
  const finalFormat = String(json.format || checked.format || 'jpg').toLowerCase();
  const ref = buildPrivateVaultRef({
    resourceType: finalResourceType,
    format: finalFormat,
    publicId: json.public_id,
  });

  return {
    ref,
    storageType: 'cloudinary_private',
    publicId: json.public_id,
    resourceType: finalResourceType,
    format: finalFormat,
    bytes: Number(json.bytes || checked.bytes),
    uploadedAt: new Date().toISOString(),
  };
}

module.exports = {
  PRIVATE_REF_PREFIX,
  DEFAULT_MAX_BYTES,
  DEFAULT_EXPIRY_SECONDS,
  getCloudinaryConfig,
  sanitizeDocKey,
  validateUploadBuffer,
  buildPrivateVaultRef,
  parseVaultRef,
  isValidStoredDocumentRef,
  signCloudinaryParams,
  buildCloudinaryPrivateDownloadUrl,
  verifyCloudinaryPrivateDownloadUrl,
  uploadPrivateDocumentBuffer,
};
