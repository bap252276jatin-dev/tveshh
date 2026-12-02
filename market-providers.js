'use strict';

const NSE = 'https://www.nseindia.com';
const GOOGLE = 'https://www.google.com';
const USER_AGENT = 'TveshDalal/1.0 (competition market dashboard)';
const supported = /^(?:[A-Z0-9&-]{1,32}\.NS|\^NSEI|\^BSESN)$/;

function sourceError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function check(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw sourceError(response.status, 'Market data HTTP ' + response.status);
  }
  return response;
}

function number(value) {
  if (typeof value === 'string' && /^-?\d[\d,]*(?:\.\d+)?$/.test(value.trim())) {
    value = Number(value.replace(/,/g, ''));
  }
  return Number.isFinite(value) ? value : null;
}

function nseTimestamp(value) {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2})$/.exec(value || '');
  if (!match) return null;
  const month = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'].indexOf(match[2].toUpperCase()) + 1;
  if (!month) return null;
  const result = Date.parse(match[3] + '-' + String(month).padStart(2, '0') + '-' + match[1].padStart(2, '0') + 'T' + match[4] + '+05:30');
  return Number.isFinite(result) ? result : null;
}

function normalizeNseEquity(symbol, data) {
  const info = data?.priceInfo;
  if (!info || data.metadata?.symbol !== symbol.slice(0, -3)) return null;
  const time = nseTimestamp(data.metadata.lastUpdateTime);
  if (time === null) return null;
  return {
    symbol, regularMarketTime: time, regularMarketPrice: number(info.lastPrice),
    regularMarketPreviousClose: number(info.previousClose),
    regularMarketChange: number(info.change), regularMarketChangePercent: number(info.pChange),
    regularMarketOpen: number(info.open), regularMarketDayHigh: number(info.intraDayHighLow?.max),
    regularMarketDayLow: number(info.intraDayHighLow?.min)
  };
}

function normalizeNseIndex(data) {
  if (!Array.isArray(data?.data)) return null;
  const row = data.data.find((item) => item.indexSymbol === 'NIFTY 50');
  const time = nseTimestamp(row?.timeStamp ?? data.timestamp);
  if (!row || time === null) return null;
  return {
    symbol: '^NSEI', regularMarketTime: time, regularMarketPrice: number(row.last),
    regularMarketPreviousClose: number(row.previousClose),
    regularMarketChange: number(row.variation), regularMarketChangePercent: number(row.percentChange),
    regularMarketOpen: number(row.open), regularMarketDayHigh: number(row.high), regularMarketDayLow: number(row.low)
  };
}

function rotate(symbols, limit, cursor) {
  const n = Math.min(symbols.length, limit);
  return Array.from({ length: n }, (_, i) => symbols[(cursor + i) % symbols.length]);
}

function createNseProvider({ fetchImpl = fetch, clock = Date.now } = {}) {
  let cookie = '', cookieUntil = 0, cursor = 0, equityRetryAt = 0;

  async function initialize(signal) {
    if (cookieUntil > clock()) return;
    const result = await check(await fetchImpl(NSE + '/', {
      signal, redirect: 'error', headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' }
    }));
    cookie = result.headers.getSetCookie().map((header) => header.split(';', 1)[0]).join('; ');
    cookieUntil = clock() + 5 * 60_000;
    await result.body?.cancel();
  }

  async function json(path, signal) {
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const response = await check(await fetchImpl(NSE + path, { signal, redirect: 'error', headers }));
    if (!response.headers.get('content-type')?.includes('application/json')) {
      await response.body?.cancel();
      throw sourceError(502, 'NSE did not return JSON');
    }
    return response.json();
  }
  return {
    source: 'nse',
    async fetchQuotes(symbols) {
      const equity = clock() >= equityRetryAt ? symbols.filter((s) => supported.test(s) && s.endsWith('.NS')) : [];
      const batch = rotate(equity, 4, cursor);
      cursor += batch.length;
      if (!batch.length && !symbols.includes('^NSEI')) return [];
      const signal = AbortSignal.timeout(3500);
      try {
        await initialize(signal);
        // Check the batch index endpoint first so a denied session does not fan out into equity requests.
        let index = null;
        if (symbols.includes('^NSEI')) {
          try { index = normalizeNseIndex(await json('/api/allIndices', signal)); }
          catch (error) { if (!batch.length || [401, 403, 429].includes(error.code) || signal.aborted) throw error; }
        }
        const results = await Promise.allSettled(batch.map(async (symbol) => normalizeNseEquity(symbol, await json('/api/quote-equity?symbol=' + encodeURIComponent(symbol.slice(0, -3)), signal))));
        const rows = results.flatMap((row) => row.status === 'fulfilled' && row.value ? [row.value] : []);
        const denied = results.find((row) => row.status === 'rejected' && [401, 403, 429].includes(row.reason.code));
        if (denied) equityRetryAt = clock() + 5 * 60_000;
        if (!index && !rows.length && results.length && results.every((row) => row.status === 'rejected')) throw (denied ?? results[0]).reason;
        return index ? [index, ...rows] : rows;
      } catch (error) {
        if ([401, 403].includes(error.code)) { cookie = ''; cookieUntil = 0; }
        throw error;
      }
    }
  };
}

function googleKey(symbol) {
  if (symbol === '^NSEI') return ['NIFTY_50', 'INDEXNSE'];
  if (symbol === '^BSESN') return ['SENSEX', 'INDEXBOM'];
  return [symbol.slice(0, -3), 'NSE'];
}

function normalizeGoogle(symbol, html) {
  const [ticker, exchange] = googleKey(symbol);
  for (const match of html.matchAll(/<[^<>]+\bdata-last-price="[^"]*"[^<>]*>/gi)) {
    const attrs = new Map([...match[0].matchAll(/\b(data-[a-z-]+)="([^"]*)"/gi)].map(([, key, value]) => [key, value.replace(/&amp;|&#38;/g, '&')]));
    if (attrs.get('data-ticker') !== ticker || attrs.get('data-exchange') !== exchange) continue;
    const price = number(attrs.get('data-last-price'));
    const seconds = number(attrs.get('data-last-normal-market-timestamp'));
    const prev = number(attrs.get('data-previous-close'));
    const pct = number(attrs.get('data-last-price-change-percent'));
    // Do not guess the quote time, reuse another market's quote or calculate change from the app's saved price.
    if (!(price > 0 && seconds > 0) || (!(prev > 0) && pct === null)) continue;
    return {
      symbol, regularMarketTime: seconds * 1000, regularMarketPrice: price,
      regularMarketPreviousClose: prev, regularMarketChangePercent: prev > 0 ? (price - prev) / prev * 100 : pct
    };
  }
  return null;
}

function createGoogleProvider({ fetchImpl = fetch } = {}) {
  let cursor = 0;
  return {
    source: 'google',
    async fetchQuotes(symbols) {
      const remaining = symbols.filter((symbol) => supported.test(symbol));
      const batch = rotate(remaining, 4, cursor);
      cursor += batch.length;
      const signal = AbortSignal.timeout(3500);
      const results = await Promise.allSettled(batch.map(async (symbol) => {
        const key = googleKey(symbol).map(encodeURIComponent).join(':');
        const response = await check(await fetchImpl(GOOGLE + '/finance/quote/' + key + '?hl=en', {
          signal, redirect: 'follow', headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' }
        }));
        const finalUrl = response.url && new URL(response.url);
        if (finalUrl && (finalUrl.origin !== GOOGLE || decodeURIComponent(finalUrl.pathname) !== '/finance/quote/' + decodeURIComponent(key))) {
          await response.body?.cancel();
          throw sourceError(403, 'Google Finance quote page unavailable');
        }
        return normalizeGoogle(symbol, await response.text());
      }));
      const quotes = results.flatMap((row) => row.status === 'fulfilled' && row.value ? [row.value] : []);
      if (!quotes.length && results.length && results.every((row) => row.status === 'rejected')) throw results[0].reason;
      return quotes;
    }
  };
}

module.exports = { createNseProvider, createGoogleProvider };
