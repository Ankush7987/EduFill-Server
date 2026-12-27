'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { verifyBase64ImageMagicBytes } = require('../utils/fileSignature');

const router = express.Router();

const BGCLEAR_ENDPOINT = 'https://www.bgclear.ai/api/v1/remove';
const REMOVEBG_ENDPOINT = 'https://api.remove.bg/v1.0/removebg';
const MAX_BASE64_LENGTH = 8 * 1024 * 1024; // ~6MB image limit

const bgRemoveBurstLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.BG_REMOVE_BURST_LIMIT_MAX || 8),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many rapid background removal requests. Please wait a minute.',
  },
});

const bgRemoveLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.BG_REMOVE_RATE_LIMIT_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many background removal requests. Please wait a few minutes.',
  },
});

const hasConfiguredProvider = () =>
  Boolean(
    (process.env.BGCLEAR_API_KEY && process.env.BGCLEAR_API_KEY.trim()) ||
    (process.env.REMOVE_BG_API_KEY && process.env.REMOVE_BG_API_KEY.trim())
  );

// Quick status check: https://edufill-server.onrender.com/api/remove-bg/status
router.get('/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).json({
    ok: true,
    configured: hasConfiguredProvider(),
    mode: 'server-proxied',
  });
});

async function callBgClearProvider({ apiKey, cleanBase64, cleanHex }) {
  const payload = {
    image_file_b64: cleanBase64,
    size: 'preview',
    format: 'png',
    store: false,
  };
  if (cleanHex) payload.bg_color = cleanHex;

  const invoke = () =>
    fetch(BGCLEAR_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'image/png',
      },
      body: JSON.stringify(payload),
    });

  let bgRes = await invoke();
  if (bgRes.status === 503) {
    const retrySec = Math.min(Math.max(Number(bgRes.headers.get('retry-after')) || 2, 1), 5);
    await new Promise((resolve) => setTimeout(resolve, retrySec * 1000));
    bgRes = await invoke();
  }
  return bgRes;
}

async function callRemoveBgProvider({ apiKey, cleanBase64, cleanHex }) {
  const formData = new FormData();
  formData.append('image_file_b64', cleanBase64);
  formData.append('size', 'auto');
  if (cleanHex) formData.append('bg_color', `#${cleanHex}`);

  return fetch(REMOVEBG_ENDPOINT, {
    method: 'POST',
    headers: { 'X-Api-Key': apiKey },
    body: formData,
  });
}

// POST /api/remove-bg
// Website: returns PNG image bytes
// Mobile App: call /api/remove-bg?response=json for JSON base64 output
router.post('/', bgRemoveBurstLimiter, bgRemoveLimiter, async (req, res) => {
  try {
    const bgClearKey = String(process.env.BGCLEAR_API_KEY || '').trim();
    const removeBgKey = String(process.env.REMOVE_BG_API_KEY || '').trim();

    if (!bgClearKey && !removeBgKey) {
      return res.status(503).json({
        success: false,
        error: 'Background removal service is not configured on the server.',
      });
    }

    const { imageBase64, bgColor } = req.body || {};
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'imageBase64 is required.',
      });
    }

    if (imageBase64.length > MAX_BASE64_LENGTH) {
      return res.status(413).json({
        success: false,
        error: 'Image payload is too large (max ~6MB).',
      });
    }

    const cleanBase64 = imageBase64.includes(',')
      ? imageBase64.split(',')[1].trim()
      : imageBase64.trim();

    if (!cleanBase64 || !/^[A-Za-z0-9+/=\s]+$/.test(cleanBase64)) {
      return res.status(400).json({
        success: false,
        error: 'Valid base64 image data is required.',
      });
    }

    const magicCheck = verifyBase64ImageMagicBytes(cleanBase64);
    if (!magicCheck.valid) {
      return res.status(400).json({
        success: false,
        error: magicCheck.reason,
      });
    }

    const rawHex = String(bgColor || '').replace(/^#/, '').trim();
    const cleanHex = /^[0-9a-fA-F]{6}$/.test(rawHex) ? rawHex : '';

    let upstreamRes = null;
    if (bgClearKey) {
      upstreamRes = await callBgClearProvider({ apiKey: bgClearKey, cleanBase64, cleanHex });
      if (!upstreamRes.ok && removeBgKey) {
        upstreamRes = await callRemoveBgProvider({ apiKey: removeBgKey, cleanBase64, cleanHex });
      }
    } else {
      upstreamRes = await callRemoveBgProvider({ apiKey: removeBgKey, cleanBase64, cleanHex });
    }

    if (!upstreamRes.ok) {
      if (upstreamRes.status === 429) {
        return res.status(429).json({
          success: false,
          error: 'Too many requests right now. Please try again in a few seconds.',
        });
      }
      return res.status(502).json({
        success: false,
        error: 'Background removal failed. Please try again.',
      });
    }

    const arrayBuffer = await upstreamRes.arrayBuffer();
    const imgBuffer = Buffer.from(arrayBuffer);
    const creditsCharged = upstreamRes.headers.get('x-credits-charged') || '0';

    if (req.query.response === 'json') {
      return res.status(200).json({
        success: true,
        imageBase64: `data:image/png;base64,${imgBuffer.toString('base64')}`,
        creditsCharged,
      });
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Credits-Charged', creditsCharged);
    return res.status(200).send(imgBuffer);
  } catch (err) {
    console.error('Remove-BG Server Error:', err?.message || err);
    return res.status(500).json({
      success: false,
      error: 'Server error while removing background.',
    });
  }
});

module.exports = router;
