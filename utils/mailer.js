'use strict';

const net = require('node:net');
const tls = require('node:tls');

function extractEmailAddress(fromHeader = '') {
  const match = String(fromHeader || '').match(/<([^>]+)>/);
  return (match ? match[1] : String(fromHeader || '')).trim();
}

function cleanEnvValue(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
}

function formatErrorDetail(err) {
  if (!err) return 'Unknown mail error';
  if (err.message && String(err.message).trim()) return String(err.message).trim();
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors
      .map((e) => e?.message || e?.code || String(e))
      .filter(Boolean)
      .join('; ');
  }
  return err.code || String(err) || 'Unknown mail error';
}

function createSmtpReader(socket) {
  let buffer = '';
  const waiters = [];

  const flush = () => {
    while (waiters.length > 0) {
      const lines = buffer.split('\r\n');
      let consumed = 0;
      let completeCode = null;
      const msgLines = [];

      for (let i = 0; i < lines.length - 1; i += 1) {
        const line = lines[i];
        consumed += line.length + 2;
        msgLines.push(line);
        const m = line.match(/^(\d{3})([ -])/);
        if (m && m[2] === ' ') {
          completeCode = Number(m[1]);
          break;
        }
      }

      if (completeCode !== null) {
        buffer = buffer.slice(consumed);
        const w = waiters.shift();
        w.resolve({ code: completeCode, message: msgLines.join('\n') });
      } else {
        break;
      }
    }
  };

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    flush();
  };

  const onError = (err) => {
    while (waiters.length > 0) {
      waiters.shift().reject(err);
    }
  };

  socket.on('data', onData);
  socket.on('error', onError);

  return {
    readReply() {
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
        flush();
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
    },
  };
}

async function sendViaSmtpAttempt({ to, subject, text, html, from, host, port, user, pass, secure }) {
  const fromAddr = extractEmailAddress(from || user);
  const timeoutMs = 4_500;

  let socket = secure
    ? tls.connect({ host, port, servername: host, family: 4 })
    : net.connect({ host, port, family: 4 });

  socket.setTimeout(timeoutMs, () => {
    const tErr = new Error(`SMTP connection timed out (${host}:${port}).`);
    tErr.code = 'ETIMEDOUT';
    socket.destroy(tErr);
  });

  await new Promise((resolve, reject) => {
    const ev = secure ? 'secureConnect' : 'connect';
    socket.once(ev, resolve);
    socket.once('error', reject);
  });

  let reader = createSmtpReader(socket);

  const cmd = async (line, expectedCodes) => {
    if (line !== null) {
      socket.write(`${line}\r\n`);
    }
    const reply = await reader.readReply();
    if (!expectedCodes.includes(reply.code)) {
      const smtpErr = new Error(`SMTP error ${reply.code}: ${reply.message}`);
      smtpErr.smtpCode = reply.code;
      throw smtpErr;
    }
    return reply;
  };

  try {
    await cmd(null, [220]);
    await cmd('EHLO edufills.com', [250]);

    if (!secure) {
      await cmd('STARTTLS', [220]);
      reader.detach();
      socket = tls.connect({ socket, servername: host });
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      reader = createSmtpReader(socket);
      await cmd('EHLO edufills.com', [250]);
    }

    await cmd('AUTH LOGIN', [334]);
    await cmd(Buffer.from(user, 'utf8').toString('base64'), [334]);
    await cmd(Buffer.from(pass, 'utf8').toString('base64'), [235]);

    await cmd(`MAIL FROM:<${fromAddr}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd('DATA', [354]);

    const boundary = `=_edufills_${Date.now().toString(36)}`;
    const safeSubject = String(subject || '').replace(/[\r\n]+/g, ' ');
    const safeBody = [
      `From: ${from || `Edufills Security <${fromAddr}>`}`,
      `To: <${to}>`,
      `Subject: ${safeSubject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      text || '',
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      html || text || '',
      '',
      `--${boundary}--`,
    ]
      .join('\r\n')
      .replace(/\r\n\./g, '\r\n..');

    socket.write(`${safeBody}\r\n.\r\n`);
    const dataReply = await reader.readReply();
    if (dataReply.code !== 250) {
      throw new Error(`SMTP DATA failed (${dataReply.code}): ${dataReply.message}`);
    }
    await cmd('QUIT', [221]).catch(() => {});
  } finally {
    reader.detach();
    socket.destroy();
  }
}

function inferSmtpHost(user = '') {
  const explicitHost = cleanEnvValue(process.env.SMTP_HOST);
  if (explicitHost) return explicitHost;
  const domain = String(user || '').split('@')[1]?.toLowerCase() || '';
  if (domain === 'edufills.com' || domain.startsWith('zoho.')) return 'smtp.zoho.in';
  if (domain === 'outlook.com' || domain === 'hotmail.com' || domain === 'live.com') return 'smtp.office365.com';
  return 'smtp.gmail.com';
}

async function sendViaSmtp({ to, subject, text, html, from }) {
  const user = cleanEnvValue(process.env.SMTP_USER);
  const host = inferSmtpHost(user);
  const explicitPort = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : null;
  const port = explicitPort || 465;
  const rawPass = cleanEnvValue(process.env.SMTP_PASS);
  const pass = host.toLowerCase().includes('gmail') ? rawPass.replace(/\s+/g, '') : rawPass;
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;

  if (!user || !pass) {
    throw new Error('SMTP_USER and SMTP_PASS are required for SMTP transport.');
  }

  try {
    return await sendViaSmtpAttempt({ to, subject, text, html, from, host, port, user, pass, secure });
  } catch (err) {
    if (err?.smtpCode === 535) {
      throw new Error(
        `SMTP login rejected (535 on ${host}). Please check SMTP_USER and use a valid App Password in SMTP_PASS.`
      );
    }

    // If default port 465 failed on connection/timeout, retry once via 587 STARTTLS
    if (!explicitPort && port === 465 && !err?.smtpCode) {
      try {
        return await sendViaSmtpAttempt({
          to,
          subject,
          text,
          html,
          from,
          host,
          port: 587,
          user,
          pass,
          secure: false,
        });
      } catch (err587) {
        if (err587?.smtpCode === 535) {
          throw new Error(
            `SMTP login rejected (535 on ${host}). Please check SMTP_USER and use a valid App Password in SMTP_PASS.`
          );
        }
        const detail = formatErrorDetail(err587);
        throw new Error(
          `SMTP port 465/587 blocked or unreachable (${detail}). Render free tier blocks SMTP ports — set BREVO_API_KEY, RESEND_API_KEY, or MAIL_WEBHOOK_URL (HTTPS) in Render Env.`
        );
      }
    }

    const detail = formatErrorDetail(err);
    throw new Error(
      err?.smtpCode
        ? detail
        : `SMTP delivery failed (${detail}). If Render blocks SMTP ports 465/587, configure BREVO_API_KEY or RESEND_API_KEY (HTTPS API).`
    );
  }
}

async function sendViaResend({ to, subject, text, html, from }) {
  const apiKey = cleanEnvValue(process.env.RESEND_API_KEY);
  const resendFrom = cleanEnvValue(process.env.RESEND_FROM) || cleanEnvValue(from) || 'Edufills Security <onboarding@resend.dev>';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(12_000),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: resendFrom,
      to: [to],
      subject,
      text,
      html,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = String(data?.message || '');
    if (/domain is not verified|testing emails to your own email/i.test(msg)) {
      throw new Error(
        `Resend error: ${msg}. Verify your domain in Resend (and set RESEND_FROM=Edufills <no-reply@edufills.com>) or configure BREVO_API_KEY / MAIL_WEBHOOK_URL in Render.`
      );
    }
    throw new Error(msg || `Resend email failed (${res.status})`);
  }
  return { provider: 'resend', ...data };
}

async function sendViaBrevo({ to, subject, text, html, from }) {
  const apiKey = cleanEnvValue(process.env.BREVO_API_KEY);
  if (apiKey.startsWith('xsmtpsib-')) {
    throw new Error(
      "Aapne Brevo SMTP Key ('xsmtpsib-...') daali hai. Brevo Dashboard -> SMTP & API -> 'API Keys' tab me jakar 'xkeysib-...' wali API Key generate karke Render ke BREVO_API_KEY me set karein."
    );
  }
  const senderEmail = extractEmailAddress(
    cleanEnvValue(process.env.BREVO_SENDER_EMAIL) ||
      cleanEnvValue(from) ||
      cleanEnvValue(process.env.SMTP_USER) ||
      'no-reply@edufills.com'
  );
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    signal: AbortSignal.timeout(12_000),
    headers: {
      'api-key': apiKey,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'Edufills Security', email: senderEmail },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = String(data?.message || '');
    if (res.status === 401 || /key not found|unauthorized/i.test(msg)) {
      throw new Error(
        `Brevo error: ${msg || 'Key not found'} — Render ke BREVO_API_KEY me Brevo Dashboard -> SMTP & API -> 'API Keys' tab se 'xkeysib-...' key (bina quotes/spaces ke) paste karein.`
      );
    }
    if (/sender/i.test(msg) && /valid|verified|exist/i.test(msg)) {
      throw new Error(
        `Brevo sender error (${senderEmail}): ${msg} — Brevo Dashboard -> Senders & Domains me apna sender email verify karein aur BREVO_SENDER_EMAIL me set karein.`
      );
    }
    throw new Error(msg || `Brevo email failed (${res.status})`);
  }
  return { provider: 'brevo', ...data };
}

async function sendViaWebhook({ to, subject, text, html }) {
  const url = cleanEnvValue(process.env.MAIL_WEBHOOK_URL);
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'follow',
    signal: AbortSignal.timeout(12_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to,
      subject,
      text,
      html,
      secret: cleanEnvValue(process.env.MAIL_WEBHOOK_SECRET),
    }),
  });
  const rawBody = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Mail webhook failed (${res.status}): ${rawBody.slice(0, 120)}`);
  }
  const trimmed = rawBody.trim();
  if (/^<!doctype|^<html/i.test(trimmed)) {
    throw new Error(
      'Mail webhook returned an HTML page instead of JSON (check Apps Script deployment access = Anyone).'
    );
  }
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && (parsed.ok === false || parsed.success === false)) {
        throw new Error(parsed.error || parsed.message || 'Mail webhook reported failure.');
      }
    } catch (parseErr) {
      if (parseErr instanceof SyntaxError) {
        // Non-JSON plain-text confirmation like "OK"
      } else {
        throw parseErr;
      }
    }
  }
  return { provider: 'webhook', ok: true };
}

function getConfiguredProviders() {
  const providers = [];
  if (cleanEnvValue(process.env.RESEND_API_KEY)) providers.push('resend');
  if (cleanEnvValue(process.env.BREVO_API_KEY)) providers.push('brevo');
  if (cleanEnvValue(process.env.MAIL_WEBHOOK_URL)) providers.push('webhook');
  if (cleanEnvValue(process.env.SMTP_USER) && cleanEnvValue(process.env.SMTP_PASS)) providers.push('smtp');
  return providers;
}

function isEmailTransportConfigured() {
  return getConfiguredProviders().length > 0;
}

function maskSenderAddress(email = '') {
  const clean = extractEmailAddress(cleanEnvValue(email));
  if (!clean || !clean.includes('@')) return '';
  const [local, domain] = clean.split('@');
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, local.length - visible.length))}@${domain}`;
}

function getEmailTransportDiagnostics() {
  const providers = getConfiguredProviders();
  const senderCandidate =
    cleanEnvValue(process.env.BREVO_SENDER_EMAIL) ||
    cleanEnvValue(process.env.MAIL_FROM) ||
    cleanEnvValue(process.env.SMTP_FROM) ||
    cleanEnvValue(process.env.SMTP_USER) ||
    'no-reply@edufills.com';
  return {
    configured: providers.length > 0,
    providers,
    senderHint: maskSenderAddress(senderCandidate),
  };
}

async function sendTransactionalEmail({ to, subject, text, html }) {
  const cleanTo = String(to || '').trim().toLowerCase();
  if (!cleanTo) throw new Error('Recipient email is required.');

  const from =
    cleanEnvValue(process.env.MAIL_FROM || process.env.SMTP_FROM) ||
    (cleanEnvValue(process.env.SMTP_USER) ? `Edufills Security <${cleanEnvValue(process.env.SMTP_USER)}>` : '');

  const attempts = [];
  if (cleanEnvValue(process.env.RESEND_API_KEY)) {
    attempts.push(['resend', () => sendViaResend({ to: cleanTo, subject, text, html, from })]);
  }
  if (cleanEnvValue(process.env.BREVO_API_KEY)) {
    attempts.push(['brevo', () => sendViaBrevo({ to: cleanTo, subject, text, html, from })]);
  }
  if (cleanEnvValue(process.env.MAIL_WEBHOOK_URL)) {
    attempts.push(['webhook', () => sendViaWebhook({ to: cleanTo, subject, text, html })]);
  }
  if (cleanEnvValue(process.env.SMTP_USER) && cleanEnvValue(process.env.SMTP_PASS)) {
    attempts.push(['smtp', async () => {
      await sendViaSmtp({ to: cleanTo, subject, text, html, from });
      return { provider: 'smtp', ok: true };
    }]);
  }

  if (attempts.length === 0) {
    const err = new Error(
      'Email OTP service is not configured on the server yet. Please set BREVO_API_KEY, RESEND_API_KEY, MAIL_WEBHOOK_URL, or SMTP_USER + SMTP_PASS in server environment variables.'
    );
    err.code = 'EMAIL_SERVICE_UNCONFIGURED';
    throw err;
  }

  const errors = [];
  for (const [providerName, runAttempt] of attempts) {
    try {
      return await runAttempt();
    } catch (providerErr) {
      errors.push(`[${providerName}] ${formatErrorDetail(providerErr)}`);
    }
  }

  throw new Error(errors.join(' | '));
}

module.exports = {
  isEmailTransportConfigured,
  getEmailTransportDiagnostics,
  sendTransactionalEmail,
  formatErrorDetail,
};
