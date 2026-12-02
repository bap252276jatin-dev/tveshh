'use strict';
/* Sends email through Brevo's HTTPS API (Render's free plan blocks SMTP ports).
   Environment variables: BREVO_API_KEY, MAIL_FROM (a sender verified in Brevo), MAIL_FROM_NAME (optional). */
const base = () => process.env.BREVO_BASE || 'https://api.brevo.com';
const sender = () => process.env.MAIL_FROM || process.env.MAIL_FROM_EMAIL || process.env.BREVO_SENDER_EMAIL;
const configured = () => !!(process.env.BREVO_API_KEY && sender());

async function sendMail(m) {
  if (!configured()) return { ok: false, error: 'Email is not set up. Add BREVO_API_KEY and MAIL_FROM in Render Environment.' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(base() + '/v3/smtp/email', {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: sender(), name: process.env.MAIL_FROM_NAME || 'TveshDalal' },
        to: [m.name ? { email: m.to, name: String(m.name).slice(0, 60) } : { email: m.to }],
        subject: m.subject, htmlContent: m.html, textContent: m.text
      })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: 'Email service rejected the request (HTTP ' + r.status + ').' };
    return { ok: true, id: j.messageId || null };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'Email service timed out.' : 'Email service is unavailable.' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { sendMail, configured };
