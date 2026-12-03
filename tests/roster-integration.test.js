'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

test('roster login codes, approvals, preferences and broadcasts survive a restart', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tvesh-roster-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mail = [];
  let mailFailure = false;
  const brevo = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    mail.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(mailFailure ? 503 : 201, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  brevo.listen(0, '127.0.0.1');
  await once(brevo, 'listening');
  t.after(() => brevo.close());
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(stop);
  const portServer = createServer().listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  async function start() {
    child = spawn(process.execPath, ['server.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'fixture-admin',
        DATA_FILE: path.join(dir, 'state.json'), DATABASE_URL: process.env.TVE_TEST_DATABASE_URL || '',
        BREVO_API_KEY: 'fixture-key', BREVO_BASE: 'http://127.0.0.1:' + brevo.address().port,
        MAIL_FROM: '', MAIL_FROM_EMAIL: 'sender@example.test', PUBLIC_URL: 'https://example.test' }
    });
    for (let i = 0; i < 140; i++) {
      if (child.exitCode !== null) throw new Error('Application exited before it became ready.');
      try { if ((await fetch(base + '/healthz')).ok) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Application did not become ready.');
  }
  const req = async (route, data, headers = {}) => {
    const response = await fetch(base + '/api/' + route, { method: data === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
    const body = route.includes('export?') && response.ok ? await response.text() : await response.json();
    return { status: response.status, body };
  };
  const admin = (route, data) => req('admin/' + route, data, { 'x-admin-key': 'fixture-admin' });
  const action = (action, args) => admin('roster/action', { action, ...args });
  const row = async (collegeId) => (await admin('roster')).body.roster.find(r => r.collegeId === collegeId);
  const login = (userId, pin) => req('login', { userId, pin });
  const alice = { name: 'Alice Fixture', email: 'alicefixture@gmail.com', collegeId: 'ROSTER-A' };
  await start();
  assert.equal((await req('admin/roster')).status, 401);
  assert.equal((await req('signup', alice)).status, 403);
  assert.equal((await admin('roster/import', { csv: 'Name,Gmail,College ID,Team\nAlice Fixture,alice.fixture@gmail.com,ROSTER-A,Red' })).body.added, 1);
  await action('setSignup', { open: true });
  assert.equal((await req('signup', { ...alice, collegeId: 'UNKNOWN' })).status, 404);
  assert.equal((await action('testMail', { to: 'operator@example.test' })).status, 200);
  assert.equal((await req('signup', alice)).body.status, 'sent');
  assert.equal((await req('signup', alice)).body.status, 'cooldown');
  const first = await row(alice.collegeId);
  assert.match(first.code, /^\d{6}$/);
  assert.equal(mail.at(-1).path, '/v3/smtp/email');
  assert.equal(mail.at(-1).body.sender.email, 'sender@example.test');
  assert.ok(mail.at(-1).body.textContent.includes(first.code));
  assert.equal((await login(' roster-a ', first.code)).status, 200);
  assert.equal((await admin('action', { action: 'setAccessMode', mode: 'invite' })).status, 200);
  assert.equal((await login(alice.email, first.code)).status, 200);
  const session = (await login(first.userId, first.code)).body.token;
  assert.ok(session);
  assert.equal((await admin('action', { action: 'resetPin', id: first.userId })).status, 400);
  await action('setMode', { mode: 'roster+pending' });
  const signup = (email, collegeId) => req('signup', { name: 'Pending Fixture', email, collegeId });
  assert.equal((await signup('otherfixture@gmail.com', 'ROSTER-A')).body.status, 'pending');
  const pending = async (id) => (await admin('roster')).body.pending.find(r => r.collegeId === id);
  assert.equal((await action('approve', { id: (await pending('ROSTER-A')).id })).status, 409);
  assert.equal((await action('reject', { id: (await pending('ROSTER-A')).id })).status, 200);
  await signup('bobfixture@gmail.com', 'PENDING-B');
  await signup('carolfixture@gmail.com', 'PENDING-C');
  mailFailure = true;
  assert.equal((await action('approve', { id: (await pending('PENDING-B')).id })).body.emailed, false);
  await stop();
  await start();
  assert.ok(await pending('PENDING-C'));
  assert.equal((await admin('roster')).body.signupMode, 'roster+pending');
  assert.equal((await admin('roster')).body.signupOpen, true);
  assert.equal((await row(alice.collegeId)).code, first.code);
  assert.equal((await login('PENDING-B', (await row('PENDING-B')).code)).status, 200);
  mailFailure = false;
  assert.equal((await action('resend', { id: first.id })).body.code, first.code);
  const active = (await login(alice.collegeId, first.code)).body.token;
  const headers = { 'x-token': active };
  const reset = await action('resetCode', { id: first.id });
  assert.notEqual(reset.body.code, first.code);
  assert.equal((await req('me', undefined, headers)).status, 401);
  assert.equal((await login(alice.collegeId, first.code)).status, 400);
  assert.ok((await admin('export?type=codes')).body.includes(reset.body.code));
  assert.equal((await admin('broadcast', { message: 'Red team only', team: 'Red', banner: true })).body.sent, 1);
  assert.notEqual((await admin('state')).body.config.announcement, 'Red team only');
  assert.equal((await admin('broadcast', { message: 'Welcome', banner: true })).body.sent, 2);
  const newSession = { 'x-token': (await login(alice.email, reset.body.code)).body.token };
  const before = (await req('me', undefined, newSession)).body;
  assert.equal(before.unreadNotices, 2);
  for (let i = 0; i < 40 && !mail.some(m => m.body.textContent === 'Red team only'); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(mail.filter(m => m.body.textContent === 'Red team only').map(m => m.body.to[0].email), ['alice.fixture@gmail.com']);
  await req('notifications', { muted: true, readThrough: before.notifs[0].id }, newSession);
  await stop();
  await start();
  const newToken = (await login(alice.collegeId, reset.body.code)).body.token;
  const after = (await req('me', undefined, { 'x-token': newToken })).body;
  assert.equal(after.noticeMuted, true);
  assert.equal(after.unreadNotices, 0);
  assert.equal(after.notifs[0].msg, 'Welcome');
  assert.equal((await admin('state')).body.config.announcement, 'Welcome');
});
