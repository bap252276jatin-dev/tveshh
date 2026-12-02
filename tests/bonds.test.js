'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('mock bonds trade, settle once and survive restart and legacy restore', { timeout: 40000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tvesh-bonds-'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const headers = { 'Content-Type': 'application/json', 'x-admin-key': 'test-admin' };
  let child;
  const stop = async () => {
    if (!child || child.exitCode !== null) return;
    const done = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM'); await done;
  };
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, PORT: String(port), DATA_FILE: path.join(dir, 'data.json'), ADMIN_PASSWORD: 'test-admin' }, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/healthz')).ok) return; } catch (_) {}
      if (child.exitCode !== null) throw new Error('Test server exited during startup');
      await delay(50);
    }
    throw new Error('Test server did not start');
  }
  async function req(route, body, auth = headers) {
    const res = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  }
  const action = (body) => req('/api/admin/action', body);
  await start();
  const madeUser = await action({ action: 'createUser', name: 'Synthetic Trader' });
  const user = madeUser.json.created[0];
  const login = await req('/api/login', { userId: user.id, pin: user.pin });
  const auth = { 'Content-Type': 'application/json', 'x-token': login.json.token };
  await action({ action: 'market', open: true });
  let quotes = (await req('/api/quotes?syms=MOCK-GSEC,MOCK-TBILL,MOCK-CORP,MOCK-SGB')).json.items;
  assert.equal(quotes.length, 4);
  assert.equal(quotes.find((x) => x.sym === 'MOCK-TBILL').coupon, 0);
  const price = quotes[0].ltp;
  await action({ action: 'setBondRate', rate: 7.5 });
  quotes = (await req('/api/quotes?syms=MOCK-GSEC')).json.items;
  assert.ok(quotes[0].ltp < price);
  await action({ action: 'news', headline: 'Mock rate change', target: 'ALL', pct: 0, bondRateChange: 0.25 });
  assert.equal((await req('/api/admin/state')).json.config.bondRate, 7.75);
  const future = `${new Date().getUTCFullYear() + 2}-12-01`;
  assert.equal((await action({ action: 'createBond', sym: 'MOCK-GSEC', name: 'Duplicate', type: 'G-SEC', face: 1000, coupon: 7, yield: 7, maturity: future })).status, 400);
  assert.equal((await action({ action: 'createBond', sym: 'BAD-TBILL', name: 'T bill', type: 'T-BILL', face: 1000, coupon: 2, yield: 7, maturity: future })).status, 400);
  assert.equal((await action({ action: 'createBond', sym: 'TEST-BOND', name: 'Test bond', type: 'CORPORATE', face: 1000, coupon: 10, yield: 8, maturity: future })).status, 200);
  assert.equal((await req('/api/trade', { sym: 'TEST-BOND', side: 'BUY', product: 'MIS', qty: 1 }, auth)).status, 400);
  assert.equal((await req('/api/trade', { sym: 'TEST-BOND', side: 'BUY', product: 'CNC', qty: 2 }, auth)).status, 200);
  assert.equal((await req('/api/trade', { sym: 'TEST-BOND', side: 'SELL', product: 'CNC', qty: 3 }, auth)).status, 400);
  let backup = (await req('/api/admin/backup')).json;
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  let bond = backup.bonds.find((x) => x.sym === 'TEST-BOND'); bond.nextCoupon = today;
  const cash = backup.users[user.id].cash;
  assert.equal((await req('/api/admin/restore', { data: backup })).status, 200);
  await delay(3500);
  backup = (await req('/api/admin/backup')).json;
  assert.equal(backup.users[user.id].couponIncome, 100);
  assert.equal(backup.users[user.id].cash, Math.round((cash + 100) * 100) / 100);
  assert.notEqual(backup.bonds.find((x) => x.sym === 'TEST-BOND').nextCoupon, today);
  bond = backup.bonds.find((x) => x.sym === 'TEST-BOND'); bond.maturity = today; bond.nextCoupon = today;
  const beforeMaturity = backup.users[user.id].cash;
  assert.equal((await req('/api/admin/restore', { data: backup })).status, 200);
  await delay(3500);
  backup = (await req('/api/admin/backup')).json;
  assert.equal(backup.users[user.id].couponIncome, 200);
  assert.equal(backup.users[user.id].cash, Math.round((beforeMaturity + 2100) * 100) / 100);
  assert.equal(backup.users[user.id].positions['TEST-BOND|CNC'], undefined);
  assert.equal(backup.bonds.find((x) => x.sym === 'TEST-BOND').matured, true);
  assert.ok(backup.users[user.id].trades.some((x) => x.type === 'MATURITY'));
  await stop(); await start(); await delay(3500);
  backup = (await req('/api/admin/backup')).json;
  assert.equal(backup.users[user.id].couponIncome, 200);
  assert.equal(backup.users[user.id].couponPayments.length, 2);
  const legacy = structuredClone(backup); delete legacy.bonds; delete legacy.config.bondRate;
  legacy.users[user.id].positions['MOCK-GSEC|CNC'] = { sym: 'MOCK-GSEC', product: 'CNC', qty: 2, avg: 50, margin: 0 };
  legacy.market.push({ sym: 'MOCK-GSEC', name: 'Legacy IPO', price: 60, open: 50, high: 60, low: 50, hi52: 60, lo52: 50, base: 60, ipo: true });
  assert.equal((await req('/api/admin/restore', { data: legacy })).status, 200);
  assert.equal((await req('/api/quotes?syms=MOCK-GSEC')).json.items[0].name, 'Legacy IPO');
  const migrated = (await req('/api/admin/backup')).json;
  assert.equal(migrated.users[user.id].positions['MOCK-GSEC|CNC'].qty, 2);
  assert.equal(migrated.bonds.some((x) => x.sym === 'MOCK-GSEC'), false);
  assert.equal((await req('/api/market?n500=1&limit=1')).json.total, 498);
});
