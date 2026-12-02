'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { INTERVAL, createLiveMarket, sessionAt } = require('../live-market');

const monday = '2026-11-30';
const time = (date, utc) => Date.parse(date + 'T' + utc + 'Z');
const sample = (symbol, asOf, price = 110) => ({
  symbol, regularMarketTime: new Date(asOf),
  regularMarketPrice: price, regularMarketPreviousClose: 100,
  regularMarketChangePercent: 10, exchangeDataDelayedBy: 15
});

test('the IST weekday window includes the opening but excludes the close', () => {
  for (const [day, utc, open] of [
    [monday, '03:44:59', false], [monday, '03:45:00', true],
    [monday, '09:59:59', true], [monday, '10:00:00', false],
    ['2026-11-29', '06:00:00', false], ['2026-11-28', '06:00:00', false]
  ]) assert.equal(sessionAt(time(day, utc)).open, open);
  assert.equal(INTERVAL, 15000);
});

test('sync batches the selected stocks and watchlists with both indices and preserves provider percentage units', async () => {
  const now = time(monday, '06:00:00'), updates = [], requests = [], events = [];
  const sync = createLiveMarket({
    catalog: new Set(['TCS', 'M&M', 'RELIANCE']),
    clock: () => now, getInterest: () => ({ viewed: ['TCS', 'TCS', 'MOCK'], tracked: ['M&M', 'TCS', 'RELIANCE'] }),
    providers: [{ source: 'yahoo', fetchQuotes: async (symbols) => { requests.push(symbols); return symbols.map((s) => sample(s, now - 900000)); } }],
    apply: (s, quote) => updates.push([s, quote]), emit: (state, symbols) => events.push([state, symbols])
  });
  await sync.poll();
  assert.equal(requests.length, 0);
  sync.setEnabled(true);
  await sync.poll();
  assert.deepEqual(requests[0], ['^NSEI', '^BSESN', 'TCS.NS', 'M&M.NS', 'RELIANCE.NS']);
  assert.deepEqual(events.at(-1)[1], ['NIFTY', 'SENSEX', 'TCS', 'M&M', 'RELIANCE']);
  assert.equal(sync.snapshot().status, 'syncing');
  assert.equal(sync.quote('TCS').changePct, 10);
  assert.equal(sync.quote('TCS').delayMinutes, 15);
  await sync.poll();
  assert.equal(updates.length, 5, 'identical delayed quotes are not streamed again');
});

test('an in-flight request is discarded if the mode changes or the market closes', async () => {
  for (const stop of ['disable', 'close']) {
    let now = time(monday, '09:59:59');
    let resolve;
    const sync = createLiveMarket({
      catalog: new Set(), clock: () => now, getInterest: () => ({ viewed: [], tracked: [] }),
      providers: [{ source: 'yahoo', fetchQuotes: () => new Promise((r) => { resolve = r; }) }],
      apply: () => assert.fail('late quote applied'), emit: () => {}
    });
    sync.setEnabled(true);
    const work = sync.poll();
    if (stop === 'disable') sync.setEnabled(false);
    else now = time(monday, '10:00:00');
    resolve([sample('^NSEI', now - 1000)]);
    await work;
    assert.equal(sync.snapshot().status, stop === 'disable' ? 'off' : 'closed');
  }
});

test('ignores previous-day and out-of-order quotes and backs off on Yahoo rate limits', async () => {
  let now = time(monday, '06:00:00'), queries = 0;
  let rows = [sample('^NSEI', now - 1000), sample('^BSESN', time('2026-11-27', '09:59:00'))];
  const sync = createLiveMarket({
    catalog: new Set(), clock: () => now, getInterest: () => ({ viewed: [], tracked: [] }),
    providers: [{ source: 'yahoo', fetchQuotes: async () => {
      queries++;
      if (!rows) throw Object.assign(new Error('Too Many Requests'), { code: 429 });
      return rows;
    } }], apply: () => {}, emit: () => {}
  });
  sync.setEnabled(true);
  await sync.poll();
  assert.equal(sync.snapshot().status, 'partial');
  assert.equal(sync.quote('SENSEX'), undefined);
  rows = [sample('^NSEI', now - 2000, 80)];
  await sync.poll();
  assert.equal(sync.quote('NIFTY').price, 110);
  rows = null;
  await sync.poll();
  assert.equal(sync.snapshot().status, 'unavailable');
  now += INTERVAL;
  await sync.poll();
  assert.equal(queries, 3);
});

test('tries only missing symbols at each fallback and reports sources that supplied accepted quotes', async () => {
  const now = time(monday, '06:00:00'), calls = [];
  const sync = createLiveMarket({
    catalog: new Set(['TCS', 'M&M']),
    clock: () => now, getInterest: () => ({ viewed: ['TCS'], tracked: ['M&M'] }),
    providers: [
      { source: 'nse', fetchQuotes: async (symbols) => {
        calls.push(symbols);
        return [sample('^NSEI', now - 1000), sample('TCS.NS', now - 3600000)];
      } },
      { source: 'yahoo', fetchQuotes: async (symbols) => {
        calls.push(symbols);
        return [sample('^BSESN', now - 900000), sample('TCS.NS', now - 900000)];
      } },
      { source: 'google', fetchQuotes: async (symbols) => {
        calls.push(symbols);
        return [sample('M&M.NS', now - 1000)];
      } }
    ], apply: () => {}, emit: () => {}
  });
  sync.setEnabled(true);
  await sync.poll();
  assert.deepEqual(calls, [
    ['^NSEI', '^BSESN', 'TCS.NS', 'M&M.NS'],
    ['^BSESN', 'TCS.NS', 'M&M.NS'],
    ['M&M.NS']
  ]);
  assert.equal(sync.snapshot().status, 'syncing');
  assert.deepEqual(sync.snapshot().sources, ['nse', 'yahoo', 'google']);
  assert.equal(sync.quote('TCS').source, 'yahoo');
  assert.equal(sync.quote('M&M').source, 'google');
  sync.setEnabled(false);
  assert.deepEqual(sync.snapshot().sources, []);
  assert.equal(sync.quote('TCS'), undefined);
});

test('a blocked primary provider backs off without delaying the fallback on the following tick', async () => {
  let now = time(monday, '06:00:00'), denied = 0, success = 0;
  const sync = createLiveMarket({
    catalog: new Set(), clock: () => now, getInterest: () => ({ viewed: [], tracked: [] }),
    providers: [
      { source: 'nse', fetchQuotes: async () => { denied++; throw Object.assign(new Error('Denied'), { code: 403 }); } },
      { source: 'yahoo', fetchQuotes: async (symbols) => { success++; return symbols.map((s) => sample(s, now - 1500)); } }
    ], apply: () => {}, emit: () => {}
  });
  sync.setEnabled(true);
  await sync.poll();
  now += INTERVAL;
  await sync.poll();
  assert.equal(denied, 1);
  assert.equal(success, 2);
  assert.deepEqual(sync.snapshot().sources, ['yahoo']);
});

test('browser relay accepts current interested quotes, broadcasts changes and expires its status', async () => {
  let now = time(monday, '06:00:00');
  const updates = [], events = [];
  const sync = createLiveMarket({ catalog: new Set(['TCS', 'RELIANCE']), clock: () => now,
    getInterest: () => ({ viewed: ['TCS'], tracked: [] }), providers: [],
    apply: (s, q) => updates.push([s, q]), emit: (s, changed) => events.push([s, changed]) });
  const quote = (symbol, overrides = {}) => ({ symbol, price: 110, changePct: 10, source: 'tradingview', timestamp: now - 900_000, delayMinutes: 15, ...overrides });
  assert.ok(sync.acceptRelay([quote('TCS')]).error);
  sync.setEnabled(true);
  assert.deepEqual(sync.relaySymbols(), ['NIFTY', 'SENSEX', 'TCS']);
  const result = sync.acceptRelay([quote('TCS'), quote('RELIANCE'), quote('NIFTY', { timestamp: now - 30 * 60_000 }), quote('SENSEX', { price: -1 }), quote('TCS')]);
  assert.deepEqual(result, { accepted: 1, rejected: 4 });
  assert.ok(Math.abs(sync.quote('TCS').prev - 100) < 1e-9);
  assert.equal(sync.quote('TCS').delayMinutes, 15);
  assert.deepEqual(events.at(-1)[1], ['TCS']);
  assert.deepEqual(sync.snapshot().sources, ['browser-tradingview']);
  assert.equal(sync.snapshot().status, 'partial');
  assert.equal(sync.acceptRelay([quote('TCS', { timestamp: now - 901_000 })]).accepted, 0);
  now += 46_000;
  assert.notDeepEqual(sync.snapshot().sources, ['browser-tradingview']);
  sync.setEnabled(false);
  assert.equal(sync.quote('TCS'), undefined);
  assert.ok(sync.acceptRelay([quote('TCS')]).error);
  assert.equal(updates.length, 1);
});

test('a server quote already in flight cannot overwrite a newer browser relay quote', async () => {
  const now = time(monday, '06:00:00');
  let resolve;
  const sync = createLiveMarket({ catalog: new Set(), clock: () => now, getInterest: () => ({ viewed: [], tracked: [] }),
    providers: [{ source: 'yahoo', fetchQuotes: () => new Promise((r) => { resolve = r; }) }], apply: () => {}, emit: () => {} });
  sync.setEnabled(true);
  const work = sync.poll();
  sync.acceptRelay([{ symbol: 'NIFTY', price: 120, changePct: 1, source: 'tradingview', timestamp: now - 1000 }]);
  resolve([sample('^NSEI', now - 2000, 80)]);
  await work;
  assert.equal(sync.quote('NIFTY').price, 120);
});

test('stage coverage rotates through all equities while preserving participant quote priority', async () => {
  const now = time(monday, '06:00:00');
  const stage = Array.from({ length: 503 }, (_, i) => 'STOCK' + i);
  const calls = [];
  const sync = createLiveMarket({
    catalog: new Set(['VIEWED', 'TRACKED', ...stage]), clock: () => now,
    getInterest: () => ({ viewed: ['VIEWED'], tracked: ['TRACKED'], stage }),
    providers: [{ source: 'yahoo', fetchQuotes: async (symbols) => { calls.push(symbols); return []; } }],
    apply: () => {}, emit: () => {}
  });
  sync.setEnabled(true);
  const batches = Array.from({ length: 3 }, () => sync.relayBatch());
  assert.ok(batches.every((batch) => batch.includes('VIEWED') && batch.includes('TRACKED')));
  assert.ok(batches.every((batch) => batch.length <= 204));
  assert.deepEqual(new Set(batches.flat().filter((sym) => stage.includes(sym))), new Set(stage));
  assert.deepEqual(sync.acceptRelay([
    { symbol: 'STOCK502', price: 110, changePct: 10, source: 'tradingview', timestamp: now - 1000 }
  ]), { accepted: 1, rejected: 0 });
  await sync.poll();
  await sync.poll();
  assert.ok(calls.every((symbols) => symbols.includes('VIEWED.NS') && symbols.includes('TRACKED.NS')));
  const stageRequests = calls.map((symbols) => symbols.filter((s) => s.startsWith('STOCK')));
  assert.ok(stageRequests.every((symbols) => symbols.length > 0));
  assert.notDeepEqual(stageRequests[0], stageRequests[1]);
});
