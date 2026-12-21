'use strict';

const net = require('node:net');
const tls = require('node:tls');

function extractEmailAddress(fromHeader = '') {
  const match = String(fromHeader || '').match(/<([^>]+)>/);
  return (match ? match[1] : String(fromHeader || '')).trim();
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

async function sendViaSmtp({ to, subject, text, html, from }) {
  const host = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').trim();
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;

  if (!user || !pass) {
    throw new Error('SMTP_USER and SMTP_PASS are required for SMTP transport.');
  }

  const fromAddr = extractEmailAddress(from || user);
  const timeoutMs = 12_000;

  let socket = secure
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });

  socket.setTimeout(timeoutMs, () => {
    socket.destroy(new Error('SMTP connection timed out.'));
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
      throw new Error(`SMTP error ${reply.code}: ${reply.message}`);
    }
    return reply;
  };

  try {
    await cmd(null, [220]);
    await cmd(`EHLO edufills.com`, [250]);

    if (!secure) {
      await cmd('STARTTLS', [220]);
      reader.detach();
      socket = tls.connect({ socket, servername: host });
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      reader = createSmtpReader(socket);
      await cmd(`EHLO edufills.com`, [250]);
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

async function sendViaResend({ to, subject, text, html, from }) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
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
  const apiKey = String(process.env.BREVO_API_KEY || '').trim();
  const senderEmail = extractEmailAddress(from || process.env.SMTP_USER || 'no-reply@edufills.com');
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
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
    throw new Error(data?.message || `Brevo email failed (${res.status})`);
  }
  return data;
}

function isEmailTransportConfigured() {
  return Boolean(
    String(process.env.RESEND_API_KEY || '').trim() ||
      String(process.env.BREVO_API_KEY || '').trim() ||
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
  if (String(process.env.SMTP_USER || '').trim() && String(process.env.SMTP_PASS || '').trim()) {
    return sendViaSmtp({ to: cleanTo, subject, text, html, from });
  }

  const err = new Error(
    'Email OTP service is not configured on the server yet. Please set SMTP_USER + SMTP_PASS (or RESEND_API_KEY / BREVO_API_KEY) in server environment variables.'
  );
  err.code = 'EMAIL_SERVICE_UNCONFIGURED';
  throw err;
}

module.exports = {
  isEmailTransportConfigured,
  sendTransactionalEmail,
};
