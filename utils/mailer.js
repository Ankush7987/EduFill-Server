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
  const timeoutMs = 7_500;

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

async function sendViaSmtp({ to, subject, text, html, from }) {
  const host = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const explicitPort = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : null;
  const port = explicitPort || 465;
  const user = String(process.env.SMTP_USER || '').trim();
  const rawPass = String(process.env.SMTP_PASS || '').trim();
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
        'SMTP login rejected (535). Please check SMTP_USER and use a valid 16-digit Gmail App Password in SMTP_PASS.'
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
            'SMTP login rejected (535). Please check SMTP_USER and use a valid 16-digit Gmail App Password in SMTP_PASS.'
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
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: from || 'Edufills Security <onboarding@resend.dev>',
      to: [to],
      subject,
      text,
      html,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || `Resend email failed (${res.status})`);
  }
  return data;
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
      from ||
      cleanEnvValue(process.env.SMTP_USER) ||
      'no-reply@edufills.com'
  );
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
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
    throw new Error(msg || `Brevo email failed (${res.status})`);
  }
  return data;
}

async function sendViaWebhook({ to, subject, text, html }) {
  const url = String(process.env.MAIL_WEBHOOK_URL || '').trim();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to,
      subject,
      text,
      html,
      secret: String(process.env.MAIL_WEBHOOK_SECRET || '').trim(),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Mail webhook failed (${res.status}): ${body.slice(0, 120)}`);
  }
  return { ok: true };
}

function isEmailTransportConfigured() {
  return Boolean(
    String(process.env.RESEND_API_KEY || '').trim() ||
      String(process.env.BREVO_API_KEY || '').trim() ||
      String(process.env.MAIL_WEBHOOK_URL || '').trim() ||
      (String(process.env.SMTP_USER || '').trim() && String(process.env.SMTP_PASS || '').trim())
  );
}

async function sendTransactionalEmail({ to, subject, text, html }) {
  const cleanTo = String(to || '').trim().toLowerCase();
  if (!cleanTo) throw new Error('Recipient email is required.');

  const from =
    String(process.env.MAIL_FROM || process.env.SMTP_FROM || '').trim() ||
    (process.env.SMTP_USER ? `Edufills Security <${process.env.SMTP_USER.trim()}>` : '');

  if (String(process.env.RESEND_API_KEY || '').trim()) {
    return sendViaResend({ to: cleanTo, subject, text, html, from });
  }
  if (String(process.env.BREVO_API_KEY || '').trim()) {
    return sendViaBrevo({ to: cleanTo, subject, text, html, from });
  }
  if (String(process.env.MAIL_WEBHOOK_URL || '').trim()) {
    return sendViaWebhook({ to: cleanTo, subject, text, html });
  }
  if (String(process.env.SMTP_USER || '').trim() && String(process.env.SMTP_PASS || '').trim()) {
    return sendViaSmtp({ to: cleanTo, subject, text, html, from });
  }

  const err = new Error(
    'Email OTP service is not configured on the server yet. Please set BREVO_API_KEY, RESEND_API_KEY, MAIL_WEBHOOK_URL, or SMTP_USER + SMTP_PASS in server environment variables.'
  );
  err.code = 'EMAIL_SERVICE_UNCONFIGURED';
  throw err;
}

module.exports = {
  isEmailTransportConfigured,
  sendTransactionalEmail,
  formatErrorDetail,
};
