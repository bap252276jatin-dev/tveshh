'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createNseProvider, createGoogleProvider } = require('../market-providers');

test('NSE opens an ordinary session, reuses its cookie, and normalizes IST timestamps and percentages', async () => {
  let homeRequests = 0;
  const nse = createNseProvider({
    clock: () => Date.parse('2026-11-30T06:00:00Z'),
    fetchImpl: async (url, options) => {
      assert.match(options.headers['User-Agent'], /^TveshDalal/);
      if (new URL(url).pathname === '/') {
        homeRequests++;
        return new Response('NSE', { headers: { 'Set-Cookie': 'session=fixture; Path=/; Secure' } });
      }
      assert.equal(options.headers.Cookie, 'session=fixture');
      assert.equal(options.headers.Accept, 'application/json');
      if (url.endsWith('/api/allIndices')) return Response.json({
        timestamp: '30-Nov-2026 11:29:59', data: [{ indexSymbol: 'NIFTY 50', last: '25,050.25', percentChange: '0.73' }]
      });
      assert.match(url, /symbol=M%26M$/);
      return Response.json({
        metadata: { symbol: 'M&M', lastUpdateTime: '30-Nov-2026 11:29:55' },
        priceInfo: { lastPrice: 110, previousClose: 100, pChange: 10, intraDayHighLow: { max: 120, min: 99 } }
      });
    }
  });
  const [index, equity] = await nse.fetchQuotes(['^NSEI', '^BSESN', 'M&M.NS']);
  assert.equal(index.regularMarketPrice, 25050.25);
  assert.equal(index.regularMarketChangePercent, 0.73);
  assert.equal(equity.regularMarketTime, Date.parse('2026-11-30T05:59:55Z'));
  assert.equal(equity.regularMarketChangePercent, 10);
  assert.equal(equity.regularMarketDayHigh, 120);
  await nse.fetchQuotes(['^NSEI']);
  assert.equal(homeRequests, 1);
});

test('NSE access denial stops the request without attempting equity requests', async () => {
  const calls = [];
  const nse = createNseProvider({ fetchImpl: async (url) => {
    calls.push(new URL(url).pathname);
    return url.endsWith('/') ? new Response('NSE') : new Response('denied', { status: 403 });
  } });
  await assert.rejects(nse.fetchQuotes(['^NSEI', 'TCS.NS']), { code: 403 });
  assert.deepEqual(calls, ['/', '/api/allIndices']);
});

test('Google Finance accepts only a matching quote with a timestamp and a previous close or percentage', async () => {
  const html = [
    '<div data-ticker="TCS" data-exchange="BOM" data-last-price="900" data-last-normal-market-timestamp="1796018400" data-previous-close="100"></div>',
    '<div data-ticker="TCS" data-exchange="NSE" data-last-price="800" data-previous-close="100"></div>',
    '<div data-ticker="TCS" data-exchange="NSE" data-last-price="700" data-last-normal-market-timestamp="1796018400"></div>',
    '<div data-ticker="TCS" data-exchange="NSE" data-last-price="110" data-last-normal-market-timestamp="1796018400" data-previous-close="100"></div>'
  ].join('');
  const google = createGoogleProvider({ fetchImpl: async (url) => {
    assert.match(url, /quote\/TCS:NSE\?hl=en$/);
    return new Response(html);
  } });
  const [quote] = await google.fetchQuotes(['TCS.NS']);
  assert.equal(quote.regularMarketPrice, 110);
  assert.equal(quote.regularMarketChangePercent, 10);
  assert.equal(quote.regularMarketTime, 1796018400000);
});

test('Google Finance Unsupported is an unavailable source, not a quote', async () => {
  const google = createGoogleProvider({ fetchImpl: async () => {
    const response = new Response('<title>Unsupported</title>');
    Object.defineProperty(response, 'url', { value: 'https://www.google.com/finance/unsupported' });
    return response;
  } });
  await assert.rejects(google.fetchQuotes(['^BSESN']), { code: 403 });
});
