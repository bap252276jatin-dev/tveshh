'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

test('team allocation, 2× margin, fees and circuit halts protect all order paths', { timeout: 35_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tvesh-rules-'));
  const clock = path.join(dir, 'time');
  let now = Date.parse('2026-12-01T06:00:00Z');
  await writeFile(clock, String(now));
  const preload = path.join(dir, 'clock.cjs');
  await writeFile(preload, `const fs=require('node:fs'); Date.now=()=>Number(fs.readFileSync(${JSON.stringify(clock)},'utf8'));`);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit'); child.kill(); await exit;
  }
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'), env: {
      ...process.env, PORT: String(port), ADMIN_PASSWORD: 'test-admin', DATA_FILE: path.join(dir, 'state.json'),
      DATABASE_URL: '', BREVO_API_KEY: '', STAGE_RSS_DISABLED: '1', NODE_OPTIONS: '--require=' + preload
    }});
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('Server exited during startup.');
      try { if ((await fetch(base + '/healthz')).ok) return; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw Error('Server startup timeout.');
  }
  const request = async (route, body, headers = {}) => {
    const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const adminHeaders = { 'x-admin-key': 'test-admin' };
  const admin = (action, extra) => request('/api/admin/action', { action, ...extra }, adminHeaders);
  const me = (token) => request('/api/me', undefined, { 'x-token': token });
  const trade = (token, fields) => request('/api/trade', fields, { 'x-token': token });
  const quote = async (sym) => (await request('/api/quotes?syms=' + sym)).body.items[0];
  const createUser = async (name, team) => {
    const user = (await admin('createUser', { name, team })).body.created[0];
    const token = (await request('/api/login', { userId: user.id, pin: user.pin })).body.token;
    return { ...user, token };
  };
  await start();
  const alice = await createUser('Alice', 'Team Alpha');
  const bob = await createUser('Bob', 'team alpha');
  const carol = await createUser('Carol', '');
  assert.equal((await admin('setConfig', { allocationLimit: 0.35 })).status, 400);
  assert.equal((await admin('setConfig', { allocationLimit: 0.3 })).status, 200);
  await admin('market', { open: true });
  await admin('setRound', { round: 'all', minutes: 0 });

  let rel = await quote('RELIANCE');
  const qty = Math.floor(380_000 / (rel.ltp * 1.0002));
  const aliceBuy = await trade(alice.token, { sym: 'RELIANCE', side: 'BUY', product: 'CNC', qty });
  assert.equal(aliceBuy.status, 200);
  const turn = aliceBuy.body.trade.value;
  const brokerage = turn * 0.001, txn = turn * 0.0000345, stt = turn * 0.001;
  assert.equal(aliceBuy.body.trade.fees, Math.round((brokerage + stt + txn + (brokerage + txn) * 0.18) * 100) / 100);
  const excess = await trade(bob.token, { sym: 'RELIANCE', side: 'BUY', product: 'MIS', qty: Math.ceil(250_000 / rel.ltp) });
  assert.equal(excess.status, 400);
  assert.match(excess.body.error, /30%.*team/);
  // A new independent participant has their own allocation.
  assert.equal((await trade(carol.token, { sym: 'RELIANCE', side: 'BUY', product: 'CNC', qty: Math.floor(100_000 / rel.ltp) })).status, 200);

  // A pending order must pass the allocation check again when it executes.
  const pending = await trade(bob.token, { sym: 'RELIANCE', side: 'BUY', product: 'CNC',
    type: 'LIMIT', qty: Math.ceil(250_000 / rel.ltp), price: Math.floor(rel.ltp * 0.99 * 100) / 100 });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.executed, false);
  await admin('news', { headline: 'small adjustment', target: 'RELIANCE', pct: -2 });
  await new Promise((resolve) => setTimeout(resolve, 3500));
  const queued = (await me(bob.token)).body.orders.find((o) => o.id === pending.body.order.id);
  assert.equal(queued.status, 'REJECTED');
  assert.match(queued.reason, /30%.*team/);
  await admin('setConfig', { allocationLimit: 0.4 });
  rel = await quote('RELIANCE');
  assert.equal((await trade(alice.token, { sym: 'RELIANCE', side: 'BUY', product: 'CNC', qty: Math.floor(300_000 / rel.ltp) })).status, 200);
  await admin('setConfig', { allocationLimit: 0.3 });
  assert.equal((await trade(alice.token, { sym: 'RELIANCE', side: 'BUY', product: 'CNC', qty: 1 })).status, 400);
  assert.equal((await trade(alice.token, { sym: 'RELIANCE', side: 'SELL', product: 'CNC', qty: 1, reduceOnly: true })).status, 200);

  // New MIS orders use half of the position notional as margin.
  const futures = await trade(carol.token, { sym: 'NIFTY-FUT', side: 'BUY', product: 'MIS', qty: 1 });
  assert.equal(futures.status, 200);
  let portfolio = (await me(carol.token)).body;
  assert.equal(portfolio.leverage, 2);
  const position = portfolio.positions.find((p) => p.sym === 'NIFTY-FUT');
  assert.ok(Math.abs(position.margin - futures.body.trade.value / 2) < 0.02);
  const sellFuture = await trade(carol.token, { sym: 'NIFTY-FUT', side: 'SELL', product: 'MIS', qty: 1, reduceOnly: true });
  assert.equal(sellFuture.status, 200);
  assert.ok(sellFuture.body.trade.fees > 0);
  portfolio = (await me(carol.token)).body;
  assert.ok(portfolio.feesPaid >= futures.body.trade.fees + sellFuture.body.trade.fees);
  const tcs = await quote('TCS');
  const leveraged = await trade(carol.token, { sym: 'TCS', side: 'BUY', product: 'MIS', qty: Math.floor(280_000 / tcs.ltp) });
  assert.equal(leveraged.status, 200);
  for (const pct of [-25, -25, -10]) await admin('news', { headline: 'Margin stress', target: 'TCS', pct });
  assert.equal((await quote('TCS')).circuit.direction, 'lower');
  await new Promise((resolve) => setTimeout(resolve, 3200));
  portfolio = (await me(carol.token)).body;
  assert.ok(!portfolio.positions.some((p) => p.sym === 'TCS'), 'risk square-off still executes during circuit');
  assert.ok(portfolio.trades.some((entry) => entry.sym === 'TCS' && entry.note === 'MARGIN CALL'));

  rel = await quote('RELIANCE');
  const stopOrder = await trade(alice.token, { sym: 'RELIANCE', side: 'SELL', product: 'CNC',
    type: 'SL', qty: 1, trigger: Math.floor(rel.ltp * 0.9 * 100) / 100, reduceOnly: true });
  assert.equal(stopOrder.status, 200);
  assert.equal(stopOrder.body.executed, false);
  await admin('news', { headline: 'Circuit test', target: 'RELIANCE', pct: -25 });
  rel = await quote('RELIANCE');
  assert.equal(rel.circuit.direction, 'lower');
  assert.equal(rel.circuit.until, now + 300_000);
  assert.match((await trade(alice.token, { sym: 'RELIANCE', side: 'SELL', product: 'CNC', qty: 1, reduceOnly: true })).body.error, /Lower circuit/);
  assert.equal((await trade(alice.token, { sym: 'HDFCBANK', side: 'BUY', product: 'CNC', qty: 1 })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal((await me(alice.token)).body.orders.find((o) => o.id === stopOrder.body.order.id).status, 'OPEN');
  await stop();
  await start();
  assert.equal((await quote('RELIANCE')).circuit.until, now + 300_000);
  const restarted = (await request('/api/login', { userId: alice.id, pin: alice.pin })).body.token;
  await admin('market', { open: true });
  now += 300_000;
  await writeFile(clock, String(now));
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal((await me(restarted)).body.orders.find((o) => o.id === stopOrder.body.order.id).status, 'EXECUTED');
  assert.equal((await quote('RELIANCE')).circuit, null);
  // A stock still outside the same band resumes without immediately halting again.
  assert.equal((await trade(restarted, { sym: 'RELIANCE', side: 'SELL', product: 'CNC', qty: 1, reduceOnly: true })).status, 200);
  await admin('news', { headline: 'back inside', target: 'RELIANCE', pct: 25 });
  await admin('news', { headline: 'cross again', target: 'RELIANCE', pct: -25 });
  assert.equal((await quote('RELIANCE')).circuit.direction, 'lower');
  await admin('setRound', { round: 'all', minutes: 0 });
  assert.equal((await quote('RELIANCE')).circuit, null);
  await admin('news', { headline: 'Upper circuit', target: 'RELIANCE', pct: 25 });
  assert.equal((await quote('RELIANCE')).circuit.direction, 'upper');

  // Migrated 5× positions retain their old reserved margin when closed.
  const backup = (await request('/api/admin/backup', undefined, adminHeaders)).body;
  const lastFuture = await quote('NIFTY-FUT');
  const legacyMargin = lastFuture.ltp * lastFuture.lot / 5;
  const legacy = backup.users[carol.id];
  legacy.cash -= legacyMargin;
  legacy.positions['NIFTY-FUT|MIS'] = { sym: 'NIFTY-FUT', product: 'MIS', qty: 1, avg: lastFuture.ltp, margin: legacyMargin };
  assert.equal((await request('/api/admin/restore', { data: backup }, adminHeaders)).status, 200);
  const newCarol = (await request('/api/login', { userId: carol.id, pin: carol.pin })).body.token;
  const beforeClose = (await me(newCarol)).body;
  assert.ok(Math.abs(beforeClose.marginUsed - legacyMargin) < 0.01);
  await admin('market', { open: true });
  const closeLegacy = await trade(newCarol, { sym: 'NIFTY-FUT', side: 'SELL', product: 'MIS', qty: 1, reduceOnly: true });
  assert.equal(closeLegacy.status, 200);
  const afterClose = (await me(newCarol)).body;
  assert.ok(Math.abs(afterClose.cash - (beforeClose.cash + legacyMargin + closeLegacy.body.trade.pnl - closeLegacy.body.trade.fees)) < 0.04);
});
