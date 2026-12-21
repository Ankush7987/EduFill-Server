'use strict';

const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const admin = require('firebase-admin');
const rateLimit = require('express-rate-limit');
const Exam = require('../models/Exam');
const Payment = require('../models/Payment');
const PaymentConfig = require('../models/PaymentConfig');
const CustomPaymentRequest = require('../models/CustomPaymentRequest');
const { requireUserAuth, requireAdmin, requireAgent, isAdmin } = require('../middleware/firebaseAuth');
const {
  EXAM_FEE_CATEGORIES,
  isExamExpiredBySchedule,
  pruneOrphanExamConfigsSafe,
  resolveServerAmountPaise,
  getEffectiveFillupChargePaise,
  getEffectivePayoutPerFormPaise,
  buildAllExamPricingCatalog,
} = require('../services/paymentPriceConfig');
const {
  findBookingRecord,
  syncBookingPaymentState,
} = require('../services/bookingLookupService');

const router = express.Router();

const dashboardLimiter = rateLimit({
  windowMs: 5 * 60_000,
  max: Number(process.env.PAYMENT_DASHBOARD_RATE_LIMIT || 120),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many dashboard requests. Please wait a moment.' },
});

const sanitizeText = (value, maxLen = 200) =>
  String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);

function getIstDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function isValidDateKey(str) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(str || '').trim());
}

function parseIstRange(dateStr, startStr, endStr) {
  if (isValidDateKey(dateStr)) {
    return {
      start: new Date(`${dateStr}T00:00:00.000+05:30`),
      end: new Date(`${dateStr}T23:59:59.999+05:30`),
      dateKey: dateStr,
    };
  }
  const hasStart = isValidDateKey(startStr);
  const hasEnd = isValidDateKey(endStr);
  if (hasStart || hasEnd) {
    return {
      start: hasStart ? new Date(`${startStr}T00:00:00.000+05:30`) : null,
      end: hasEnd ? new Date(`${endStr}T23:59:59.999+05:30`) : null,
      dateKey: hasStart && hasEnd && startStr === endStr ? startStr : null,
    };
  }
  return { start: null, end: null, dateKey: null };
}

function sanitizePaymentForDashboard(doc = {}) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    paymentId: plain.paymentId,
    bookingId: plain.bookingId,
    bookingCollection: plain.bookingCollection || '',
    studentUid: plain.studentUid || '',
    serviceType: plain.serviceType || '',
    examId: plain.examId || '',
    exam: plain.exam || '',
    category: plain.category || 'General',
    formFeePaise: Number(plain.formFeePaise || 0),
    fillupChargePaise: Number(plain.fillupChargePaise || 0),
    institute: plain.institute || 'Online',
    assignedAgentId: plain.assignedAgentId || '',
    assignedAgentName: plain.assignedAgentName || 'Unassigned',
    amount: Number(plain.amount || 0),
    currency: plain.currency || 'INR',
    status: plain.status || 'created',
    method: plain.method || '',
    source: plain.source || 'online',
    razorpayOrderId: plain.razorpayOrderId || '',
    razorpayPaymentId: plain.razorpayPaymentId || '',
    failureReason: plain.failureReason || '',
    paidAt: plain.paidAt || null,
    failedAt: plain.failedAt || null,
    refundedAt: plain.refundedAt || null,
    refundId: plain.refundId || '',
    refundAmount: Number(plain.refundAmount || 0),
    refundReason: plain.refundReason || '',
    auditLog: Array.isArray(plain.auditLog) ? plain.auditLog : [],
    createdAt: plain.createdAt || null,
    updatedAt: plain.updatedAt || null,
  };
}

function isCounterSource(source) {
  return source === 'counter-cash' || source === 'counter-upi';
}

function escapeCsvCell(value) {
  const raw = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

function buildDashboardSummaryFromDocs(
  allDocs = [],
  {
    payoutPerFormPaise = 5000,
    date = '',
    startDate = '',
    endDate = '',
    institute = '',
    status = '',
    source = '',
    agent = '',
    exam = '',
    category = '',
    sortBy = 'newest',
    search = '',
    todayKey = getIstDateKey(new Date()),
  } = {}
) {
  const normalizedDocs = allDocs.map(sanitizePaymentForDashboard);
  const { start, end } = parseIstRange(date, startDate, endDate);
  const instituteFilter = sanitizeText(institute, 120);
  const statusFilter = sanitizeText(status, 40).toLowerCase();
  const sourceFilter = sanitizeText(source, 40).toLowerCase();
  const agentFilter = sanitizeText(agent, 120).toLowerCase();
  const examFilter = sanitizeText(exam, 200).toLowerCase();
  const categoryFilter = sanitizeText(category, 80).toLowerCase();
  const sortMode = sanitizeText(sortBy, 32).toLowerCase() || 'newest';
  const searchTerm = sanitizeText(search, 120).toLowerCase();

  const todayStart = new Date(`${todayKey}T00:00:00.000+05:30`);
  const todayEnd = new Date(`${todayKey}T23:59:59.999+05:30`);

  const instituteSet = new Set();
  const agentOptionMap = new Map();
  const examSet = new Set();
  const categorySet = new Set();

  for (const item of normalizedDocs) {
    if (item.institute) instituteSet.add(item.institute);
    const agName = item.assignedAgentName || 'Unassigned';
    const agKey = item.assignedAgentId || agName;
    if (!agentOptionMap.has(agKey)) {
      agentOptionMap.set(agKey, { id: item.assignedAgentId || agName, name: agName });
    }
    const exName = item.exam || item.serviceType;
    if (exName) examSet.add(exName);
    if (item.category) categorySet.add(item.category);
  }

  const matchesNonStatusFilters = (item) => {
    if (instituteFilter && instituteFilter !== 'All') {
      if ((item.institute || '').toLowerCase() !== instituteFilter.toLowerCase()) return false;
    }
    if (agentFilter && agentFilter !== 'all') {
      const idMatch = (item.assignedAgentId || '').toLowerCase() === agentFilter;
      const nameMatch = (item.assignedAgentName || 'Unassigned').toLowerCase() === agentFilter;
      if (!idMatch && !nameMatch) return false;
    }
    if (examFilter && examFilter !== 'all') {
      const exLabel = (item.exam || item.serviceType || '').toLowerCase();
      if (exLabel !== examFilter) return false;
    }
    if (categoryFilter && categoryFilter !== 'all') {
      if ((item.category || 'General').toLowerCase() !== categoryFilter) return false;
    }
    if (sourceFilter && sourceFilter !== 'all') {
      if (sourceFilter === 'counter') {
        if (!isCounterSource(item.source)) return false;
      } else if ((item.source || 'online').toLowerCase() !== sourceFilter) {
        return false;
      }
    }
    if (start || end) {
      const effectiveTime = new Date(item.paidAt || item.createdAt || 0).getTime();
      if (!Number.isFinite(effectiveTime) || effectiveTime <= 0) return false;
      if (start && effectiveTime < start.getTime()) return false;
      if (end && effectiveTime > end.getTime()) return false;
    }
    if (searchTerm) {
      const haystack = [
        item.paymentId,
        item.bookingId,
        item.razorpayOrderId,
        item.razorpayPaymentId,
        item.studentUid,
        item.exam,
        item.serviceType,
        item.category,
        item.institute,
        item.assignedAgentName,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(searchTerm)) return false;
    }
    return true;
  };

  const baseScoped = normalizedDocs.filter(matchesNonStatusFilters);
  let filteredPayments =
    statusFilter && statusFilter !== 'all'
      ? baseScoped.filter((item) => item.status.toLowerCase() === statusFilter)
      : [...baseScoped];

  filteredPayments.sort((a, b) => {
    const tA = new Date(a.paidAt || a.createdAt || 0).getTime();
    const tB = new Date(b.paidAt || b.createdAt || 0).getTime();
    if (sortMode === 'oldest') return tA - tB;
    if (sortMode === 'amount_desc') return Number(b.amount || 0) - Number(a.amount || 0) || tB - tA;
    if (sortMode === 'amount_asc') return Number(a.amount || 0) - Number(b.amount || 0) || tB - tA;
    return tB - tA;
  });

  const computeBuckets = (docs) => {
    const counts = { total: docs.length, created: 0, paid: 0, failed: 0, refunded: 0 };
    let onlineGrossPaise = 0;
    let counterCashPaise = 0;
    let counterUpiPaise = 0;
    let refundsTotalPaise = 0;
    let formFeesTotalPaise = 0;
    let fillupRevenuePaise = 0;

    for (const item of docs) {
      if (counts[item.status] !== undefined) counts[item.status] += 1;

      if (item.status === 'paid' || item.status === 'refunded') {
        if (item.source === 'counter-cash') {
          counterCashPaise += item.amount;
        } else if (item.source === 'counter-upi') {
          counterUpiPaise += item.amount;
        } else {
          onlineGrossPaise += item.amount;
        }
      }

      if (item.status === 'paid') {
        const splitSum = Number(item.formFeePaise || 0) + Number(item.fillupChargePaise || 0);
        if (splitSum > 0) {
          formFeesTotalPaise += Number(item.formFeePaise || 0);
          fillupRevenuePaise += Number(item.fillupChargePaise || 0);
        } else {
          // Legacy payment without split: treat total as fee pass-through unless fillup known
          formFeesTotalPaise += Number(item.amount || 0);
        }
      }

      if (item.status === 'refunded') {
        refundsTotalPaise += item.refundAmount > 0 ? item.refundAmount : item.amount;
      }
    }

    const counterTotalPaise = counterCashPaise + counterUpiPaise;
    const grossCollectionPaise = onlineGrossPaise + counterTotalPaise;
    const netCollectionPaise = grossCollectionPaise - refundsTotalPaise;

    return {
      counts,
      reconciliation: {
        onlineGrossPaise,
        counterCashPaise,
        counterUpiPaise,
        counterTotalPaise,
        grossCollectionPaise,
        refundsTotalPaise,
        netCollectionPaise,
        formFeesTotalPaise,
        fillupRevenuePaise,
      },
    };
  };

  const scopedMetrics = computeBuckets(baseScoped);

  // Today's collection scoped to institute filter (or all if unset)
  const todayDocs = normalizedDocs.filter((item) => {
    if (instituteFilter && instituteFilter !== 'All') {
      if ((item.institute || '').toLowerCase() !== instituteFilter.toLowerCase()) return false;
    }
    const ts = new Date(item.paidAt || item.createdAt || 0).getTime();
    return Number.isFinite(ts) && ts >= todayStart.getTime() && ts <= todayEnd.getTime();
  });
  const todayMetrics = computeBuckets(todayDocs);

  // Day-by-day IST breakdown for the current non-status filters (ignoring single-day lock if helpful,
  // using docs scoped to institute/agent/exam/category/source/search so daily comparison stays useful)
  const dailyMap = new Map();
  for (const item of normalizedDocs) {
    if (instituteFilter && instituteFilter !== 'All' && (item.institute || '').toLowerCase() !== instituteFilter.toLowerCase()) continue;
    if (agentFilter && agentFilter !== 'all') {
      const idMatch = (item.assignedAgentId || '').toLowerCase() === agentFilter;
      const nameMatch = (item.assignedAgentName || 'Unassigned').toLowerCase() === agentFilter;
      if (!idMatch && !nameMatch) continue;
    }
    if (examFilter && examFilter !== 'all' && (item.exam || item.serviceType || '').toLowerCase() !== examFilter) continue;
    if (categoryFilter && categoryFilter !== 'all' && (item.category || 'General').toLowerCase() !== categoryFilter) continue;

    const rawDate = item.paidAt || item.createdAt;
    if (!rawDate) continue;
    const dObj = new Date(rawDate);
    if (Number.isNaN(dObj.getTime())) continue;
    const dayKey = getIstDateKey(dObj);

    if (!dailyMap.has(dayKey)) {
      dailyMap.set(dayKey, {
        dateKey: dayKey,
        totalCount: 0,
        paidCount: 0,
        pendingCount: 0,
        failedCount: 0,
        refundedCount: 0,
        onlinePaise: 0,
        counterPaise: 0,
        refundsPaise: 0,
        formFeesPaise: 0,
        fillupRevenuePaise: 0,
        netCollectionPaise: 0,
      });
    }
    const dayRow = dailyMap.get(dayKey);
    dayRow.totalCount += 1;
    if (item.status === 'paid') {
      dayRow.paidCount += 1;
      const splitSum = Number(item.formFeePaise || 0) + Number(item.fillupChargePaise || 0);
      dayRow.formFeesPaise += splitSum > 0 ? Number(item.formFeePaise || 0) : Number(item.amount || 0);
      dayRow.fillupRevenuePaise += splitSum > 0 ? Number(item.fillupChargePaise || 0) : 0;
    } else if (item.status === 'created') {
      dayRow.pendingCount += 1;
    } else if (item.status === 'failed') {
      dayRow.failedCount += 1;
    } else if (item.status === 'refunded') {
      dayRow.refundedCount += 1;
      dayRow.refundsPaise += item.refundAmount > 0 ? item.refundAmount : item.amount;
    }

    if (item.status === 'paid' || item.status === 'refunded') {
      if (isCounterSource(item.source)) {
        dayRow.counterPaise += item.amount;
      } else {
        dayRow.onlinePaise += item.amount;
      }
    }
    dayRow.netCollectionPaise = dayRow.onlinePaise + dayRow.counterPaise - dayRow.refundsPaise;
  }

  const dailyBreakdown = Array.from(dailyMap.values())
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey))
    .slice(0, 14);

  // Employee payouts (paid forms only; refunded forms do not earn payout)
  const agentMap = new Map();
  for (const item of baseScoped) {
    if (item.status !== 'paid') continue;
    const agentKey = item.assignedAgentId || item.assignedAgentName || 'unassigned';
    const agentName = item.assignedAgentName || item.assignedAgentId || 'Unassigned';
    if (!agentMap.has(agentKey)) {
      agentMap.set(agentKey, {
        agentId: item.assignedAgentId || '',
        agentName,
        paidFormsCount: 0,
        onlineFormsCount: 0,
        counterFormsCount: 0,
        collectedAmountPaise: 0,
        fillupRevenuePaise: 0,
        payoutPerFormPaise,
        totalPayoutPaise: 0,
      });
    }
    const entry = agentMap.get(agentKey);
    entry.paidFormsCount += 1;
    if (isCounterSource(item.source)) {
      entry.counterFormsCount += 1;
    } else {
      entry.onlineFormsCount += 1;
    }
    entry.collectedAmountPaise += item.amount;
    entry.fillupRevenuePaise += Number(item.fillupChargePaise || 0);
    entry.totalPayoutPaise = entry.paidFormsCount * payoutPerFormPaise;
  }

  const employeePayouts = Array.from(agentMap.values()).sort(
    (a, b) => b.paidFormsCount - a.paidFormsCount || b.collectedAmountPaise - a.collectedAmountPaise
  );

  const totalPayoutPaise = employeePayouts.reduce((sum, emp) => sum + emp.totalPayoutPaise, 0);

  return {
    todayKey,
    payoutPerFormPaise,
    institutes: ['All', ...Array.from(instituteSet).sort()],
    agents: Array.from(agentOptionMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    exams: Array.from(examSet).sort(),
    categories: Array.from(categorySet).sort(),
    todaySummary: {
      collectionPaise: todayMetrics.reconciliation.netCollectionPaise,
      grossCollectionPaise: todayMetrics.reconciliation.grossCollectionPaise,
      refundsPaise: todayMetrics.reconciliation.refundsTotalPaise,
      fillupRevenuePaise: todayMetrics.reconciliation.fillupRevenuePaise,
      formsCount: todayMetrics.counts.paid,
      counts: todayMetrics.counts,
    },
    statusCounts: scopedMetrics.counts,
    reconciliation: {
      ...scopedMetrics.reconciliation,
      totalPayoutPaise,
      netServiceMarginPaise: scopedMetrics.reconciliation.fillupRevenuePaise - totalPayoutPaise,
    },
    dailyBreakdown,
    employeePayouts,
    totalPayoutPaise,
    filteredPayments,
  };
}

// ============================================================================
// GET /api/payments/dashboard/summary (Staff / Admin only, server-verified)
// ============================================================================
router.get('/dashboard/summary', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));

    const [docs, configDoc] = await Promise.all([
      Payment.find({}).sort({ createdAt: -1 }).limit(5000).lean(),
      PaymentConfig.findOne({ key: 'default' }).lean(),
    ]);

    const payoutPerFormPaise = getEffectivePayoutPerFormPaise(configDoc);
    const summary = buildDashboardSummaryFromDocs(docs, {
      payoutPerFormPaise,
      date: req.query.date,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      institute: req.query.institute,
      status: req.query.status,
      source: req.query.source,
      agent: req.query.agent,
      exam: req.query.exam,
      category: req.query.category,
      sortBy: req.query.sortBy,
      search: req.query.search,
    });

    const total = summary.filteredPayments.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const payments = summary.filteredPayments.slice(startIdx, startIdx + limit);

    return res.status(200).json({
      success: true,
      todayKey: summary.todayKey,
      payoutPerFormPaise: summary.payoutPerFormPaise,
      institutes: summary.institutes,
      agents: summary.agents,
      exams: summary.exams,
      categories: summary.categories,
      todaySummary: summary.todaySummary,
      statusCounts: summary.statusCounts,
      reconciliation: summary.reconciliation,
      dailyBreakdown: summary.dailyBreakdown,
      employeePayouts: summary.employeePayouts,
      totalPayoutPaise: summary.totalPayoutPaise,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      payments,
    });
  } catch (err) {
    console.error('Payment dashboard summary error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to load payment dashboard.' });
  }
});

// ============================================================================
// GET /api/payments/dashboard/export.csv (Staff / Admin only)
// ============================================================================
router.get('/dashboard/export.csv', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const [docs, configDoc] = await Promise.all([
      Payment.find({}).sort({ createdAt: -1 }).limit(5000).lean(),
      PaymentConfig.findOne({ key: 'default' }).lean(),
    ]);

    const payoutPerFormPaise = getEffectivePayoutPerFormPaise(configDoc);
    const summary = buildDashboardSummaryFromDocs(docs, {
      payoutPerFormPaise,
      date: req.query.date,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      institute: req.query.institute,
      status: req.query.status,
      source: req.query.source,
      agent: req.query.agent,
      exam: req.query.exam,
      category: req.query.category,
      sortBy: req.query.sortBy,
      search: req.query.search,
    });

    const header = [
      'Payment ID',
      'Booking ID',
      'Exam / Service',
      'Category',
      'Institute',
      'Staff Member',
      'Source',
      'Method',
      'Status',
      'Form Fee (INR)',
      'Fillup Charge (INR)',
      'Total Amount (INR)',
      'Refund Amount (INR)',
      'Razorpay Order ID',
      'Razorpay Payment ID',
      'Refund ID',
      'Paid At (IST)',
      'Created At (IST)',
    ];

    const fmtIst = (val) => {
      if (!val) return '';
      const d = new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    };

    const rows = [header.map(escapeCsvCell).join(',')];
    for (const item of summary.filteredPayments) {
      rows.push(
        [
          item.paymentId,
          item.bookingId,
          item.exam || item.serviceType,
          item.category || 'General',
          item.institute,
          item.assignedAgentName,
          item.source,
          item.method,
          item.status,
          (Number(item.formFeePaise || 0) / 100).toFixed(2),
          (Number(item.fillupChargePaise || 0) / 100).toFixed(2),
          (item.amount / 100).toFixed(2),
          (item.refundAmount / 100).toFixed(2),
          item.razorpayOrderId,
          item.razorpayPaymentId,
          item.refundId,
          fmtIst(item.paidAt),
          fmtIst(item.createdAt),
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="edufills-payments-${getIstDateKey()}.csv"`);
    return res.status(200).send(rows.join('\n'));
  } catch (err) {
    console.error('Payment CSV export error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to export payments CSV.' });
  }
});

// ============================================================================
// GET /api/payments/dashboard/payouts.csv (Staff / Admin payroll export)
// ============================================================================
router.get('/dashboard/payouts.csv', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const [docs, configDoc] = await Promise.all([
      Payment.find({}).sort({ createdAt: -1 }).limit(5000).lean(),
      PaymentConfig.findOne({ key: 'default' }).lean(),
    ]);

    const payoutPerFormPaise = getEffectivePayoutPerFormPaise(configDoc);
    const summary = buildDashboardSummaryFromDocs(docs, {
      payoutPerFormPaise,
      date: req.query.date,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      institute: req.query.institute,
      source: req.query.source,
      agent: req.query.agent,
      exam: req.query.exam,
      category: req.query.category,
      search: req.query.search,
    });

    const header = [
      'Staff Name',
      'Staff ID',
      'Paid Forms',
      'Online Forms',
      'Counter Forms',
      'Gross Fee Collected (INR)',
      'Fillup Revenue (INR)',
      'Payout Rate / Form (INR)',
      'Total Payout Payable (INR)',
    ];
    const rows = [header.map(escapeCsvCell).join(',')];
    for (const emp of summary.employeePayouts) {
      rows.push(
        [
          emp.agentName,
          emp.agentId || '',
          emp.paidFormsCount,
          emp.onlineFormsCount,
          emp.counterFormsCount,
          (emp.collectedAmountPaise / 100).toFixed(2),
          (Number(emp.fillupRevenuePaise || 0) / 100).toFixed(2),
          (emp.payoutPerFormPaise / 100).toFixed(2),
          (emp.totalPayoutPaise / 100).toFixed(2),
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="edufills-staff-payouts-${getIstDateKey()}.csv"`);
    return res.status(200).send(rows.join('\n'));
  } catch (err) {
    console.error('Payout CSV export error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to export staff payouts CSV.' });
  }
});

// ============================================================================
// POST /api/payments/counter-paid (Staff / Admin only, audit-logged)
// ============================================================================
router.post('/counter-paid', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  try {
    const bookingId = sanitizeText(req.body?.bookingId, 160);
    const bookingCollection = sanitizeText(req.body?.bookingCollection, 80);
    const source = sanitizeText(req.body?.source, 40).toLowerCase();
    const note = sanitizeText(req.body?.note || req.body?.reason, 300) || 'Collected at counter';

    if (!bookingId) {
      return res.status(400).json({ success: false, message: 'bookingId is required.' });
    }
    if (source !== 'counter-cash' && source !== 'counter-upi') {
      return res.status(400).json({
        success: false,
        message: 'source must be counter-cash or counter-upi.',
      });
    }

    const booking = await findBookingRecord({
      bookingId,
      bookingCollection,
      firestore: req.app?.locals?.firestore || null,
    });
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const existingPaid = await Payment.findOne({ bookingId: booking.bookingId, status: 'paid' }).lean();
    if (existingPaid) {
      return res.status(409).json({
        success: false,
        message: 'This booking already has a paid payment record.',
        paymentId: existingPaid.paymentId,
      });
    }

    const configDoc = await PaymentConfig.findOne({ key: 'default' }).lean();
    const { amountPaise, resolvedKey } = resolveServerAmountPaise({
      serviceType: req.body?.serviceType || booking.serviceType,
      exam: booking.exam,
      configDoc,
    });

    // For counter payments only, allow staff to specify an explicit custom fee (in paise) if collected differently at camp
    let finalAmountPaise = amountPaise;
    if (req.body?.amountPaise !== undefined && req.body?.amountPaise !== null && req.body?.amountPaise !== '') {
      const requested = Number(req.body.amountPaise);
      if (!Number.isInteger(requested) || requested < 100 || requested > 5000000) {
        return res.status(400).json({ success: false, message: 'amountPaise must be an integer between 100 and 5000000.' });
      }
      finalAmountPaise = requested;
    }

    const paymentId = `pay_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const now = new Date();
    const actorRole = isAdmin(req.user) ? 'admin' : 'staff';
    const methodLabel = source === 'counter-cash' ? 'cash' : 'upi_qr';

    const created = await Payment.create({
      paymentId,
      studentUid: booking.ownerUid || 'walkin_student',
      bookingId: booking.bookingId,
      bookingCollection: booking.bookingCollection,
      serviceType: resolvedKey,
      exam: booking.exam,
      institute: sanitizeText(req.body?.institute, 120) || booking.institute || 'Center',
      assignedAgentId: sanitizeText(req.body?.assignedAgentId, 120) || booking.assignedAgentId || req.user.uid,
      assignedAgentName:
        sanitizeText(req.body?.assignedAgentName, 120) ||
        booking.assignedAgentName ||
        sanitizeText(req.user.email, 80) ||
        'Staff',
      amount: finalAmountPaise,
      currency: 'INR',
      status: 'paid',
      method: methodLabel,
      source,
      paidAt: now,
      auditLog: [
        {
          action: 'counter_paid',
          actorUid: req.user.uid,
          actorRole,
          reason: note,
          source,
          at: now,
        },
      ],
    });

    await syncBookingPaymentState({
      bookingId: booking.bookingId,
      bookingCollection: booking.bookingCollection,
      paymentStatus: 'Paid',
      amountPaise: created.amount,
      method: methodLabel,
      paymentId: created.paymentId,
      source,
      firestore: req.app?.locals?.firestore || null,
    });

    return res.status(201).json({
      success: true,
      payment: sanitizePaymentForDashboard(created),
    });
  } catch (err) {
    console.error('Counter payment record error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to record counter payment.' });
  }
});

// ============================================================================
// PATCH /api/payments/dashboard/config (Admin only: set payoutPerFormPaise)
// ============================================================================
router.patch('/dashboard/config', requireUserAuth, requireAdmin, dashboardLimiter, async (req, res) => {
  try {
    let payoutPerFormPaise = req.body?.payoutPerFormPaise;
    if (payoutPerFormPaise === undefined && req.body?.payoutPerFormRupees !== undefined) {
      payoutPerFormPaise = Math.round(Number(req.body.payoutPerFormRupees) * 100);
    } else {
      payoutPerFormPaise = Number(payoutPerFormPaise);
    }

    if (!Number.isInteger(payoutPerFormPaise) || payoutPerFormPaise < 0 || payoutPerFormPaise > 1000000) {
      return res.status(400).json({
        success: false,
        message: 'payoutPerFormPaise must be an integer between 0 and 1000000.',
      });
    }

    const updated = await PaymentConfig.findOneAndUpdate(
      { key: 'default' },
      {
        $set: {
          payoutPerFormPaise,
          updatedByUid: String(req.user.uid),
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return res.status(200).json({
      success: true,
      payoutPerFormPaise: getEffectivePayoutPerFormPaise(updated),
    });
  } catch (err) {
    console.error('Update payment config error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to update payout configuration.' });
  }
});

async function fetchLiveExamFlagsSafe(appLocalsFirestore = null) {
  if (process.env.NODE_ENV === 'test') return null;
  try {
    const db = appLocalsFirestore || (admin.apps?.length ? admin.firestore() : null);
    if (!db) return null;
    const [liveSnap, ctrlSnap] = await Promise.all([
      db.collection('Settings').doc('LiveExams').get().catch(() => null),
      db.collection('PlatformSettings').doc('examControls').get().catch(() => null),
    ]);
    const merged = {
      ...(liveSnap?.exists ? liveSnap.data() || {} : {}),
      ...(ctrlSnap?.exists ? ctrlSnap.data() || {} : {}),
    };
    return Object.keys(merged).length > 0 ? merged : null;
  } catch (_) {
    return null;
  }
}

// ============================================================================
// GET /api/payments/dashboard/exam-fees (Admin / Staff: live exams + editable fee schedules)
// ============================================================================
router.get('/dashboard/exam-fees', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const [rawExams, configDoc, liveExamFlags] = await Promise.all([
      mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test'
        ? Exam.find({ status: { $ne: 'Expired' }, isPublished: { $ne: false } })
            .select('_id title examName conductingBody board department slug category displayStatus stageStatus status feeBreakdown fees lastDate examDate isPublished isFeatured updatedAt')
            .sort({ isFeatured: -1, updatedAt: -1 })
            .limit(500)
            .lean()
        : Promise.resolve([]),
      PaymentConfig.findOne({ key: 'default' }).lean(),
      fetchLiveExamFlagsSafe(req.app?.locals?.firestore),
    ]);

    const exams = (Array.isArray(rawExams) ? rawExams : []).filter(
      (ex) => !isExamExpiredBySchedule(ex)
    );

    if (mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test') {
      await pruneOrphanExamConfigsSafe({
        ExamModel: Exam,
        PaymentConfigModel: PaymentConfig,
        configDoc,
      });
    }

    return res.status(200).json({
      success: true,
      categories: EXAM_FEE_CATEGORIES,
      defaultFillupChargePaise: getEffectiveFillupChargePaise(configDoc),
      exams: buildAllExamPricingCatalog({
        exams,
        configDoc,
        liveExamFlags,
        respectLiveFlags: false,
      }),
    });
  } catch (err) {
    console.error('Load admin exam fees error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to load exam fee schedules.' });
  }
});

// ============================================================================
// PUT /api/payments/dashboard/exam-fees (Admin only: manage per-exam form + fillup fees)
// ============================================================================
router.put('/dashboard/exam-fees', requireUserAuth, requireAdmin, dashboardLimiter, async (req, res) => {
  try {
    const configDoc = await PaymentConfig.findOne({ key: 'default' }).lean();
    const existingList = Array.isArray(configDoc?.examPricingConfigs)
      ? configDoc.examPricingConfigs.map((item) => ({ ...item }))
      : [];

    const updatesSet = {};
    if (req.body?.defaultFillupChargePaise !== undefined) {
      const val = Number(req.body.defaultFillupChargePaise);
      if (!Number.isInteger(val) || val < 0 || val > 5000000) {
        return res.status(400).json({ success: false, message: 'Invalid defaultFillupChargePaise.' });
      }
      updatesSet.defaultFillupChargePaise = val;
    }

    const incomingSchedules = Array.isArray(req.body?.exams)
      ? req.body.exams
      : req.body?.examId || req.body?.title
        ? [req.body]
        : [];

    for (const rawItem of incomingSchedules) {
      const examId = sanitizeText(rawItem?.examId, 120);
      const title = sanitizeText(rawItem?.title, 240);
      if (!examId || !title) continue;

      const fillupChargePaise = Number(rawItem?.fillupChargePaise);
      if (!Number.isInteger(fillupChargePaise) || fillupChargePaise < 0 || fillupChargePaise > 5000000) {
        return res.status(400).json({ success: false, message: `Invalid fillupChargePaise for ${title}` });
      }

      const categoryFeesPaise = {};
      const srcMap = rawItem?.categoryFeesPaise || {};
      for (const cat of EXAM_FEE_CATEGORIES) {
        const feeVal = Number(srcMap[cat]);
        if (!Number.isInteger(feeVal) || feeVal < 0 || feeVal > 5000000) {
          return res.status(400).json({ success: false, message: `Invalid ${cat} form fee for ${title}` });
        }
        categoryFeesPaise[cat] = feeVal;
      }

      const nextEntry = {
        examId,
        slug: sanitizeText(rawItem?.slug, 220),
        title,
        fillupChargePaise,
        categoryFeesPaise,
        updatedAt: new Date(),
      };

      const idx = existingList.findIndex((x) => String(x.examId) === examId);
      if (idx >= 0) {
        existingList[idx] = nextEntry;
      } else {
        existingList.push(nextEntry);
      }
    }

    updatesSet.examPricingConfigs = existingList;
    updatesSet.updatedByUid = String(req.user.uid);

    const updated = await PaymentConfig.findOneAndUpdate(
      { key: 'default' },
      { $set: updatesSet },
      { upsert: true, returnDocument: 'after' }
    );

    const [rawExams, liveExamFlags] = await Promise.all([
      mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test'
        ? Exam.find({ status: { $ne: 'Expired' }, isPublished: { $ne: false } })
            .select('_id title examName conductingBody board department slug category displayStatus stageStatus status feeBreakdown fees lastDate examDate isPublished isFeatured updatedAt')
            .sort({ isFeatured: -1, updatedAt: -1 })
            .limit(500)
            .lean()
        : Promise.resolve([]),
      fetchLiveExamFlagsSafe(req.app?.locals?.firestore),
    ]);

    const exams = (Array.isArray(rawExams) ? rawExams : []).filter(
      (ex) => !isExamExpiredBySchedule(ex)
    );

    return res.status(200).json({
      success: true,
      categories: EXAM_FEE_CATEGORIES,
      defaultFillupChargePaise: getEffectiveFillupChargePaise(updated),
      exams: buildAllExamPricingCatalog({ exams, configDoc: updated, liveExamFlags, respectLiveFlags: false }),
    });
  } catch (err) {
    console.error('Update exam fees error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to save exam fees.' });
  }
});

// ============================================================================
// DELETE /api/payments/dashboard/exam-fees/:examId (Admin only: remove stale/custom fee schedule)
// ============================================================================
router.delete('/dashboard/exam-fees/:examId', requireUserAuth, requireAdmin, dashboardLimiter, async (req, res) => {
  try {
    const examId = sanitizeText(req.params.examId, 120);
    if (!examId) {
      return res.status(400).json({ success: false, message: 'Exam ID is required.' });
    }
    await PaymentConfig.findOneAndUpdate(
      { key: 'default' },
      {
        $pull: { examPricingConfigs: { examId } },
        $set: { updatedByUid: String(req.user.uid) },
      },
      { returnDocument: 'after' }
    );
    return res.status(200).json({ success: true, message: 'Exam fee schedule removed.' });
  } catch (err) {
    console.error('Delete exam fee schedule error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to remove exam fee schedule.' });
  }
});

function serializeAdminPaymentRequest(doc = {}) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    requestId: plain.requestId,
    title: plain.title,
    exam: plain.exam || plain.title,
    examId: plain.examId || '',
    category: plain.category || 'General',
    formFeePaise: Number(plain.formFeePaise || 0),
    fillupChargePaise: Number(plain.fillupChargePaise || 0),
    amountPaise: Number(plain.amountPaise || 0),
    studentName: plain.studentName || '',
    studentPhone: plain.studentPhone || '',
    studentEmail: plain.studentEmail || '',
    note: plain.note || '',
    status: plain.status || 'pending',
    paymentId: plain.paymentId || '',
    razorpayPaymentId: plain.razorpayPaymentId || '',
    paidAt: plain.paidAt || null,
    cancelledAt: plain.cancelledAt || null,
    createdByEmail: plain.createdByEmail || '',
    createdAt: plain.createdAt || null,
    sharePath: `/pay/${plain.requestId}`,
  };
}

// ============================================================================
// GET /api/payments/dashboard/payment-requests (Admin / Staff: list shareable requests)
// ============================================================================
router.get('/dashboard/payment-requests', requireUserAuth, requireAgent, dashboardLimiter, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const docs = await CustomPaymentRequest.find({})
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return res.status(200).json({
      success: true,
      requests: docs.map(serializeAdminPaymentRequest),
    });
  } catch (err) {
    console.error('List custom payment requests error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to load custom payment requests.' });
  }
});

// ============================================================================
// POST /api/payments/dashboard/payment-requests (Admin / Staff: create shareable pay link)
// ============================================================================
router.post('/dashboard/payment-requests', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  try {
    const title = sanitizeText(req.body?.title || req.body?.exam, 220);
    const exam = sanitizeText(req.body?.exam || title, 220);
    const examId = sanitizeText(req.body?.examId, 120);
    const category = sanitizeText(req.body?.category || 'General', 60) || 'General';
    const studentName = sanitizeText(req.body?.studentName, 120);
    const studentPhone = sanitizeText(req.body?.studentPhone, 20).replace(/\D/g, '').slice(-10);
    const studentEmail = sanitizeText(req.body?.studentEmail, 160).toLowerCase();
    const note = sanitizeText(req.body?.note, 500);

    if (!title) {
      return res.status(400).json({ success: false, message: 'Title or exam name is required.' });
    }

    const rawFormFee = req.body?.formFeePaise;
    const rawFillup = req.body?.fillupChargePaise;
    const rawTotal = req.body?.amountPaise;

    let formFeePaise = Number.isFinite(Number(rawFormFee)) ? Math.round(Number(rawFormFee)) : 0;
    let fillupChargePaise = Number.isFinite(Number(rawFillup)) ? Math.round(Number(rawFillup)) : 0;

    if (formFeePaise < 0 || fillupChargePaise < 0) {
      return res.status(400).json({ success: false, message: 'Fees cannot be negative.' });
    }

    let amountPaise = formFeePaise + fillupChargePaise;
    if (amountPaise === 0 && rawTotal !== undefined) {
      const explicitTotal = Math.round(Number(rawTotal));
      if (Number.isFinite(explicitTotal) && explicitTotal >= 100) {
        amountPaise = explicitTotal;
        formFeePaise = explicitTotal;
      }
    }

    if (!Number.isInteger(amountPaise) || amountPaise < 100 || amountPaise > 5000000) {
      return res.status(400).json({
        success: false,
        message: 'Total payable amount must be at least ₹1 (100 paise) and under ₹50,000.',
      });
    }

    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const requestId = `REQ-${Date.now().toString().slice(-6)}${suffix}`;

    const created = await CustomPaymentRequest.create({
      requestId,
      title,
      exam,
      examId,
      category,
      formFeePaise,
      fillupChargePaise,
      amountPaise,
      studentName,
      studentPhone,
      studentEmail,
      note,
      status: 'pending',
      createdByUid: String(req.user.uid),
      createdByEmail: sanitizeText(req.user.email, 160),
    });

    return res.status(201).json({
      success: true,
      paymentRequest: serializeAdminPaymentRequest(created),
      sharePath: `/pay/${created.requestId}`,
    });
  } catch (err) {
    console.error('Create custom payment request error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to create payment request.' });
  }
});

// ============================================================================
// PATCH /api/payments/dashboard/payment-requests/:requestId/cancel
// ============================================================================
router.patch('/dashboard/payment-requests/:requestId/cancel', requireUserAuth, requireAgent, dashboardLimiter, async (req, res) => {
  try {
    const requestId = sanitizeText(req.params.requestId, 80);
    const updated = await CustomPaymentRequest.findOneAndUpdate(
      { requestId, status: 'pending' },
      { $set: { status: 'cancelled', cancelledAt: new Date() } },
      { returnDocument: 'after' }
    ).lean();

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Pending payment request not found.' });
    }
    return res.status(200).json({
      success: true,
      paymentRequest: serializeAdminPaymentRequest(updated),
    });
  } catch (err) {
    console.error('Cancel payment request error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to cancel payment request.' });
  }
});

module.exports = router;
module.exports.buildDashboardSummaryFromDocs = buildDashboardSummaryFromDocs;
module.exports.sanitizePaymentForDashboard = sanitizePaymentForDashboard;
