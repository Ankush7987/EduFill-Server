'use strict';

// ─────────────────────────────────────────────
// CORE IMPORTS
// ─────────────────────────────────────────────
const express     = require('express');
const cors        = require('cors');
const admin       = require('firebase-admin');
const mongoose    = require('mongoose');
const compression = require('compression');
const helmet      = require('helmet');
const https       = require('https');
const http        = require('http');
const path        = require('path');
require('dotenv').config();

const {
  sanitizeRequestInputs,
  createInflightGuard,
  burstLimiter,
  globalApiLimiter,
  adminAuthFailureLimiter,
  publicHeavyLimiter,
} = require('./middleware/securityMiddleware');

const Blog        = require('./models/Blog');
const Exam        = require('./models/Exam');
const ExamResult  = require('./models/ExamResult');
const { startLiveOfferTimeoutJob } = require('./jobs/liveOfferTimeoutJob');
const { startFirestoreLiveBridge } = require('./jobs/firestoreLiveBridge');
const { startChatMediaCleanupJob } = require('./jobs/chatMediaCleanupJob');

// ─────────────────────────────────────────────
// ENVIRONMENT CONFIG
// ─────────────────────────────────────────────
const NODE_ENV   = process.env.NODE_ENV || 'development';
const IS_PROD    = NODE_ENV === 'production';
const PORT       = Number(process.env.PORT) || 5000;
const SITE_URL   = (process.env.SITE_URL || 'https://edufills.com').replace(/\/$/, '');
const SERVER_URL = process.env.SERVER_URL || '';

// ─────────────────────────────────────────────
// IN-PROCESS TTL CACHE
// ─────────────────────────────────────────────
class TTLCache {
  constructor(ttlMs = 60_000) {
    this.store = new Map();
    this.ttl   = ttlMs;
  }
  get(key) {
    const e = this.store.get(key);
    if (!e) return null;
    if (Date.now() > e.exp) { this.store.delete(key); return null; }
    return e.val;
  }
  set(key, val) {
    this.store.set(key, { val, exp: Date.now() + this.ttl });
    return val;
  }
  del(key) { this.store.delete(key); }
  prune() {
    const now = Date.now();
    for (const [k, v] of this.store) if (now > v.exp) this.store.delete(k);
  }
}

const sitemapCache  = new TTLCache(60 * 60_000);

setInterval(() => {
  sitemapCache.prune();
}, 30 * 60_000).unref?.();

// ─────────────────────────────────────────────
// PURE UTILITY FUNCTIONS
// ─────────────────────────────────────────────
const sanitizeString = (value, maxLength = 500) =>
  String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);

const normalizeOrigin = (origin) =>
  String(origin || '').trim().replace(/\/$/, '');

const splitEnvList = (value) =>
  String(value || '')
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);

const escapeXml = (value) =>
  String(value || '')
    .replace(/&/g,  '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;')
    .replace(/'/g,  '&apos;');

const safeDate = (value, fallback = new Date()) => {
  const d = value ? new Date(value) : fallback;
  return Number.isNaN(d.getTime())
    ? fallback.toISOString().split('T')[0]
    : d.toISOString().split('T')[0];
};

// ─────────────────────────────────────────────
// SEO — SITEMAP HELPER
// ─────────────────────────────────────────────
const slugifySitemap = (value = '') =>
  String(value || '')
    .toLowerCase()
    .trim()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '');

const buildSitemapXml = ({ blogs = [], exams = [], results = [], mockTests = [] }) => {
  const today = new Date().toISOString().split('T')[0];

  const staticUrls = [
    { loc: '/',                     priority: '1.0',  changefreq: 'daily'   },
    { loc: '/exams',                priority: '0.95', changefreq: 'daily'   },
    { loc: '/results',              priority: '0.95', changefreq: 'daily'   },
    { loc: '/blogs',                priority: '0.95', changefreq: 'daily'   },
    { loc: '/college-predictor',    priority: '0.9',  changefreq: 'daily'   },
    { loc: '/mock-test',            priority: '0.9',  changefreq: 'daily'   },
    { loc: '/offline-camp',         priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/book-slot',            priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/live-connect',         priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/campus-drive',         priority: '0.85', changefreq: 'weekly'  },
    { loc: '/apply/neet',           priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/apply/jee',            priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/apply/cuet',           priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/apply/govt-college',   priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/tools',                priority: '0.9',  changefreq: 'weekly'  },
    { loc: '/tools/photo-date',     priority: '0.85', changefreq: 'weekly'  },
    { loc: '/tools/resizer',        priority: '0.85', changefreq: 'weekly'  },
    { loc: '/tools/pdf-maker',      priority: '0.85', changefreq: 'weekly'  },
    { loc: '/tools/pdf-compressor', priority: '0.85', changefreq: 'weekly'  },
    { loc: '/about',                priority: '0.8',  changefreq: 'monthly' },
    { loc: '/contact',              priority: '0.8',  changefreq: 'monthly' },
    { loc: '/feedback',             priority: '0.6',  changefreq: 'monthly' },
    { loc: '/privacy-policy',       priority: '0.5',  changefreq: 'yearly'  },
    { loc: '/terms-and-conditions', priority: '0.5',  changefreq: 'yearly'  },
    { loc: '/refund-policy',        priority: '0.5',  changefreq: 'yearly'  },
    { loc: '/disclaimer',           priority: '0.5',  changefreq: 'yearly'  },
  ];

  const staticPart = staticUrls.map((link) => [
    '  <url>',
    `    <loc>${escapeXml(`${SITE_URL}${link.loc}`)}</loc>`,
    `    <lastmod>${today}</lastmod>`,
    `    <changefreq>${link.changefreq}</changefreq>`,
    `    <priority>${link.priority}</priority>`,
    '  </url>',
  ].join('\n')).join('\n');

  const blogPart = blogs
    .filter((b) => b.slug && b.noIndex !== true)
    .map((b) => {
      const hasCover = b.coverImage && /^https?:\/\//i.test(b.coverImage);
      return [
        '  <url>',
        `    <loc>${escapeXml(`${SITE_URL}/blog/${b.slug}`)}</loc>`,
        `    <lastmod>${safeDate(b.updatedAt || b.publishedAt)}</lastmod>`,
        '    <changefreq>weekly</changefreq>',
        '    <priority>0.85</priority>',
        ...(hasCover
          ? [
              '    <image:image>',
              `      <image:loc>${escapeXml(b.coverImage)}</image:loc>`,
              ...(b.title ? [`      <image:title>${escapeXml(b.title)}</image:title>`] : []),
              '    </image:image>',
            ]
          : []),
        '  </url>',
      ].join('\n');
    }).join('\n');

  const examPart = exams
    .filter((e) => !String(e.robots || '').toLowerCase().includes('noindex'))
    .map((e) => {
      const slug = e.slug || slugifySitemap(e.seoTitle || e.title) || String(e._id || '');
      if (!slug) return '';
      return [
        '  <url>',
        `    <loc>${escapeXml(`${SITE_URL}/exam/${slug}`)}</loc>`,
        `    <lastmod>${safeDate(e.updatedAt || e.postDate)}</lastmod>`,
        '    <changefreq>daily</changefreq>',
        '    <priority>0.9</priority>',
        '  </url>',
      ].join('\n');
    }).filter(Boolean).join('\n');

  const resultPart = results
    .filter((r) => r.slug && r.isPublished && !r.isArchived)
    .map((r) => [
      '  <url>',
      `    <loc>${escapeXml(`${SITE_URL}/results/${r.slug}`)}</loc>`,
      `    <lastmod>${safeDate(r.updatedAt || r.resultDate)}</lastmod>`,
      '    <changefreq>daily</changefreq>',
      '    <priority>0.9</priority>',
      '  </url>',
    ].join('\n')).join('\n');

  const mockTestPart = mockTests
    .map((m) => {
      const slug = slugifySitemap(m.slug || m.title);
      if (!slug) return '';
      return [
        '  <url>',
        `    <loc>${escapeXml(`${SITE_URL}/mock-test/${slug}`)}</loc>`,
        `    <lastmod>${safeDate(m.updatedAt || m.createdAt)}</lastmod>`,
        '    <changefreq>weekly</changefreq>',
        '    <priority>0.85</priority>',
        '  </url>',
      ].join('\n');
    }).filter(Boolean).join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"',
    '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    staticPart,
    examPart,
    resultPart,
    blogPart,
    mockTestPart,
    '</urlset>',
  ].filter(Boolean).join('\n');
};

// ─────────────────────────────────────────────
// FIREBASE (SUPPORTS ALL 3 ENV FORMATS)
// ─────────────────────────────────────────────
const getFirebaseServiceAccount = () => {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      if (parsed.private_key) {
        parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      }
      return parsed;
    }

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      return require(path.resolve(process.env.GOOGLE_APPLICATION_CREDENTIALS));
    }

    if (
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      return {
        project_id:   process.env.FIREBASE_PROJECT_ID.trim(),
        client_email: process.env.FIREBASE_CLIENT_EMAIL.trim(),
        private_key:  process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      };
    }
  } catch (err) {
    console.error('Firebase credential parse error:', err.message);
  }
  return null;
};

const initFirebase = async () => {
  const serviceAccount = getFirebaseServiceAccount();
  if (!serviceAccount) {
    console.warn('⚠️ Firebase: no credentials found — skipping init.');
    return null;
  }
  try {
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    const db = admin.firestore();
    await db.collection('_health').limit(1).get().catch(() => {});
    console.log('✅ Firebase Admin connected');
    return db;
  } catch (err) {
    console.error('❌ Firebase init error:', err.message);
    return null;
  }
};

// ─────────────────────────────────────────────
// MONGODB
// ─────────────────────────────────────────────
mongoose.set('strictQuery', false);

let isConnectingMongo = false;
let mongoRetryTimer = null;
let isShuttingDown = false;

const scheduleMongoReconnect = (delayMs = 5000) => {
  if (isShuttingDown || mongoRetryTimer || isConnectingMongo) return;
  if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) return;

  mongoRetryTimer = setTimeout(() => {
    mongoRetryTimer = null;
    connectMongoDB().catch((e) => console.error('MongoDB retry failed:', e.message));
  }, delayMs);
  mongoRetryTimer.unref?.();
};

const connectMongoDB = async () => {
  const mongoUri = String(process.env.MONGO_URI || '').trim();
  if (!mongoUri) {
    console.error('MONGO_URI is missing.');
    return;
  }

  if (isConnectingMongo || mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
    return;
  }

  if (mongoRetryTimer) {
    clearTimeout(mongoRetryTimer);
    mongoRetryTimer = null;
  }

  isConnectingMongo = true;

  const options = {
    serverSelectionTimeoutMS: 20000,
    socketTimeoutMS:          45000,
    connectTimeoutMS:         15000,
    maxPoolSize:              15,
    minPoolSize:              1,
    maxIdleTimeMS:            300000,
    heartbeatFrequencyMS:     10000,
    retryWrites:              true,
    retryReads:               true,
    family:                   4,
  };

  try {
    await mongoose.connect(mongoUri, options);
    console.log('✅ MongoDB Atlas connected successfully');
  } catch (error) {
    console.error('❌ MongoDB initial connection error:', error.message);
    scheduleMongoReconnect(5000);
  } finally {
    isConnectingMongo = false;
  }
};

mongoose.connection.on('disconnected', () => {
  console.warn('⚠️ MongoDB disconnected! Scheduling reconnect...');
  scheduleMongoReconnect(5000);
});

mongoose.connection.on('reconnected', () => {
  console.log('✅ MongoDB reconnected successfully!');
});

mongoose.connection.on('error', (err) => {
  console.error('❌ MongoDB runtime error:', err.message);
});

// ─────────────────────────────────────────────
// EXPRESS APP
// ─────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);

// Slowloris & connection-flood socket hardening
server.requestTimeout      = Number(process.env.SERVER_REQUEST_TIMEOUT_MS || 30_000);
server.headersTimeout      = Number(process.env.SERVER_HEADERS_TIMEOUT_MS || 15_000);
server.keepAliveTimeout    = Number(process.env.SERVER_KEEPALIVE_TIMEOUT_MS || 65_000);
server.maxRequestsPerSocket = Number(process.env.SERVER_MAX_REQ_PER_SOCKET || 100);

app.disable('x-powered-by');
// Render (1 hop) + Cloudflare Orange-Cloud proxy (2nd hop) requires 2 proxy hops
// so req.ip resolves the real student IP instead of sharing one Cloudflare edge IP bucket.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 2));

// Backpressure / concurrency guard before body parsing or DB work
app.use(createInflightGuard());

// ── CORS (Mounted FIRST so OPTIONS preflight never fails or redirects) ────────
const defaultAllowedOrigins = [
  'https://edufills.com',
  'https://www.edufills.com',
  'https://api.edufills.com',
  'https://aapki-website.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

const allowedOrigins = Array.from(new Set([
  ...defaultAllowedOrigins.map(normalizeOrigin),
  ...splitEnvList(process.env.CLIENT_ORIGIN),
  ...splitEnvList(process.env.FRONTEND_URL),
  ...splitEnvList(process.env.ALLOWED_ORIGINS),
]));

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  const o = normalizeOrigin(origin);
  if (allowedOrigins.includes(o)) return true;
  if (
    (!IS_PROD || process.env.ALLOW_LOCALHOST_CORS === 'true') &&
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/i.test(o)
  ) return true;
  if (
    process.env.ALLOW_VERCEL_PREVIEWS === 'true' &&
    /^https:\/\/(aapki-website|edufill[a-z0-9-]*)(-[a-z0-9-]+)?\.vercel\.app$/i.test(o)
  ) return true;
  return false;
};

const corsOptions = {
  origin(origin, cb) {
    if (isAllowedOrigin(origin)) return cb(null, true);
    if (!IS_PROD) console.warn('CORS blocked origin:', origin);
    const err = new Error('Blocked by Edufills CORS policy');
    err.status = 403;
    return cb(err);
  },
  credentials:          true,
  methods:              ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders:       [
    'Content-Type', 'Authorization', 'Cache-Control', 'Pragma',
    'x-user-id', 'x-user-email', 'x-user-phone',
    'x-agent-id', 'x-agent-name', 'x-requested-with',
  ],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// ── Helmet ────────────────────────────────────────────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: IS_PROD
      ? {
          directives: {
            defaultSrc:  ["'self'"],
            scriptSrc:   ["'self'"],
            styleSrc:    ["'self'", "'unsafe-inline'"],
            imgSrc:      ["'self'", 'data:', 'https:'],
            connectSrc:  ["'self'", 'https://*.firebaseio.com', 'wss:'],
            fontSrc:     ["'self'", 'https://fonts.gstatic.com'],
            objectSrc:   ["'none'"],
            upgradeInsecureRequests: [],
          },
        }
      : false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  })
);

// ── SEO: Canonical redirect — skip OPTIONS & /api/ routes ─────────────────────
app.use((req, res, next) => {
  if (
    req.method === 'GET' &&
    !req.path.startsWith('/api/') &&
    req.path.length > 1 &&
    req.path.endsWith('/')
  ) {
    const query = req.url.slice(req.path.length);
    return res.redirect(301, req.path.slice(0, -1) + query);
  }
  next();
});

// ── Razorpay Webhook (MUST receive raw Buffer BEFORE express.json()) ────────────
app.post(
  '/api/payments/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  (req, res, next) => {
    const { webhookHandler } = require('./routes/paymentRoutes');
    const handlers = Array.isArray(webhookHandler) ? webhookHandler : [webhookHandler];
    let idx = 0;
    const step = (err) => {
      if (err) return next(err);
      const fn = handlers[idx++];
      if (!fn) return next();
      return fn(req, res, step);
    };
    return step();
  }
);

// ── Body parsers (tight global 512kb default; larger limits only where required) ─
app.use('/api/remove-bg', express.json({ limit: process.env.REMOVE_BG_BODY_LIMIT || '10mb' }));
app.use(['/api/blogs', '/api/exams', '/api/colleges', '/api/form-chat'], express.json({ limit: '2mb' }));
app.use(
  express.json({
    limit: process.env.JSON_BODY_LIMIT || '512kb',
    verify: (req, _res, buf) => {
      if (req.originalUrl && req.originalUrl.startsWith('/api/payments/webhook')) {
        req.rawBody = buf;
      }
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: process.env.URLENCODED_BODY_LIMIT || '512kb' }));
app.use(sanitizeRequestInputs);

// ── Compression ───────────────────────────────────────────────────────────────
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (
      String(req.headers.accept || '').includes('text/event-stream') ||
      (req.path && req.path.endsWith('/stream'))
    ) {
      return false;
    }
    return compression.filter(req, res);
  },
}));

// ── Multi-tier Rate Limiters (Burst + Window + Brute-force protection) ────────
app.use(burstLimiter);
app.use('/api/', globalApiLimiter);
app.use(['/api/payments/admin', '/api/payments/dashboard'], adminAuthFailureLimiter);
app.use(['/api/colleges/predict', '/api/colleges/dropdown'], publicHeavyLimiter);

app.locals.invalidateSitemap = () => sitemapCache.del('sitemap');

// ─────────────────────────────────────────────
// LAZY ROUTE LOADER (WITH CLEAR ERROR LOGGING)
// ─────────────────────────────────────────────
const lazyRoute = (routePath) => {
  let router = null;
  return (req, res, next) => {
    try {
      if (!router) router = require(routePath);
      return router(req, res, next);
    } catch (err) {
      console.error(`❌ Failed to load route "${routePath}":`, err.message);
      return next(err);
    }
  };
};

// ─────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).send('Edufills Backend is Secure, Live & Optimized!');
});

app.get('/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).json({
    status:   'ok',
    service:  'edufill-backend',
    env:      NODE_ENV,
    mongo:    mongoose.connection.readyState,
    firebase: Boolean(app.locals.firestore || admin.apps.length),
    time:     new Date().toISOString(),
  });
});

app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.status(200).json({
    status:   'ok',
    service:  'edufill-api',
    firebase: Boolean(app.locals.firestore || admin.apps.length),
    time:     new Date().toISOString(),
  });
});

// ── API routes (lazy-loaded) ──────────────────
// Prevent raw JSON endpoints from appearing in SERPs while still permitting XHR rendering
app.use('/api', (_req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});
app.use('/api/colleges',      lazyRoute('./routes/collegeRoutes'));
app.use('/api/blogs',         lazyRoute('./routes/blogRoutes'));
app.use('/api/exams',         lazyRoute('./routes/examRoutes'));
app.use('/api/results',       (req, res, next) => require('./routes/resultRoutes').publicRouter(req, res, next));
app.use('/api/admin/results', (req, res, next) => require('./routes/resultRoutes').adminRouter(req, res, next));
app.use('/api/profile',       lazyRoute('./routes/profileRoutes'));
app.use('/api/auth',          lazyRoute('./routes/authCheckRoutes'));
app.use('/api/live',          lazyRoute('./routes/liveConnectRoutes'));
app.use('/api/form-chat',     lazyRoute('./routes/formChatRoutes'));
app.use('/api/notifications', lazyRoute('./routes/notificationRoutes'));
app.use('/api/remove-bg',     lazyRoute('./routes/bgRemoveRoutes'));
app.use('/api/chat',          lazyRoute('./routes/chatRoutes'));
app.use('/api/payments',      lazyRoute('./routes/paymentRoutes'));
app.use('/api/tools-subscription', lazyRoute('./routes/toolsSubscriptionRoutes'));
app.use('/api/mock-tests',    lazyRoute('./routes/mockTestRoutes'));

// ── Sitemap ───────────────────────────────────────────────────────────────────
app.get('/sitemap.xml', publicHeavyLimiter, async (req, res) => {
  res.setHeader('Content-Type',  'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  res.setHeader('X-Robots-Tag',  'noindex');

  const CACHE_KEY = 'sitemap';
  const cached    = sitemapCache.get(CACHE_KEY);
  if (cached) return res.status(200).send(cached);

  try {
    const dbFirestore = app.locals.firestore;

    const [blogsRes, examsRes, resultsRes, mockTestsRes] = await Promise.allSettled([
      Blog.find({ status: 'Published', noIndex: { $ne: true } })
        .select('slug title coverImage updatedAt publishedAt noIndex')
        .sort({ updatedAt: -1 })
        .lean(),
      Exam.find({ status: { $ne: 'Expired' }, isPublished: { $ne: false } })
        .select('slug title seoTitle updatedAt postDate robots')
        .sort({ updatedAt: -1 })
        .lean(),
      ExamResult.find({ isPublished: true, isArchived: { $ne: true } })
        .select('slug updatedAt resultDate isPublished isArchived')
        .sort({ updatedAt: -1 })
        .lean(),
      dbFirestore
        ? dbFirestore.collection('MockTests').where('status', '==', 'active').get()
        : Promise.resolve(null),
    ]);

    const blogs = blogsRes.status === 'fulfilled' ? blogsRes.value : [];
    const exams = examsRes.status === 'fulfilled' ? examsRes.value : [];
    const results = resultsRes.status === 'fulfilled' ? resultsRes.value : [];
    const mockTests = [];

    if (mockTestsRes.status === 'fulfilled' && mockTestsRes.value) {
      mockTestsRes.value.forEach((docSnap) => {
        const data = docSnap.data() || {};
        if (data.title || data.slug) {
          mockTests.push({
            slug: data.slug || '',
            title: data.title || '',
            updatedAt: data.updatedAt?.toDate?.() || data.createdAt?.toDate?.() || null,
          });
        }
      });
    }

    const xml = buildSitemapXml({ blogs, exams, results, mockTests });
    sitemapCache.set(CACHE_KEY, xml);
    res.status(200).send(xml);
  } catch (err) {
    console.error('Sitemap error:', err.message);
    const stale = sitemapCache.get(CACHE_KEY);
    if (stale) return res.status(200).send(stale);
    res.status(500).send('Error generating sitemap');
  }
});

// ── robots.txt ────────────────────────────────────────────────────────────────
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type',  'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.status(200).send(
    [
      'User-agent: *',
      'Allow: /',
      '# Allow public read-only catalog APIs needed by Googlebot/AI JS rendering',
      'Allow: /api/exams',
      'Allow: /api/results',
      'Allow: /api/blogs',
      'Allow: /api/mock-tests',
      'Allow: /api/colleges',
      'Disallow: /api/admin',
      'Disallow: /api/exams/admin',
      'Disallow: /api/',
      '',
      'User-agent: OAI-SearchBot',
      'Allow: /',
      'Allow: /api/exams',
      'Allow: /api/results',
      'Allow: /api/blogs',
      'Allow: /api/mock-tests',
      'Allow: /api/colleges',
      'Disallow: /api/',
      'User-agent: GPTBot',
      'Allow: /',
      'Allow: /api/exams',
      'Allow: /api/results',
      'Allow: /api/blogs',
      'Allow: /api/mock-tests',
      'Allow: /api/colleges',
      'Disallow: /api/',
      'User-agent: ClaudeBot',
      'Allow: /',
      'Allow: /api/exams',
      'Allow: /api/results',
      'Allow: /api/blogs',
      'Allow: /api/mock-tests',
      'Allow: /api/colleges',
      'Disallow: /api/',
      'User-agent: PerplexityBot',
      'Allow: /',
      'Allow: /api/exams',
      'Allow: /api/results',
      'Allow: /api/blogs',
      'Allow: /api/mock-tests',
      'Allow: /api/colleges',
      'Disallow: /api/',
      'User-agent: Google-Extended',
      'Allow: /',
      '',
      `Sitemap: ${SITE_URL}/sitemap.xml`,
    ].join('\n')
  );
});

// ── 404 handler ───────────────────────────────
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'API route not found' });
});

// ── Global error handler ──────────────────────
app.use((err, req, res, _next) => {
  const statusCode = err.status || err.statusCode || 500;
  if (!IS_PROD) console.error('Global error:', err);
  res.status(statusCode).json({
    success: false,
    message: statusCode === 500 ? 'Internal server error' : err.message,
  });
});

// ─────────────────────────────────────────────
// ANTI-SLEEP SELF-PING (Render Free Plan keep-alive)
// ─────────────────────────────────────────────
const PING_INTERVAL_MS = 5 * 60_000;

const pingServer = (url, retries = 3) => {
  const mod = url.startsWith('https') ? https : http;
  const req = mod.get(`${url}/health`, (res) => {
    res.resume();
    if (!IS_PROD) console.log(`[Ping] ${res.statusCode} at ${new Date().toISOString()}`);
  });
  req.setTimeout(10_000, () => {
    req.destroy();
    if (retries > 0) setTimeout(() => pingServer(url, retries - 1), 5000);
  });
  req.on('error', (err) => {
    console.warn(`[Ping] Failed: ${err.message}`);
    if (retries > 0) setTimeout(() => pingServer(url, retries - 1), 5000);
  });
};

const startAntiSleep = () => {
  if (!SERVER_URL || !IS_PROD) return;
  pingServer(SERVER_URL);
  const timer = setInterval(() => pingServer(SERVER_URL), PING_INTERVAL_MS);
  timer.unref?.();
  console.log(`Anti-sleep ping active: ${SERVER_URL} every ${PING_INTERVAL_MS / 60_000} min`);
};

// ─────────────────────────────────────────────
// SERVER STARTUP
// ─────────────────────────────────────────────
const startServer = async () => {
  try {
    const [, db] = await Promise.all([
      connectMongoDB(),
      initFirebase(),
    ]);

    app.locals.firestore = db;

    server.listen(PORT, () => {
      console.log(`🚀 Server running on port ${PORT} in ${NODE_ENV} mode`);

      setImmediate(() => {
        try { startLiveOfferTimeoutJob(); }
        catch (e) { console.error('Live offer job failed:', e.message); }

        try { startFirestoreLiveBridge(); }
        catch (e) { console.error('Firestore bridge failed:', e.message); }

        try { startChatMediaCleanupJob(); }
        catch (e) { console.error('Chat media cleanup job failed:', e.message); }

        startAntiSleep();
      });
    });
  } catch (err) {
    console.error('Fatal startup error:', err);
    process.exit(1);
  }
};

startServer();

// ─────────────────────────────────────────────
// GRACEFUL SHUTDOWN
// ─────────────────────────────────────────────
const gracefulShutdown = async (signal) => {
  isShuttingDown = true;
  if (mongoRetryTimer) {
    clearTimeout(mongoRetryTimer);
    mongoRetryTimer = null;
  }
  console.log(`${signal} received — shutting down Edufills backend...`);
  server.close(async () => {
    try {
      await mongoose.connection.close(false);
      console.log('MongoDB connection closed');
    } catch (e) {
      console.error('MongoDB close error:', e.message);
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref?.();
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  process.exit(1);
});