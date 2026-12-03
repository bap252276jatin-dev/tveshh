'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parseHeadlines, createHeadlineFeed, tagHeadline, stageSchedule, createRankTracker } = require('../stage');

test('stage calendar uses IST and preserves the configured square-off time', () => {
  const day = Date.parse('2026-12-01T04:00:00Z');
  assert.deepEqual(stageSchedule(day, '15:15'), {
    weekday: true,
    openAt: Date.parse('2026-12-01T03:45:00Z'),
    squareAt: Date.parse('2026-12-01T09:45:00Z'),
    closeAt: Date.parse('2026-12-01T10:00:00Z')
  });
  assert.equal(stageSchedule(day, null).squareAt, null);
  assert.equal(stageSchedule(Date.parse('2026-12-06T00:00:00Z'), '15:15').weekday, false);
});

test('RSS headlines are cached, dated, escaped by the XML parser and tagged from the competition list', async () => {
  let now = Date.parse('2026-12-01T04:00:00Z'), calls = 0;
  const xml = '<rss><channel><item><title><![CDATA[HDFC Bank & markets]]></title>' +
    '<pubDate>Tue, 01 Dec 2026 03:55:00 GMT</pubDate></item><item><title>Undated</title></item></channel></rss>';
  const feed = createHeadlineFeed({ clock: () => now, fetcher: async () => ++calls === 1 ? new Response(xml) : new Response('', { status: 503 }) });
  await feed.refresh();
  assert.equal(feed.headlines()[0].headline, 'HDFC Bank & markets');
  assert.equal(tagHeadline(feed.headlines()[0].headline, [{ sym: 'HDFCBANK', name: 'HDFC Bank Limited' }]), 'HDFCBANK');
  assert.equal(tagHeadline('Not a Reliance quote', [{ sym: 'TCS', name: 'Tata Consultancy Services' }]), '');
  assert.deepEqual(parseHeadlines('<!DOCTYPE rss [<!ENTITY test "bad">]>' + xml), []);
  await feed.refresh();
  assert.equal(calls, 1);
  now += 60_000;
  await feed.refresh();
  assert.equal(calls, 2);
  assert.equal(feed.headlines().length, 1);
  now += 49 * 3_600_000;
  assert.deepEqual(feed.headlines(), []);
});

test('movement includes previous ranks outside the visible top ten', () => {
  const track = createRankTracker();
  const keys = Array.from({ length: 11 }, (_, i) => 'Team ' + i);
  const rank = (order) => order.map((key, i) => ({ key, rank: i + 1 }));
  track(rank(keys));
  const next = track(rank([keys.at(-1), ...keys.slice(0, -1)]));
  assert.equal(next[0].movement, 10);
  assert.equal(next[1].movement, -1);
  assert.equal(next.length, 10);
});

test('projector streams allowlisted quotes, qualifying fills and standings without exposing credentials', { timeout: 25_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tvesh-stage-'));
  const fixedNow = Date.parse('2026-12-01T06:00:00Z');
  const clockFile = path.join(dir, 'clock.cjs');
  await writeFile(clockFile, 'Date.now = () => ' + fixedNow + ';\n');
  const check = createServer().listen(0, '127.0.0.1');
  await once(check, 'listening');
  const port = check.address().port;
  await new Promise((resolve) => check.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, ['server.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'stage-test-admin',
        DATA_FILE: path.join(dir, 'state.json'), DATABASE_URL: '', BREVO_API_KEY: '', STAGE_RSS_DISABLED: '1',
        NODE_OPTIONS: '--require=' + clockFile }
    });
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('Test server stopped');
      try { if ((await fetch(base + '/healthz')).ok) return; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw Error('Test server did not start');
  }
  const json = async (route, body, headers = {}) => {
    const res = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const admin = (action, params) => json('/api/admin/action', { action, ...params }, { 'x-admin-key': 'stage-test-admin' });
  async function stream() {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(base + '/api/stage/stream', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)])
    });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const frames = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    return {
      close: () => controller.abort(),
      async next(predicate = () => true) {
        for (;;) {
          const end = pending.indexOf('\n\n');
          if (end !== -1) {
            const frame = pending.slice(0, end);
            pending = pending.slice(end + 2);
            const data = frame.split('\n').find((line) => line.startsWith('data: '));
            if (data) {
              const snapshot = JSON.parse(data.slice(6));
              if (predicate(snapshot)) return snapshot;
            }
          } else {
            const { done, value } = await frames.read();
            if (done) throw Error('Stage stream disconnected');
            pending += value;
          }
        }
      }
    };
  }
  await start();
  for (const slug of ['/live-screen', '/screen']) {
    const res = await fetch(base + slug);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Live Leaderboard/);
  }
  assert.equal((await json('/api/admin/action', { action: 'setStageFreeze', frozen: true })).status, 401);
  const alpha = (await admin('createUser', { name: 'Private Participant', team: 'Alpha Bulls (SRCC)' })).body.created[0];
  const beta = (await admin('createUser', { name: 'Second Participant', team: 'Beta Bulls (Hindu College)' })).body.created[0];
  const s = await stream();
  const initial = await s.next();
  assert.equal(initial.teams[0].college, 'SRCC');
  assert.equal(initial.teams[0].equity, 1_000_000);
  assert.equal(initial.stocks.length, 50);
  assert.doesNotMatch(JSON.stringify(initial), /Private Participant|"(pin|email|cash|positions|userId)"/);
  const shortlist = initial.stocks.map((row) => row.sym).filter((sym) => !['RELIANCE', 'TCS'].includes(sym)).slice(0, 30);
  assert.ok(initial.moverCount > 2000, 'movers cover the complete equity catalog');
  assert.equal((await admin('setStageStocks', { symbols: 'UNKNOWN' })).status, 400);
  assert.equal((await admin('setStageStocks', { symbols: shortlist.join(', ') })).status, 200);
  await admin('giveCash', { id: alpha.id, amount: 1_000_000, countsAsProfit: false });
  await admin('market', { open: true });
  const token = (await json('/api/login', { userId: alpha.id, pin: alpha.pin })).body.token;
  const { ltp } = (await json('/api/quotes?syms=RELIANCE')).body.items[0];
  const trade = (qty) => json('/api/trade', { sym: 'RELIANCE', qty, side: 'SELL', product: 'MIS' }, { 'x-token': token });
  assert.equal((await trade(1)).status, 200);
  assert.equal((await trade(Math.ceil(600_000 / ltp))).status, 200);
  await admin('announce', { text: 'Power Hour' });
  await admin('news', { headline: 'Outside the projector stock list', target: 'RELIANCE', pct: 25 });
  await admin('news', { headline: 'Loss outside the projector stock list', target: 'TCS', pct: -25 });
  const update = await s.next((p) => p.whales.length && p.announcement === 'Power Hour' && p.stocks.length === 30);
  assert.equal(update.whales.length, 1);
  assert.equal(update.whales[0].side, 'SHORTED');
  assert.ok(update.whales[0].value >= 500_000);
  assert.ok(update.gainers.some((row) => row.sym === 'RELIANCE'), 'a gainer outside the ticker shortlist is included');
  assert.ok(update.losers.some((row) => row.sym === 'TCS'), 'a loser outside the ticker shortlist is included');
  assert.equal(update.stocks.some((row) => row.sym === 'RELIANCE' || row.sym === 'TCS'), false, 'ticker keeps its configured shortlist');
  assert.equal(update.moverLiveSync, false);
  await admin('setLiveNseSync', { on: true });
  const headers = { 'x-admin-key': 'stage-test-admin' };
  const firstBatch = (await json('/api/admin/live-quotes', undefined, headers)).body;
  const secondBatch = (await json('/api/admin/live-quotes', undefined, headers)).body;
  const outsideTicker = firstBatch.symbols.find((sym) => !['NIFTY', 'SENSEX'].includes(sym) && !shortlist.includes(sym));
  assert.ok(outsideTicker, 'browser requests stock quotes beyond the ticker');
  assert.ok(secondBatch.symbols.some((sym) => !firstBatch.symbols.includes(sym)), 'browser batches rotate');
  const previousClose = (await json('/api/quotes?syms=' + encodeURIComponent(outsideTicker))).body.items[0].prev;
  const relay = await json('/api/admin/live-quotes', { generation: firstBatch.generation, requestedSymbols: firstBatch.symbols,
    quotes: [{ symbol: outsideTicker, price: previousClose * 1.5, changePct: 50, source: 'tradingview', timestamp: fixedNow - 1000 }] }, headers);
  assert.equal(relay.body.accepted, 1);
  const live = await s.next((p) => p.moverLiveSync && p.moverFreshCount >= 1 && p.gainers.some((row) => row.sym === outsideTicker));
  assert.equal(live.stocks.some((row) => row.sym === outsideTicker), false);
  await admin('setLiveNseSync', { on: false });
  assert.equal((await admin('createIpo', { name: 'Fixture IPO', sym: 'TESTIPO', price: 100 })).status, 200);
  assert.equal((await admin('listIpo', { gainPct: 300 })).status, 200);
  const withIpo = await s.next((p) => p.moverCount === initial.moverCount + 1);
  assert.ok(withIpo.gainers.some((row) => row.sym === 'TESTIPO'), 'a listed mock IPO is included in movers');
  await admin('setStageFreeze', { frozen: true });
  const frozen = await s.next((p) => p.frozenAt);
  await admin('giveCash', { id: beta.id, amount: 500_000, countsAsProfit: true });
  const publicBoard = (await json('/api/leaderboard')).body;
  assert.equal(publicBoard.frozenAt, frozen.frozenAt);
  assert.equal(publicBoard.teams.find((r) => r.team === beta.team).equity, 1_000_000);
  const participant = (await json('/api/me', undefined, { 'x-token': token })).body;
  assert.equal(participant.frozenAt, frozen.frozenAt);
  await admin('news', { headline: 'RBI policy bulletin', breaking: true, pct: 0 });
  const bulletin = await s.next((p) => p.breaking);
  assert.equal(bulletin.breaking.headline, 'RBI policy bulletin');
  assert.deepEqual(bulletin.teams, frozen.teams);
  s.close();
  await stop();
  await start();
  const reconnect = await stream();
  const restored = await reconnect.next();
  assert.equal(restored.frozenAt, frozen.frozenAt);
  assert.equal(restored.whales[0].side, 'SHORTED');
  await admin('setStageFreeze', { frozen: false });
  const revealed = await reconnect.next((p) => !p.frozenAt);
  assert.equal(revealed.teams[0].key, beta.team);
  assert.equal(revealed.teams[0].equity, 1_500_000);
  reconnect.close();
});
