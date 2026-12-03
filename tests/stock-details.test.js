'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStockDetails } = require('../stock-details');
const catalog = require('../stocks.json');

const DAY = 86400000;
const now = Date.parse('2026-11-27T08:00:00Z');
function fixture() {
  const quotes = Array.from({ length: 221 }, (_, i) => {
    const close = 100 + i;
    return { date: new Date(now - (220 - i) * DAY - 3_600_000), close, adjclose: close, high: close + 3, low: close - 3 };
  });
  return {
    chart: { meta: { currency: 'INR', regularMarketTime: new Date(now), currentTradingPeriod: { regular: { end: new Date(now + 7_200_000) } } }, quotes },
    summary: {
      price: { regularMarketPrice: 320, marketCap: 10_000_000, regularMarketVolume: 12000, exchangeDataDelayedBy: 15 },
      summaryDetail: { dividendYield: 0, trailingPE: 23, fiftyTwoWeekHigh: 360 },
      defaultKeyStatistics: { trailingEps: 13, priceToBook: 2 },
      financialData: { returnOnEquity: 0.15, debtToEquity: 43.2, financialCurrency: 'INR' },
      majorHoldersBreakdown: { insidersPercentHeld: 0.5, institutionsPercentHeld: 0.21 }
    }
  };
}

test('NSE catalog has 2,000+ unique symbols that can be mapped to .NS', () => {
  assert.ok(catalog.length >= 2000);
  assert.equal(new Set(catalog.map((s) => s.s)).size, catalog.length);
  assert.ok(catalog.every((s) => /^[A-Z0-9&-]{1,32}$/.test(s.s)));
  assert.ok(catalog.some((s) => s.s === 'M&M'));
});

test('normalizes Yahoo fundamentals, excludes the open candle, and calculates daily indicators', async () => {
  const { chart, summary } = fixture();
  const get = createStockDetails({
    quoteSummary: async () => summary,
    chart: async () => chart,
    fundamentalsTimeSeries: async (_symbol, { type }) => [{ date: new Date('2026-03-31'), periodType: type === 'annual' ? '12M' : '3M', totalRevenue: 100, netIncome: type === 'annual' ? -12 : 4 }]
  }, () => now);
  const result = await get('RELIANCE.NS');
  assert.equal(result.status, 'ok');
  assert.equal(result.quote.asOf, new Date(now).toISOString());
  assert.equal(result.quote.delayMinutes, 15);
  assert.equal(result.quote.price, 320);
  assert.equal(result.fundamentals.roePct, 15);
  assert.equal(result.fundamentals.dividendYieldPct, 0);
  assert.equal(result.holdings.promoterPct, null);
  assert.equal(result.holdings.insiderPct, 50);
  assert.equal(result.financials.quarterly[0].profit, 4);
  assert.equal(result.financials.yearly[0].profit, -12);
  const t = result.technicals;
  assert.equal(t.samples, 220);
  assert.equal(t.date, '2026-11-26');
  assert.equal(t.close, 319);
  assert.equal(t.rsi, 100);
  assert.equal(t.macd.value, 7);
  assert.equal(t.beta, 1);
  assert.deepEqual(t.averages.at(-1), { period: 200, sma: 219.5, ema: 219.5 });
  assert.deepEqual(t.pivots, { date: t.date, pivot: 319, r3: 328, r2: 325, r1: 322, s1: 316, s2: 313, s3: 310 });
  assert.equal(t.summary.label, 'Bullish');
});

test('deduplicates concurrent requests, caches per symbol, and shares benchmark history', async () => {
  let time = now;
  let summaries = 0, benchmarks = 0;
  const { chart, summary } = fixture();
  const lookup = createStockDetails({
    quoteSummary: async () => { summaries++; return summary; },
    chart: async (symbol) => { if (symbol === '^NSEI') benchmarks++; return chart; },
    fundamentalsTimeSeries: async () => []
  }, () => time);
  await Promise.all([lookup('TCS.NS'), lookup('TCS.NS'), lookup('RELIANCE.NS')]);
  assert.equal(summaries, 2);
  assert.equal(benchmarks, 1);
  await lookup('TCS.NS');
  assert.equal(summaries, 2);
  time += 20 * 60_000;
  await lookup('TCS.NS');
  assert.equal(summaries, 3);
  assert.equal(benchmarks, 2);
});

test('rate limits back off globally while preserving successful pieces', async () => {
  let time = now;
  let calls = 0;
  const get = createStockDetails({
    quoteSummary: async () => { calls++; throw Object.assign(new Error('Too Many Requests'), { code: 429 }); },
    chart: async () => fixture().chart,
    fundamentalsTimeSeries: async () => []
  }, () => time);
  const partial = await get('TCS.NS');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.fundamentals.marketCap, null);
  assert.equal(partial.technicals.rsi, 100);
  assert.equal((await get('RELIANCE.NS')).status, 'busy');
  assert.equal(calls, 1);
  time += 2 * 60_000;
  await get('RELIANCE.NS');
  assert.equal(calls, 2);
});

test('missing symbols and transient provider failures have distinct fallback states', async () => {
  for (const [code, status] of [[404, 'not_found'], [503, 'unavailable']]) {
    const fail = async () => { throw Object.assign(new Error('Yahoo failure'), { code }); };
    const get = createStockDetails({ quoteSummary: fail, chart: fail, fundamentalsTimeSeries: fail }, () => now);
    assert.equal((await get('TEST.NS')).status, status);
  }
});
