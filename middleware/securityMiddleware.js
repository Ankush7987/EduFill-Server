'use strict';

const rateLimit = require('express-rate-limit');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively strips MongoDB $-operators and prototype-pollution keys from
 * parsed JSON bodies, route params, and query objects.
 */
function sanitizeObjectDeep(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeObjectDeep(item, depth + 1));
  }

  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    const key = String(k);
    if (key.startsWith('$') || FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    clean[key] = sanitizeObjectDeep(v, depth + 1);
  }
  return clean;
}

/**
 * Express middleware that neutralizes NoSQL operator injection and prototype
 * pollution in req.body, req.params, and req.query.
 */
function sanitizeRequestInputs(req, _res, next) {
  if (req.originalUrl && req.originalUrl.startsWith('/api/payments/webhook')) {
    return next();
  }

  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    req.body = sanitizeObjectDeep(req.body);
  }

  if (req.params && typeof req.params === 'object') {
    for (const [k, v] of Object.entries(req.params)) {
      if (typeof v !== 'string') {
        req.params[k] = String(v ?? '');
      }
    }
  }

  if (req.query && typeof req.query === 'object') {
    const cleanQuery = {};
    for (const [k, v] of Object.entries(req.query)) {
      if (k.startsWith('$') || FORBIDDEN_KEYS.has(k)) {
        continue;
      }
      if (v !== null && typeof v === 'object') {
        // Prevent HTTP parameter pollution TypeErrors on .trim() / .toLowerCase()
        if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'string') {
          cleanQuery[k] = v[0];
        }
        continue;
      }
      cleanQuery[k] = v;
    }
    // Express 5 defines req.query as a getter; shadow it cleanly on this req instance
    Object.defineProperty(req, 'query', {
      value: cleanQuery,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }

  return next();
}

/**
 * Bounded LRU-like TTL cache to prevent memory exhaustion via cache-flood queries.
 */
class BoundedTtlCache {
  constructor({ ttlMs = 60_000, maxEntries = 300 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.exp) {
      this.store.delete(key);
      return null;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.val;
  }

  set(key, val) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.store.delete(this.store.keys().next().value);
    }
    this.store.set(key, { val, exp: Date.now() + this.ttlMs });
    return val;
  }

  clear() {
    this.store.clear();
  }
}

/**
 * Backpressure / overload shedding guard:
 * Rejects excess concurrent requests cleanly with HTTP 503 before parsing heavy
 * bodies or queueing DB queries, keeping the server alive under request floods.
 */
function createInflightGuard({
  maxInflight = Number(process.env.MAX_INFLIGHT_REQUESTS || 250),
  maxEventLoopLagMs = Number(process.env.MAX_EVENT_LOOP_LAG_MS || 1500),
} = {}) {
  let inflight = 0;
  let lagMonitor = null;
  try {
    lagMonitor = monitorEventLoopDelay({ resolution: 20 });
    lagMonitor.enable();
  } catch (_) {
    lagMonitor = null;
  }

  return (req, res, next) => {
    if (
      req.method === 'OPTIONS' ||
      req.path === '/health' ||
      req.path === '/api/health' ||
      (req.path && req.path.endsWith('/stream'))
    ) {
      return next();
    }

    const lagMs = lagMonitor ? lagMonitor.mean / 1e6 : 0;
    if (inflight >= maxInflight || (lagMonitor && lagMs > maxEventLoopLagMs)) {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({
        success: false,
        message: 'Server is busy handling high traffic. Please retry in a few seconds.',
      });
    }

    inflight += 1;
    let decremented = false;
    const release = () => {
      if (!decremented) {
        decremented = true;
        inflight = Math.max(0, inflight - 1);
      }
    };
    res.on('finish', release);
    res.on('close', release);
    return next();
  };
}

// Short-window burst limiter (stops rapid concurrent flood bursts per IP while allowing shared Wi-Fi)
const burstLimiter = rateLimit({
  windowMs: 10_000,
  max: Number(process.env.BURST_RATE_LIMIT_MAX || 120),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    req.method === 'OPTIONS' ||
    req.path === '/health' ||
    req.path === '/api/health' ||
    (req.path && req.path.endsWith('/stream')),
  message: {
    success: false,
    message: 'Too many requests in a short burst. Please slow down and try again.',
  },
});

// Global API window limiter
const globalApiLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.API_RATE_LIMIT_MAX || 1200),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || (req.path && req.path.endsWith('/stream')),
  message: {
    success: false,
    error: 'Too many requests. Please try again after 15 minutes.',
    message: 'Too many requests. Please try again after 15 minutes.',
  },
});

// Admin endpoints rate limiter
const adminRouteLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.ADMIN_RATE_LIMIT_MAX || 180),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS',
  message: {
    success: false,
    message: 'Too many administrative requests. Please wait a few minutes.',
  },
});

// Strict brute-force lockout on failed admin authentication attempts (401/403)
const adminAuthFailureLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.ADMIN_AUTH_FAIL_MAX || 15),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || process.env.NODE_ENV === 'test',
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401 && res.statusCode !== 403,
  message: {
    success: false,
    message: 'Too many unauthorized admin access attempts. Temporarily blocked for 15 minutes.',
  },
});

// Public DB/compute heavy endpoints (college predictor, sitemap, mock tests)
const publicHeavyLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.PUBLIC_HEAVY_RATE_LIMIT || 180),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS',
  message: {
    success: false,
    message: 'Too many requests. Please wait a minute and try again.',
  },
});

// Authenticated student write operations (live requests, slot bookings)
const studentWriteLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: Number(process.env.STUDENT_WRITE_RATE_LIMIT || 30),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || process.env.NODE_ENV === 'test',
  message: {
    success: false,
    message: 'Too many booking/request attempts. Please wait a few minutes.',
  },
});

module.exports = {
  BoundedTtlCache,
  sanitizeObjectDeep,
  sanitizeRequestInputs,
  createInflightGuard,
  burstLimiter,
  globalApiLimiter,
  adminRouteLimiter,
  adminAuthFailureLimiter,
  publicHeavyLimiter,
  studentWriteLimiter,
};
