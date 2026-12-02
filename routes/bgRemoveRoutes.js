'use strict';

const express = require('express');
const router = express.Router();

const BGCLEAR_ENDPOINT = 'https://www.bgclear.ai/api/v1/remove';

// Quick status check: https://edufill-server.onrender.com/api/remove-bg/status
router.get('/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).json({
    ok: true,
    configured: Boolean(process.env.BGCLEAR_API_KEY && process.env.BGCLEAR_API_KEY.trim()),
    mode: 'preview (0 credits, max 800px)',
  });
});

// POST /api/remove-bg
// Website: returns PNG image bytes
// Mobile App: call /api/remove-bg?response=json for JSON base64 output
router.post('/', async (req, res) => {
  try {
    const apiKey = String(process.env.BGCLEAR_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        error: 'BGCLEAR_API_KEY Render Environment Variables me set nahi hai.',
      });
    }

    const { imageBase64, bgColor } = req.body || {};
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'imageBase64 required hai.',
      });
    }

    // "data:image/jpeg;base64,..." prefix ho to strip kar dein
    const cleanBase64 = imageBase64.includes(',')
      ? imageBase64.split(',')[1].trim()
      : imageBase64.trim();

    if (!cleanBase64) {
      return res.status(400).json({
        success: false,
        error: 'Valid image data nahi mila.',
      });
    }

    const payload = {
      image_file_b64: cleanBase64,
      size: 'preview', // 0 credits (free unlimited, <= 800px)
      format: 'png',
      store: false,    // Privacy: bgclear server par image history save nahi hogi
    };

    // Valid 6-digit hex color diya ho (jaise 'ffffff') tabhi bg_color bhejein; warna transparent PNG aayega
    const cleanHex = String(bgColor || '').replace(/^#/, '').trim();
    if (/^[0-9a-fA-F]{6}$/.test(cleanHex)) {
      payload.bg_color = cleanHex;
    }

    const callBgClear = () =>
      fetch(BGCLEAR_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'image/png',
        },
        body: JSON.stringify(payload),
      });

    let bgRes = await callBgClear();

    // Agar GPU busy (503) aaye to Retry-After ke baad 1 baar auto-retry
    if (bgRes.status === 503) {
      const retrySec = Math.min(Math.max(Number(bgRes.headers.get('retry-after')) || 2, 1), 5);
      await new Promise((resolve) => setTimeout(resolve, retrySec * 1000));
      bgRes = await callBgClear();
    }

    if (!bgRes.ok) {
      const errText = await bgRes.text().catch(() => '');
      console.error('BGClear API Error:', bgRes.status, errText);

      if (bgRes.status === 401 || bgRes.status === 403) {
        return res.status(bgRes.status).json({
          success: false,
          error: 'BGClear API key invalid ya revoked hai. Render me key verify karein.',
        });
      }
      if (bgRes.status === 429) {
        return res.status(429).json({
          success: false,
          error: 'Too many requests right now (rate limit). 10 seconds baad try karein.',
        });
      }
      return res.status(bgRes.status).json({
        success: false,
        error: 'Background remove nahi ho paya. Dobara try karein.',
      });
    }

    const arrayBuffer = await bgRes.arrayBuffer();
    const imgBuffer = Buffer.from(arrayBuffer);
    const creditsCharged = bgRes.headers.get('x-credits-charged') || '0';

    // Mobile App (React Native) ke liye JSON base64 response
    if (req.query.response === 'json') {
      return res.status(200).json({
        success: true,
        imageBase64: `data:image/png;base64,${imgBuffer.toString('base64')}`,
        creditsCharged,
      });
    }

    // Website ke liye direct binary PNG response
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Credits-Charged', creditsCharged);
    return res.status(200).send(imgBuffer);
  } catch (err) {
    console.error('Remove-BG Server Error:', err);
    return res.status(500).json({
      success: false,
      error: 'Server error while removing background.',
    });
  }
});

module.exports = router;