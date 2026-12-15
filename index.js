'use strict';

// ─────────────────────────────────────────────
// CORE IMPORTS
// ─────────────────────────────────────────────
const express     = require('express');
const cors        = require('cors');
const admin       = require('firebase-admin');
const mongoose    = require('mongoose');
const compression = require('compression');
const rateLimit   = require('express-rate-limit');
const helmet      = require('helmet');
const https       = require('https');
const http        = require('http');
const path        = require('path');
const { Server }  = require('socket.io');
require('dotenv').config();

const Blog        = require('./models/Blog');
const Exam        = require('./models/Exam');
const ExamResult  = require('./models/ExamResult');
const LiveChat    = require('./models/LiveChat');
const LiveRequest = require('./models/LiveRequest');
const LiveAgent   = require('./models/LiveAgent');
const { isAdmin } = require('./middleware/firebaseAuth');
const { setLiveIO }                = require('./services/liveSocketHub');
const { startLiveOfferTimeoutJob } = require('./jobs/liveOfferTimeoutJob');
const { startFirestoreLiveBridge } = require('./jobs/firestoreLiveBridge');

// ─────────────────────────────────────────────
// ENVIRONMENT CONFIG
// ─────────────────────────────────────────────
const NODE_ENV   = process.env.NODE_ENV || 'development';
const IS_PROD    = NODE_ENV === 'production';
const PORT       = Number(process.env.PORT) || 5000;
const SITE_URL   = (process.env.SITE_URL || 'https://edufills.com').replace(/\/$/, '');
const SERVER_URL = process.env.SERVER_URL || '';

const MAX_SOCKET_MESSAGE_LENGTH   = Number(process.env.MAX_SOCKET_MESSAGE_LENGTH   || 2000);
const MAX_SOCKET_HISTORY_MESSAGES = Number(process.env.MAX_SOCKET_HISTORY_MESSAGES || 200);
const INITIAL_HISTORY_SIZE        = 30;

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

const roomMetaCache = new TTLCache(10 * 60_000);
const sitemapCache  = new TTLCache(60 * 60_000);

setInterval(() => {
  roomMetaCache.prune();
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

const normalizeSenderType = (value) => {
  const t = sanitizeString(value, 30).toLowerCase();
  if (['agent', 'expert', 'employee', 'staff'].includes(t)) return 'agent';
  if (['admin', 'administrator'].includes(t))                return 'admin';
  if (['system', 'bot'].includes(t))                         return 'system';
  return 'student';
};

const normalizeRoomId = (value) => sanitizeString(value, 160);

const resolveRoomId = (data = {}) =>
  normalizeRoomId(
    data.roomId            ||
    data.chatRoomId        ||
    data.requestId         ||
    data.liveRequestId     ||
    data.firebaseRequestId ||
    data.id
  );

const buildSocketMessage = (data = {}) => ({
  senderId:   sanitizeString(data.senderId   || data.userId      || data.studentId   || data.agentId   || data.employeeId || '', 120),
  senderName: sanitizeString(data.senderName || data.name        || data.studentName || data.agentName || '', 80),
  senderType: normalizeSenderType(data.senderType || data.senderRole || data.role || data.type),
  text:       sanitizeString(data.text || data.message || data.content || '', MAX_SOCKET_MESSAGE_LENGTH),
  timestamp:  new Date(),
});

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
    { loc: '/vault',                priority: '0.8',  changefreq: 'weekly'  },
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

app.disable('x-powered-by');
app.set('trust proxy', 1);

// ── CORS (Mounted FIRST so OPTIONS preflight never fails or redirects) ────────
const defaultAllowedOrigins = [
  'https://edufills.com',
  'https://www.edufills.com',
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
  if (/^http:\/\/(localhost|127\.0\.0\.1):\d+$/i.test(o)) return true;
  if (
    process.env.ALLOW_VERCEL_PREVIEWS !== 'false' &&
    /^https:\/\/([a-z0-9-]+\.)?vercel\.app$/i.test(o)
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
    'Content-Type', 'Authorization',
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

// ── Body parsers ──────────────────────────────────────────────────────────────
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '10mb' }));
app.use(express.urlencoded({ extended: true, limit: process.env.URLENCODED_BODY_LIMIT || '2mb' }));

// ── Compression ───────────────────────────────────────────────────────────────
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers.accept === 'text/event-stream') return false;
    return compression.filter(req, res);
  },
}));

// ── Rate limiter ──────────────────────────────────────────────────────────────
const limiter = rateLimit({
  windowMs:        15 * 60_000,
  max:             Number(process.env.API_RATE_LIMIT_MAX || 500),
  standardHeaders: true,
  legacyHeaders:   false,
  skip:            (req) => req.method === 'OPTIONS',
  message: { error: 'Too many requests. Please try again after 15 minutes.' },
});
app.use('/api/', limiter);

// ─────────────────────────────────────────────
// SOCKET.IO
// ─────────────────────────────────────────────
const io = new Server(server, {
  cors:              corsOptions,
  maxHttpBufferSize: Number(process.env.SOCKET_MAX_HTTP_BUFFER_SIZE || 1e6),
  pingTimeout:       30_000,
  pingInterval:      25_000,
});

setLiveIO(io);
app.set('io', io);
app.locals.io = io;
app.locals.invalidateSitemap = () => sitemapCache.del('sitemap');

// Auth middleware registered BEFORE connection handler
io.use(async (socket, next) => {
  const token = String(socket.handshake.auth?.token || '').trim();
  if (!token || !admin.apps?.length) {
    return next(new Error('Unauthorized socket connection.'));
  }

  try {
    socket.data.auth = await admin.auth().verifyIdToken(token, true);
    socket.data.liveRooms = new Map();
    return next();
  } catch (_) {
    return next(new Error('Unauthorized socket connection.'));
  }
});

// ─────────────────────────────────────────────
// SOCKET HELPERS
// ─────────────────────────────────────────────
const emitMessageToRoom = (roomId, message) => {
  const payload = { ...message, roomId };
  io.to(roomId).emit('receive_message',  payload);
  io.to(roomId).emit('receiveMessage',   payload);
  io.to(roomId).emit('chat:new_message', payload);
  io.to(roomId).emit('live:message',     payload);
};

const emitHistoryToSocket = (socket, messages = [], roomId = '') => {
  const recent  = messages.slice(-INITIAL_HISTORY_SIZE);
  const hasMore = messages.length > INITIAL_HISTORY_SIZE;

  socket.emit('chat_history',      recent);
  socket.emit('chatHistory',       recent);
  socket.emit('messages',          recent);
  socket.emit('live:chat_history', { roomId, messages: recent, hasMore });
};

const getRequestMetaForRoom = async (roomId) => {
  const cached = roomMetaCache.get(roomId);
  if (cached) return cached;

  try {
    const canonical  = roomId.replace(/^(live:|request:|room:|room_)/, '');
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(canonical);

    const query = { $or: [{ firebaseRequestId: canonical }] };
    if (isObjectId) query.$or.push({ _id: canonical });

    const request = await LiveRequest.findOne(query).lean();
    if (!request) return roomMetaCache.set(roomId, {});

    const data = {
      requestId:         String(request._id || ''),
      firebaseRequestId: request.firebaseRequestId || '',
      studentId:         request.firebaseUserId || request.userId || '',
      agentId:           String(request.acceptedAgentId || request.offerAgentId || ''),
      studentName:       request.name || request.studentName || 'Student',
      agentName:         request.acceptedAgentName || request.offerAgentName || 'Expert Agent',
    };
    return roomMetaCache.set(roomId, data);
  } catch (err) {
    if (!IS_PROD) console.warn('Unable to resolve live request meta:', err.message);
    return {};
  }
};

const saveSocketMessage = async (roomId, rawMessage, roomMeta = {}) => {
  const cleanRoomId = normalizeRoomId(roomId);
  const message     = buildSocketMessage(rawMessage);

  if (!cleanRoomId || !message.text) {
    const err = Object.assign(new Error('roomId and message text are required.'), { status: 400 });
    throw err;
  }

  const meta = { ...(await getRequestMetaForRoom(cleanRoomId)), ...roomMeta };

  const update = {
    $set: { updatedAt: new Date(), isClosed: false },
    $setOnInsert: {
      roomId:            cleanRoomId,
      requestId:         meta.requestId         || rawMessage.requestId         || '',
      firebaseRequestId: meta.firebaseRequestId || rawMessage.firebaseRequestId || '',
      studentId:         meta.studentId         || rawMessage.studentId         || '',
      agentId:           meta.agentId           || rawMessage.agentId           || rawMessage.employeeId || '',
      studentName:       sanitizeString(meta.studentName || rawMessage.studentName || 'Student', 80),
      agentName:         sanitizeString(meta.agentName   || rawMessage.agentName   || 'Expert Agent', 80),
      messages:          [],
    },
    $push: {
      messages: {
        $each:  [message],
        $slice: -MAX_SOCKET_HISTORY_MESSAGES,
      },
    },
  };

  await LiveChat.findOneAndUpdate(
    { roomId: cleanRoomId },
    update,
    { upsert: true, runValidators: true, returnDocument: 'after' }
  );

  return message;
};

// ─────────────────────────────────────────────
// SOCKET.IO AUTHORIZATION
// ─────────────────────────────────────────────
const findLiveRequestForSocketRoom = async (roomId) => {
  const canonical = normalizeRoomId(roomId).replace(/^(live:|request:|room:|room_)/, '');
  if (!canonical) return null;
  const query = { $or: [{ firebaseRequestId: canonical }] };
  if (/^[0-9a-fA-F]{24}$/.test(canonical)) query.$or.push({ _id: canonical });
  return LiveRequest.findOne(query).lean();
};

const findSocketAgent = async (identity = {}) => {
  const uid   = String(identity.uid || '');
  const email = String(identity.email || '').toLowerCase();
  if (!uid && !email) return null;
  return LiveAgent.findOne({
    $or: [
      ...(uid   ? [{ firebaseUid: uid }] : []),
      ...(email ? [{ email }]            : []),
    ],
  }).lean();
};

const authorizeSocketRoom = async (socket, roomId) => {
  const cleanRoomId = normalizeRoomId(roomId);
  const request     = await findLiveRequestForSocketRoom(cleanRoomId);
  if (!request) return { ok: false, message: 'Live request not found.' };

  const identity = socket.data.auth || {};
  const uid      = String(identity.uid || '');

  if (isAdmin(identity)) {
    return {
      ok: true,
      request,
      roomId: cleanRoomId,
      role: 'admin',
      senderId: uid,
      senderName: sanitizeString(identity.name || identity.email || 'Administrator', 80),
    };
  }

  if (uid && [request.firebaseUserId, request.userId].map(String).includes(uid)) {
    return {
      ok: true,
      request,
      roomId: cleanRoomId,
      role: 'student',
      senderId: uid,
      senderName: sanitizeString(request.name || 'Student', 80),
    };
  }

  const agent            = await findSocketAgent(identity);
  const assignedAgentIds = [request.acceptedAgentId, request.offerAgentId].filter(Boolean).map(String);
  if (agent && assignedAgentIds.includes(String(agent._id))) {
    return {
      ok: true,
      request,
      agent,
      roomId: cleanRoomId,
      role: 'agent',
      senderId: String(agent._id),
      senderName: sanitizeString(agent.name || 'Edufills Agent', 80),
    };
  }

  return { ok: false, message: 'You do not have access to this chat.' };
};

const emitSocketError = (socket, ack, message) => {
  const payload = { success: false, message };
  socket.emit('chat_error', payload);
  if (typeof ack === 'function') ack(payload);
};

// ─────────────────────────────────────────────
// SOCKET.IO EVENT HANDLERS
// ─────────────────────────────────────────────
io.on('connection', (socket) => {
  if (!IS_PROD) console.log('Socket connected:', socket.id);

  const joinRoomHandler = async (data = {}, ack) => {
    const roomId = resolveRoomId(data);
    if (!roomId) {
      return emitSocketError(socket, ack, 'roomId/requestId is required.');
    }

    try {
      const access = await authorizeSocketRoom(socket, roomId);
      if (!access.ok) return emitSocketError(socket, ack, access.message);

      socket.join(access.roomId);
      socket.data.liveRooms.set(access.roomId, access);
      const requestMeta = await getRequestMetaForRoom(roomId);
      const chatRoom    = await LiveChat.findOneAndUpdate(
        { roomId: access.roomId },
        {
          $set: { updatedAt: new Date(), isClosed: false },
          $setOnInsert: {
            roomId:            access.roomId,
            requestId:         requestMeta.requestId         || String(access.request._id),
            firebaseRequestId: requestMeta.firebaseRequestId || access.request.firebaseRequestId || '',
            studentId:         requestMeta.studentId         || access.request.firebaseUserId || access.request.userId || '',
            agentId:           requestMeta.agentId           || String(access.request.acceptedAgentId || access.request.offerAgentId || ''),
            studentName:       requestMeta.studentName       || access.request.name || 'Student',
            agentName:         requestMeta.agentName         || access.request.acceptedAgentName || access.request.offerAgentName || 'Expert Agent',
            messages:          [],
          },
        },
        { upsert: true, runValidators: true, returnDocument: 'after' }
      ).lean();

      const messages = chatRoom?.messages || [];
      emitHistoryToSocket(socket, messages, access.roomId);

      const res = { success: true, roomId: access.roomId, messages: messages.slice(-INITIAL_HISTORY_SIZE) };
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      console.error('join_room error:', err.message);
      emitSocketError(socket, ack, 'Could not join chat room.');
    }
  };

  const sendMessageHandler = async (data = {}, ack) => {
    const roomId = resolveRoomId(data);
    try {
      const access = await authorizeSocketRoom(socket, roomId);
      if (!access.ok) return emitSocketError(socket, ack, access.message);

      const messageObj = await saveSocketMessage(access.roomId, {
        roomId:            access.roomId,
        requestId:         String(access.request._id),
        firebaseRequestId: access.request.firebaseRequestId || '',
        senderId:          access.senderId,
        senderName:        access.senderName,
        senderType:        access.role,
        text:              data.text || data.message || data.content || '',
      });
      emitMessageToRoom(access.roomId, messageObj);
      const res = { success: true, roomId: access.roomId, message: messageObj };
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      console.error('send_message error:', err.message);
      emitSocketError(socket, ack, err.status === 400 ? err.message : 'Message could not be sent.');
    }
  };

  socket.on('load_history', async ({ roomId, skip = 0 } = {}, ack) => {
    const cleanId = normalizeRoomId(roomId);
    if (!cleanId) return emitSocketError(socket, ack, 'roomId/requestId is required.');
    try {
      const access = await authorizeSocketRoom(socket, cleanId);
      if (!access.ok) return emitSocketError(socket, ack, access.message);

      const safeSkip = Math.min(Math.max(Number(skip) || 0, 0), MAX_SOCKET_HISTORY_MESSAGES);
      const chat     = await LiveChat.findOne({ roomId: cleanId }).select('messages').lean();
      const all      = chat?.messages || [];
      const page     = all.slice(Math.max(0, all.length - INITIAL_HISTORY_SIZE - safeSkip), all.length - safeSkip);
      const payload  = { roomId: cleanId, messages: page, hasMore: (all.length - INITIAL_HISTORY_SIZE - safeSkip) > 0 };
      socket.emit('history_page', payload);
      if (typeof ack === 'function') ack(payload);
    } catch (err) {
      console.error('load_history error:', err.message);
    }
  });

  ['join_room', 'joinRoom', 'chat:join', 'live:join_room'].forEach((e) => socket.on(e, joinRoomHandler));
  ['send_message', 'sendMessage', 'chat:send', 'live:send_message'].forEach((e) => socket.on(e, sendMessageHandler));

  socket.on('close_and_delete_chat', async (payload = {}, ack) => {
    const roomId = resolveRoomId(payload);
    if (!roomId) {
      const res = { success: false, message: 'roomId/requestId is required.' };
      if (typeof ack === 'function') ack(res);
      return;
    }

    io.to(roomId).emit('chat_ended', {
      roomId,
      message: 'Form completed successfully. Chat secured & closed.',
    });

    roomMetaCache.del(roomId);

    try {
      const shouldDelete = payload.delete === true || payload.permanentDelete === true;
      if (shouldDelete) {
        await LiveChat.deleteOne({ roomId });
        if (!IS_PROD) console.log(`Chat permanently deleted: ${roomId}`);
      } else {
        await LiveChat.updateOne(
          { roomId },
          { $set: { isClosed: true, closedAt: new Date(), updatedAt: new Date() } }
        );
        if (!IS_PROD) console.log(`Chat closed: ${roomId}`);
      }
      const res = { success: true, roomId, closed: true, deleted: shouldDelete };
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      console.error('close_chat error:', err.message);
      const res = { success: false, message: 'Could not close chat.', error: err.message };
      socket.emit('chat_error', res);
      if (typeof ack === 'function') ack(res);
    }
  });

  socket.on('live_register_student', ({ userId } = {}) => {
    const id = sanitizeString(userId, 120);
    if (id) socket.join(`live_student:${id}`);
  });

  socket.on('live_register_agent', ({ agentId, employeeId } = {}) => {
    [agentId, employeeId]
      .map((id) => sanitizeString(id, 120))
      .filter(Boolean)
      .forEach((id) => socket.join(`live_agent:${id}`));
  });

  socket.on('live_register_admin', () => {
    socket.join('live_admin');
  });

  socket.on('disconnect', () => {
    if (!IS_PROD) console.log('Socket disconnected:', socket.id);
  });
});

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
app.use('/api/colleges',      lazyRoute('./routes/collegeRoutes'));
app.use('/api/blogs',         lazyRoute('./routes/blogRoutes'));
app.use('/api/exams',         lazyRoute('./routes/examRoutes'));
app.use('/api/results',       (req, res, next) => require('./routes/resultRoutes').publicRouter(req, res, next));
app.use('/api/admin/results', (req, res, next) => require('./routes/resultRoutes').adminRouter(req, res, next));
app.use('/api/profile',       lazyRoute('./routes/profileRoutes'));
app.use('/api/live',          lazyRoute('./routes/liveConnectRoutes'));
app.use('/api/notifications', lazyRoute('./routes/notificationRoutes'));
app.use('/api/remove-bg',     lazyRoute('./routes/bgRemoveRoutes'));

// ── Sitemap ───────────────────────────────────────────────────────────────────
app.get('/sitemap.xml', async (req, res) => {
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
  res.setHeader('Content-Type',  'text/plain');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.status(200).send(
    [
      'User-agent: *',
      'Allow: /',
      '',
      '# Block admin/private paths',
      'Disallow: /admin',
      'Disallow: /admin/',
      'Disallow: /agent',
      'Disallow: /admin-secret-panel',
      'Disallow: /api/',
      'Disallow: /forms/',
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