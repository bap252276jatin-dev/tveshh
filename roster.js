'use strict';
/* Roster, signup, approval, emailed login codes and broadcast notifications.
   Installed from server.js:  const roster = require('./roster').install(app, ctx);  */
const crypto = require('crypto');
const mailer = require('./mailer');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Gmail ignores dots and +tags, so john.doe+x@gmail.com and johndoe@gmail.com are the same inbox.
function emailKey(e) {
  e = String(e || '').trim().toLowerCase();
  const m = e.match(/^([^@]+)@(.+)$/);
  if (!m) return e;
  let local = m[1], domain = m[2];
  if (domain === 'gmail.com' || domain === 'googlemail.com') { local = local.split('+')[0].replace(/\./g, ''); domain = 'gmail.com'; }
  return local + '@' + domain;
}
const validGmail = (email) => EMAIL_RE.test(email) && /^[a-z0-9]+@gmail\.com$/.test(emailKey(email));
const cidKey = (s) => String(s || '').toUpperCase().replace(/\s+/g, '').slice(0, 30);
const maskEmail = (e) => String(e).replace(/^(.)[^@]*(@.*)$/, '$1***$2');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const code6 = () => String(crypto.randomInt(100000, 1000000));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  text = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',' || ch === '\t' || ch === ';') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((c) => c.trim())) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell); if (row.some((c) => c.trim())) rows.push(row);
  return rows.map((r) => r.map((c) => c.trim()));
}

function install(app, ctx) {
  const DB = ctx.DB;
  const hits = new Map();
  function limited(key, max, ms) {
    const now = Date.now(), a = (hits.get(key) || []).filter((t) => now - t < ms);
    if (a.length >= max) return true;
    hits.set(key, [...a, now]);
    return false;
  }
  setInterval(() => { const now = Date.now(); hits.forEach((a, k) => { if (!a.some((t) => now - t < 3600000)) hits.delete(k); }); }, 600000).unref();
  const nextId = (prefix, list) => {
    let max = 0; list.forEach((x) => { const n = parseInt(String(x.id).slice(1), 10); if (n > max) max = n; });
    return prefix + String(max + 1).padStart(4, '0');
  };
  const findRoster = (email, cid) => DB.roster.find((r) => emailKey(r.email) === emailKey(email) && cidKey(r.collegeId) === cidKey(cid));
  const asyncRoute = (handler) => (req, res) => {
    void handler(req, res).catch(() => res.status(503).json({ error: 'Could not save changes. Check current state before retrying.' }));
  };
  function siteUrl() {
    try {
      const url = new URL(process.env.PUBLIC_URL);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
    } catch { return ''; }
  }
  const reservedId = (cid) => /^TV-\d+$/.test(cid);
  const accountClash = (email, cid, userId) => Object.values(DB.users).some((u) => u.id !== userId &&
    ((u.email && emailKey(u.email) === emailKey(email)) || (u.collegeId && cidKey(u.collegeId) === cid)));
  const rosterClash = (email, cid) => DB.roster.some((r) =>
    (emailKey(r.email) === emailKey(email)) !== (cidKey(r.collegeId) === cid));

  function ensureUser(entry) {
    let u = entry.userId && DB.users[entry.userId];
    if (!u) {
      u = ctx.makeUser(entry.name, entry.team, code6());
      u.email = entry.email; u.collegeId = entry.collegeId;
      entry.userId = u.id;
      ctx.audit('SIGNUP', u.id + ' (' + u.name + ') created from roster');
    }
    return u;
  }

  async function sendCredentials(entry, u) {
    await ctx.persistState();
    const pin = u.pin;
    const url = siteUrl();
    const html = '<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#14171f">' +
      '<h2 style="margin:0 0 8px">Welcome to TveshDalal</h2><p>Hi ' + esc(u.name) + ', your approved login details for the stock market competition:</p>' +
      '<table style="border-collapse:collapse;margin:14px 0"><tr><td style="padding:6px 14px 6px 0;color:#6b7280">User ID</td><td style="font-size:20px;font-weight:bold">' + esc(u.id) + '</td></tr>' +
      '<tr><td style="padding:6px 14px 6px 0;color:#6b7280">Login code</td><td style="font-size:20px;font-weight:bold;letter-spacing:2px">' + esc(pin) + '</td></tr></table>' +
      '<p>Log in ' + (url ? 'at <a href="' + esc(url) + '">' + esc(url) + '</a>' : 'on the competition site') + ' with your User ID, College ID or Gmail and this code.</p>' +
      '<p style="color:#6b7280;font-size:13px">Keep it private. This code stays the same unless the organisers reset it.</p></div>';
    const text = 'Welcome to TveshDalal, ' + u.name + '.\nUser ID: ' + u.id + '\nLogin code: ' + pin + '\nLog in at ' + (url || 'the competition site') + ' with your User ID, College ID or Gmail and this code.\nKeep it private. The code stays the same unless the organisers reset it.';
    const r = await mailer.sendMail({ to: entry.email, name: u.name, subject: 'Your TveshDalal login code', html: html, text: text });
    if (pin !== u.pin) return { ok: false, error: 'The code changed during delivery. Resend the current code.' };
    entry.attempts = (entry.attempts || 0) + 1;
    if (r.ok) { entry.status = 'sent'; entry.sentAt = Date.now(); entry.lastError = ''; }
    else { entry.status = 'failed'; entry.lastError = r.error; }
    await ctx.persistState();
    return r;
  }

  /* ---------------- public: signup ---------------- */
  app.post('/api/signup', asyncRoute(async (req, res) => {
    const ip = ctx.clientIp(req);
    if (limited('su:' + ip, 12, 600000)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
    if (DB.config.signupOpen === false) return res.status(403).json({ error: 'Sign up is closed right now. Please contact the organisers.' });
    const b = req.body || {};
    const name = ctx.cleanName(b.name);
    const email = String(b.email || '').trim().slice(0, 120);
    const cid = cidKey(b.collegeId);
    if (name.length < 2) return res.status(400).json({ error: 'Please enter your full name.' });
    if (!validGmail(email)) return res.status(400).json({ error: 'Please enter a valid Gmail address.' });
    if (cid.length < 2 || reservedId(cid)) return res.status(400).json({ error: 'Please enter your college ID.' });

    const entry = findRoster(email, cid);
    if (entry) {
      if (limited('mail:' + emailKey(entry.email), 1, 120000)) return res.json({ ok: true, status: 'cooldown', message: 'A code was requested recently. Check your inbox and spam folder, or try again after 2 minutes.' });
      const u = ensureUser(entry);
      if (u.disabled) return res.status(403).json({ error: 'This account is disabled. Contact the organisers.' });
      const r = await sendCredentials(entry, u);
      if (!r.ok) return res.status(502).json({ error: 'Your account is ready but the email could not be sent right now. Please ask the organisers to share your code.' });
      return res.json({ ok: true, status: 'sent', message: 'Your login code was sent to ' + maskEmail(entry.email) + '. Check your inbox and spam folder.' });
    }
    if (DB.config.signupMode === 'roster') return res.status(404).json({ error: 'Your Gmail and college ID are not in the participant list. Please contact the organisers.' });
    const dup = DB.pending.find((p) => emailKey(p.email) === emailKey(email) && cidKey(p.collegeId) === cid);
    if (!dup) {
      if (DB.pending.length >= 500) return res.status(429).json({ error: 'Too many pending requests. Please contact the organisers.' });
      DB.pending.push({ id: 'P' + crypto.randomUUID(), name: name, email: email, collegeId: cid, t: Date.now(), ip: ip });
    }
    res.json({ ok: true, status: 'pending', message: 'You are not in the list yet. Your request was sent to the organisers. You will get your code by email once approved.' });
  }));

  /* ---------------- admin ---------------- */
  const view = (r) => {
    const u = r.userId && DB.users[r.userId];
    return { id: r.id, name: r.name, email: r.email, collegeId: r.collegeId, team: u?.team ?? r.team ?? '', status: u ? (r.status || 'new') : 'new', userId: u ? u.id : null, code: u ? u.pin : null, sentAt: r.sentAt || 0, lastError: r.lastError || '', online: false };
  };
  app.get('/api/admin/roster', ctx.adminAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const list = DB.roster.map(view);
    res.json({
      signupOpen: DB.config.signupOpen !== false, signupMode: DB.config.signupMode || 'roster+pending',
      mail: { configured: mailer.configured() },
      roster: list, pending: DB.pending,
      stats: { total: list.length, registered: list.filter((x) => x.userId).length, sent: list.filter((x) => x.status === 'sent').length, failed: list.filter((x) => x.status === 'failed').length, pending: DB.pending.length }
    });
  });

  app.post('/api/admin/roster/import', ctx.adminAuth, (req, res) => {
    const rows = parseCsv((req.body || {}).csv);
    if (!rows.length) return res.status(400).json({ error: 'The file is empty.' });
    let cols = { name: 0, email: 1, cid: 2, team: 3 }, start = 0;
    const head = rows[0].map((c) => c.toLowerCase());
    if (head.some((c) => /^(?:g?mail|e-?mail(?: address)?)$/.test(c))) {
      const find = (rx) => head.findIndex((c) => rx.test(c));
      cols = { name: find(/name|student/), email: find(/mail/), cid: find(/college|roll|enrol|student ?id|^id$|admission|reg/), team: find(/team|group|class|section/) };
      if (cols.name < 0) cols.name = 0;
      start = 1;
      if (cols.cid < 0) return res.status(400).json({ error: 'Could not find a College ID column. Name it "College ID" or "Roll No".' });
    }
    let added = 0, updated = 0; const skipped = [];
    rows.slice(start, start + 2000).forEach((r, i) => {
      const line = i + 1 + start, name = ctx.cleanName(r[cols.name]), email = String(r[cols.email] || '').trim(), cid = cidKey(r[cols.cid]), team = ctx.cleanName(cols.team >= 0 ? r[cols.team] : '');
      if (!name || !validGmail(email) || cid.length < 2 || reservedId(cid)) { skipped.push('Line ' + line + ': missing or invalid name, email or college ID'); return; }
      const same = DB.roster.find((x) => emailKey(x.email) === emailKey(email));
      const clash = DB.roster.find((x) => cidKey(x.collegeId) === cid && emailKey(x.email) !== emailKey(email));
      if (clash || accountClash(email, cid, same?.userId)) { skipped.push('Line ' + line + ': college ID ' + cid + ' already belongs to another email'); return; }
      if (same) { if (!same.userId) { same.name = name; same.collegeId = cid; same.team = team; } updated++; return; }
      DB.roster.push({ id: nextId('R', DB.roster), name: name, email: email, collegeId: cid, team: team, userId: null, status: 'new', sentAt: 0, lastError: '', attempts: 0 });
      added++;
    });
    ctx.audit('ROSTER', 'Imported roster: ' + added + ' added, ' + updated + ' already present, ' + skipped.length + ' skipped');
    res.json({ ok: true, added: added, updated: updated, skipped: skipped.slice(0, 50), skippedCount: skipped.length });
  });

  app.post('/api/admin/roster/action', ctx.adminAuth, asyncRoute(async (req, res) => {
    const b = req.body || {}, fail = (m, c) => res.status(c || 400).json({ error: m });
    const entry = DB.roster.find((r) => r.id === b.id);
    switch (b.action) {
      case 'setSignup': DB.config.signupOpen = !!b.open; return res.json({ ok: true });
      case 'setMode':
        if (b.mode !== 'roster' && b.mode !== 'roster+pending') return fail('Invalid mode.');
        DB.config.signupMode = b.mode; return res.json({ ok: true });
      case 'testMail': {
        const to = String(b.to || '').trim();
        if (!EMAIL_RE.test(to)) return fail('Enter a valid email address.');
        const r = await mailer.sendMail({ to: to, subject: 'TveshDalal test email', html: '<p>Email sending from TveshDalal works.</p>', text: 'Email sending from TveshDalal works.' });
        return r.ok ? res.json({ ok: true }) : fail(r.error, 502);
      }
      case 'remove':
        if (!entry) return fail('Not found.', 404);
        if (entry.userId && DB.users[entry.userId]) return fail('Disable the linked account instead.');
        DB.roster = DB.roster.filter((r) => r !== entry); return res.json({ ok: true });
      case 'resend': case 'resetCode': {
        if (!entry) return fail('Not found.', 404);
        const u = ensureUser(entry);
        if (b.action === 'resetCode') { let pin; do { pin = code6(); } while (pin === u.pin); u.pin = pin; ctx.killSessions(u.id); ctx.audit('USER', 'Login code reset for ' + u.id); }
        const r = await sendCredentials(entry, u);
        return res.json({ ok: true, emailed: r.ok, error: r.ok ? '' : r.error, code: u.pin });
      }
      case 'approve': {
        const p = DB.pending.find((x) => x.id === b.id);
        if (!p) return fail('Request not found.', 404);
        let e = findRoster(p.email, p.collegeId);
        if (rosterClash(p.email, cidKey(p.collegeId)) || accountClash(p.email, cidKey(p.collegeId), e?.userId)) return fail('Gmail or College ID already belongs to another participant.', 409);
        if (!e) { e = { id: nextId('R', DB.roster), name: p.name, email: p.email, collegeId: cidKey(p.collegeId), team: '', userId: null, status: 'new', sentAt: 0, lastError: '', attempts: 0 }; DB.roster.push(e); }
        DB.pending = DB.pending.filter((x) => x !== p);
        const u = ensureUser(e);
        const r = await sendCredentials(e, u);
        return res.json({ ok: true, emailed: r.ok, error: r.ok ? '' : r.error, code: u.pin });
      }
      case 'reject': {
        const before = DB.pending.length;
        DB.pending = DB.pending.filter((x) => x.id !== b.id);
        return DB.pending.length < before ? res.json({ ok: true }) : fail('Request not found.', 404);
      }
      case 'sendAll': {
        const todo = DB.roster.filter((r) => !r.userId).slice(0, 40);
        let sent = 0, failed = 0;
        for (const e of todo) {
          const r = await sendCredentials(e, ensureUser(e));
          if (r.ok) sent++; else failed++;
          await sleep(300);
        }
        return res.json({ ok: true, sent: sent, failed: failed, remaining: DB.roster.filter((r) => !r.userId).length });
      }
      default: return fail('Unknown action.');
    }
  }));

  app.post('/api/admin/broadcast', ctx.adminAuth, (req, res) => {
    const b = req.body || {};
    const msg = ctx.cleanText(b.message, 200);
    if (!msg) return res.status(400).json({ error: 'Type a message first.' });
    const team = ctx.cleanName(b.team).toLowerCase();
    let n = 0;
    Object.keys(DB.users).forEach((k) => {
      const u = DB.users[k];
      if (u.disabled || (team && String(u.team || '').toLowerCase() !== team)) return;
      ctx.notify(u, msg, 'broadcast'); n++;
    });
    if (b.banner && !team) DB.config.announcement = msg;
    ctx.audit('NOTIFY', 'Broadcast to ' + n + ' participants' + (team ? ' (team ' + team + ')' : '') + ': ' + msg);
    res.json({ ok: true, sent: n });
  });

  // Lets people log in with their college ID or Gmail instead of the TV- number.
  function resolve(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const up = s.toUpperCase();
    if (Object.hasOwn(DB.users, up)) return up;
    const byEmail = s.indexOf('@') > 0;
    const u = Object.values(DB.users).find((r) => byEmail ? r.email && emailKey(r.email) === emailKey(s) : r.collegeId && cidKey(r.collegeId) === cidKey(s));
    return u?.id ?? null;
  }
  return { resolve: resolve };
}

module.exports = { install, parseCsv, emailKey };
