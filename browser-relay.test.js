'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fetchQuotes } = require('../public/browser-relay');

test('scanner relay maps indices and stock symbols, preserves delay and ignores unconfirmed quote modes', async () => {
  let request;
  const quotes = await fetchQuotes(['NIFTY', 'SENSEX', 'M&M', 'TCS'], async (url, options) => {
    request = JSON.parse(options.body);
    assert.equal(options.headers['Content-Type'], 'text/plain');
    return Response.json({ data: [
      { s: 'NSE:NIFTY', d: [110, 100, 'delayed_streaming_900', 1796029260] },
      { s: 'BSE:SENSEX', d: [80, 100, 'streaming', 1796030160] },
      { s: 'NSE:M&M', d: [2000, 100, 'endofday', 1796029260] },
      { s: 'NSE:TCS', d: [null, 1, 'streaming', 1796030160] },
      { s: 'NSE:OTHER', d: [100, 1, 'streaming', 1796030160] }
    ] });
  });
  assert.deepEqual(request.symbols.tickers, ['NSE:NIFTY', 'BSE:SENSEX', 'NSE:M&M', 'NSE:TCS']);
  assert.deepEqual(quotes, [
    { symbol: 'NIFTY', price: 110, changePct: (110 / 100 - 1) * 100, source: 'tradingview', timestamp: 1796029260000, delayMinutes: 15 },
    { symbol: 'SENSEX', price: 80, changePct: (80 / 100 - 1) * 100, source: 'tradingview', timestamp: 1796030160000, delayMinutes: 0 }
  ]);
});

test('relay batches active symbols and retains successful batches when one request fails', async () => {
  const symbols = Array.from({ length: 101 }, (_, i) => 'STOCK' + i);
  let calls = 0;
  const quotes = await fetchQuotes(symbols, async (_url, options) => {
    calls++;
    const tickers = JSON.parse(options.body).symbols.tickers;
    if (tickers.length === 1) throw new Error('network failure');
    return Response.json({ data: tickers.map((s) => ({ s, d: [100, 100, 'streaming', 1796030160] })) });
  });
  assert.equal(calls, 2);
  assert.equal(quotes.length, 100);
});
