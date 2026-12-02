'use strict';
/* stock-details.js
   Used by server.js:  const { createStockDetails, yahooProvider } = require('./stock-details');
   details = createStockDetails(yahooProvider());  await details('RELIANCE.NS')
   Returns { status, fundamentals, profile, technicals, series, candles:{ d:[...daily], i:[...5-minute] } }
   Fundamentals and candles come from Yahoo Finance (unofficial, free). Technicals are calculated here. */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const yBase = () => process.env.YAHOO_BASE || 'https://query1.finance.yahoo.com';
const yCookieUrl = () => process.env.YAHOO_COOKIE_URL || 'https://fc.yahoo.com';

const r2 = (x) => Math.round(x * 100) / 100;
const raw = (v) => (v && typeof v === 'object' && 'raw' in v ? v.raw : v);
const fin = (v) => { v = raw(v); return typeof v === 'number' && isFinite(v) ? v : null; };
const pct = (v) => { v = fin(v); return v === null ? null : r2(v * 100); };
const money = (v) => { v = fin(v); return v === null ? null : Math.round(v); };

/* ----------------------------- indicators ----------------------------- */
function smaArr(v, n) {
  const out = []; let sum = 0;
  for (let i = 0; i < v.length; i++) {
    sum += v[i]; if (i >= n) sum -= v[i - n];
    out.push(i >= n - 1 ? sum / n : null);
  }
  return out;
}
function emaArr(v, n) {
  const out = [], k = 2 / (n + 1); let e = null;
  for (let i = 0; i < v.length; i++) {
    if (i < n - 1) out.push(null);
    else if (i === n - 1) { let s = 0; for (let j = 0; j < n; j++) s += v[j]; e = s / n; out.push(e); }
    else { e = v[i] * k + e * (1 - k); out.push(e); }
  }
  return out;
}
function rsiArr(c, n) {
  n = n || 14;
  const out = new Array(c.length).fill(null);
  if (c.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= n; l /= n;
  out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (n - 1) + (d > 0 ? d : 0)) / n;
    l = (l * (n - 1) + (d < 0 ? -d : 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
function macdArr(c) {
  const e12 = emaArr(c, 12), e26 = emaArr(c, 26);
  const macd = c.map((_, i) => (e12[i] !== null && e26[i] !== null ? e12[i] - e26[i] : null));
  const first = macd.findIndex((x) => x !== null);
  const signal = new Array(c.length).fill(null);
  if (first >= 0) {
    const sig = emaArr(macd.slice(first), 9);
    sig.forEach((x, i) => { signal[first + i] = x; });
  }
  const hist = macd.map((m, i) => (m !== null && signal[i] !== null ? m - signal[i] : null));
  return { macd, signal, hist };
}
function bollArr(c, n, k) {
  n = n || 20; k = k || 2;
  const up = [], mid = [], lo = [];
  for (let i = 0; i < c.length; i++) {
    if (i < n - 1) { up.push(null); mid.push(null); lo.push(null); continue; }
    let s = 0; for (let j = i - n + 1; j <= i; j++) s += c[j];
    const m = s / n; let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (c[j] - m) * (c[j] - m);
    const sd = Math.sqrt(v / n);
    up.push(m + k * sd); mid.push(m); lo.push(m - k * sd);
  }
  return { up, mid, lo };
}
function pivotLevels(h, l, c) {
  const pp = (h + l + c) / 3;
  return {
    pp: r2(pp), r1: r2(2 * pp - l), r2: r2(pp + (h - l)), r3: r2(h + 2 * (pp - l)),
    s1: r2(2 * pp - h), s2: r2(pp - (h - l)), s3: r2(l - 2 * (h - pp))
  };
}
function swingLevels(cs, price) {
  const w = 4, slice = cs.slice(-140), res = [], sup = [];
  for (let i = w; i < slice.length - w; i++) {
    let isH = true, isL = true;
    for (let j = i - w; j <= i + w; j++) {
      if (slice[j][2] > slice[i][2]) isH = false;
      if (slice[j][3] < slice[i][3]) isL = false;
    }
    if (isH) res.push(slice[i][2]);
    if (isL) sup.push(slice[i][3]);
  }
  const cluster = (arr) => {
    arr.sort((a, b) => a - b);
    const out = [];
    arr.forEach((x) => { const last = out[out.length - 1]; if (last && Math.abs(x - last.v) / last.v < 0.012) { last.v = (last.v * last.n + x) / (last.n + 1); last.n++; } else out.push({ v: x, n: 1 }); });
    return out.map((o) => o.v);
  };
  const up = cluster(res).filter((x) => x > price * 1.003).slice(0, 3).map(r2);
  const dn = cluster(sup).filter((x) => x < price * 0.997).reverse().slice(0, 3).map(r2);
  return { resistance: up, support: dn };
}
const verdictOf = (score) => (score >= 0.6 ? 'Strong Buy' : score >= 0.2 ? 'Buy' : score > -0.2 ? 'Neutral' : score > -0.6 ? 'Sell' : 'Strong Sell');

function technicals(candles) {
  if (!candles || candles.length < 5) return null;
  const closes = candles.map((c) => c[4]);
  const n = closes.length, last = closes[n - 1];
  const sma20 = smaArr(closes, 20), sma50 = smaArr(closes, 50), sma200 = smaArr(closes, 200);
  const ema20 = emaArr(closes, 20), ema50 = emaArr(closes, 50), ema200 = emaArr(closes, 200);
  const rsi = rsiArr(closes, 14), md = macdArr(closes), bb = bollArr(closes, 20, 2);
  const L = (a) => a[a.length - 1];
  const ret = (bars) => (n > bars && closes[n - 1 - bars] ? r2((last / closes[n - 1 - bars] - 1) * 100) : null);

  const sigs = [];
  const add = (name, value, verdict) => sigs.push({ name: name, value: value, verdict: verdict });
  [['SMA 20', L(sma20)], ['SMA 50', L(sma50)], ['SMA 200', L(sma200)]].forEach(([nm, v]) => { if (v !== null) add('Price vs ' + nm, r2(v), last > v ? 'buy' : 'sell'); });
  if (L(ema20) !== null && L(ema50) !== null) add('EMA 20 vs EMA 50', r2(L(ema20)) + ' / ' + r2(L(ema50)), L(ema20) > L(ema50) ? 'buy' : 'sell');
  const rs = L(rsi);
  if (rs !== null) add('RSI (14)', r2(rs), rs < 30 ? 'buy' : rs > 70 ? 'sell' : 'neutral');
  const m = L(md.macd), sg = L(md.signal), h = L(md.hist);
  if (m !== null && sg !== null) add('MACD (12,26,9)', r2(m) + ' / ' + r2(sg), h > 0 ? 'buy' : 'sell');
  if (L(bb.up) !== null) add('Bollinger (20,2)', r2(L(bb.lo)) + ' - ' + r2(L(bb.up)), last < L(bb.lo) ? 'buy' : last > L(bb.up) ? 'sell' : 'neutral');
  const r1m = ret(22);
  if (r1m !== null) add('1-month momentum', r1m + '%', r1m > 1 ? 'buy' : r1m < -1 ? 'sell' : 'neutral');

  const buy = sigs.filter((s) => s.verdict === 'buy').length, sell = sigs.filter((s) => s.verdict === 'sell').length;
  const score = sigs.length ? (buy - sell) / sigs.length : 0;

  const lookback = candles.slice(-252);
  const high52 = Math.max.apply(null, lookback.map((c) => c[2])), low52 = Math.min.apply(null, lookback.map((c) => c[3]));
  const rets = []; for (let i = Math.max(1, n - 30); i < n; i++) rets.push(closes[i] / closes[i - 1] - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length || 1)) * Math.sqrt(252) * 100;
  const vols = candles.slice(-20).map((c) => c[5] || 0);
  const prev = candles[n - 2] || candles[n - 1];

  const series = {
    sma20: sma20.map((x) => (x === null ? null : r2(x))), sma50: sma50.map((x) => (x === null ? null : r2(x))),
    bbU: bb.up.map((x) => (x === null ? null : r2(x))), bbL: bb.lo.map((x) => (x === null ? null : r2(x))),
    rsi: rsi.map((x) => (x === null ? null : r2(x))),
    macd: md.macd.map((x) => (x === null ? null : r2(x))), signal: md.signal.map((x) => (x === null ? null : r2(x))), hist: md.hist.map((x) => (x === null ? null : r2(x)))
  };
  return {
    technicals: {
      price: r2(last), verdict: verdictOf(score), score: r2(score), buy: buy, sell: sell, neutral: sigs.length - buy - sell,
      signals: sigs,
      movingAverages: [20, 50, 200].map((p, i) => {
        const s = [sma20, sma50, sma200][i], e = [ema20, ema50, ema200][i];
        return { period: p, sma: L(s) === null ? null : r2(L(s)), ema: L(e) === null ? null : r2(L(e)) };
      }),
      rsi: rs === null ? null : r2(rs),
      macd: { macd: m === null ? null : r2(m), signal: sg === null ? null : r2(sg), hist: h === null ? null : r2(h) },
      bollinger: L(bb.up) === null ? null : { upper: r2(L(bb.up)), mid: r2(L(bb.mid)), lower: r2(L(bb.lo)) },
      pivots: pivotLevels(prev[2], prev[3], prev[4]),
      levels: swingLevels(candles, last),
      performance: { w1: ret(5), m1: ret(22), m3: ret(66), m6: ret(132), y1: ret(Math.min(250, n - 1)) },
      high52: r2(high52), low52: r2(low52), volatility: r2(vol),
      avgVolume: vols.length ? Math.round(vols.reduce((a, b) => a + b, 0) / vols.length) : null,
      asOf: candles[n - 1][0], bars: n
    },
    series: series
  };
}

/* ----------------------------- caching wrapper ----------------------------- */
function createStockDetails(provider, opts) {
  opts = opts || {};
  const TTL_D = opts.dailyTtl || 30 * 60000, TTL_I = opts.intradayTtl || 60000, TTL_S = opts.summaryTtl || 6 * 3600000, NEG = 60000;
  const cache = new Map(), inflight = new Map();
  function memo(key, ttl, fn) {
    const now = Date.now(), hit = cache.get(key);
    if (hit && now - hit.t < (hit.err ? NEG : ttl)) return hit.err ? Promise.reject(hit.err) : Promise.resolve(hit.v);
    if (inflight.has(key)) return inflight.get(key);
    const p = fn().then((v) => { cache.set(key, { t: Date.now(), v: v }); inflight.delete(key); return v; },
      (e) => { cache.set(key, { t: Date.now(), err: e }); inflight.delete(key); throw e; });
    inflight.set(key, p);
    return p;
  }
  return async function details(ysym) {
    const [d, s, i] = await Promise.allSettled([
      memo('d:' + ysym, TTL_D, () => provider.chart(ysym, '1y', '1d')),
      memo('s:' + ysym, TTL_S, () => provider.summary(ysym)),
      memo('i:' + ysym, TTL_I, () => provider.chart(ysym, '1d', '5m'))
    ]);
    if (d.status !== 'fulfilled' && s.status !== 'fulfilled') {
      return { status: 'unavailable', symbol: ysym, error: String((d.reason && d.reason.message) || 'Data source not reachable.') };
    }
    const out = { status: 'ok', symbol: ysym, source: 'Yahoo Finance', asOf: Date.now(), partial: d.status !== 'fulfilled' || s.status !== 'fulfilled' };
    out.candles = { d: d.status === 'fulfilled' ? d.value : [], i: i.status === 'fulfilled' ? i.value : [] };
    const t = d.status === 'fulfilled' ? technicals(d.value) : null;
    out.technicals = t ? t.technicals : null;
    out.series = t ? t.series : null;
    out.fundamentals = s.status === 'fulfilled' ? s.value.fundamentals : null;
    out.profile = s.status === 'fulfilled' ? s.value.profile : null;
    return out;
  };
}

/* ----------------------------- Yahoo provider ----------------------------- */
function yahooProvider() {
  let cookie = '', crumb = '', crumbAt = 0;
  async function auth() {
    if (crumb && Date.now() - crumbAt < 25 * 60000) return;
    const r1 = await fetch(yCookieUrl(), { redirect: 'manual', headers: { 'User-Agent': UA } });
    const rawC = r1.headers.getSetCookie ? r1.headers.getSetCookie() : String(r1.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_]+=)/);
    cookie = rawC.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
    const r2r = await fetch(yBase() + '/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } });
    const c = (await r2r.text()).trim();
    if (!r2r.ok || !c || c.length > 40) throw new Error('Yahoo did not give a session.');
    crumb = c; crumbAt = Date.now();
  }
  async function getJson(url, needCrumb) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (needCrumb) await auth();
      const full = needCrumb ? url + (url.indexOf('?') >= 0 ? '&' : '?') + 'crumb=' + encodeURIComponent(crumb) : url;
      const r = await fetch(full, { headers: { 'User-Agent': UA, Accept: 'application/json', Cookie: cookie } });
      if ((r.status === 401 || r.status === 403) && needCrumb && attempt === 0) { crumb = ''; continue; }
      if (!r.ok) throw new Error('Yahoo returned ' + r.status);
      return r.json();
    }
    throw new Error('Yahoo session failed.');
  }
  return {
    async chart(sym, range, interval) {
      const j = await getJson(yBase() + '/v8/finance/chart/' + encodeURIComponent(sym) + '?range=' + range + '&interval=' + interval + '&includePrePost=false', false);
      const res = j.chart && j.chart.result && j.chart.result[0];
      if (!res || !res.timestamp || !res.indicators || !res.indicators.quote || !res.indicators.quote[0]) throw new Error('No chart data for ' + sym);
      const q = res.indicators.quote[0], out = [];
      res.timestamp.forEach((t, k) => {
        const c = q.close && q.close[k];
        if (c === null || c === undefined) return;
        const o = q.open[k] == null ? c : q.open[k], h = q.high[k] == null ? c : q.high[k], l = q.low[k] == null ? c : q.low[k];
        out.push([t * 1000, r2(o), r2(h), r2(l), r2(c), (q.volume && q.volume[k]) || 0]);
      });
      if (!out.length) throw new Error('Empty chart for ' + sym);
      return out;
    },
    async summary(sym) {
      const j = await getJson(yBase() + '/v10/finance/quoteSummary/' + encodeURIComponent(sym) + '?modules=summaryDetail,defaultKeyStatistics,financialData,assetProfile,price', true);
      const r = j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0];
      if (!r) throw new Error('No fundamentals for ' + sym);
      const sd = r.summaryDetail || {}, ks = r.defaultKeyStatistics || {}, fd = r.financialData || {}, ap = r.assetProfile || {}, pr = r.price || {};
      return {
        fundamentals: {
          marketCap: money(pr.marketCap || sd.marketCap), pe: fin(sd.trailingPE), forwardPe: fin(sd.forwardPE || ks.forwardPE),
          pb: fin(ks.priceToBook), eps: fin(ks.trailingEps), bookValue: fin(ks.bookValue), dividendYield: pct(sd.dividendYield),
          payoutRatio: pct(sd.payoutRatio), beta: fin(sd.beta || ks.beta),
          roe: pct(fd.returnOnEquity), roa: pct(fd.returnOnAssets), profitMargin: pct(fd.profitMargins || ks.profitMargins),
          operatingMargin: pct(fd.operatingMargins), grossMargin: pct(fd.grossMargins),
          revenueGrowth: pct(fd.revenueGrowth), earningsGrowth: pct(fd.earningsGrowth),
          revenue: money(fd.totalRevenue), ebitda: money(fd.ebitda), totalDebt: money(fd.totalDebt), totalCash: money(fd.totalCash),
          freeCashFlow: money(fd.freeCashflow), debtToEquity: fin(fd.debtToEquity), currentRatio: fin(fd.currentRatio),
          analystRating: fd.recommendationKey || null, targetPrice: fin(fd.targetMeanPrice), analysts: fin(fd.numberOfAnalystOpinions),
          high52: fin(sd.fiftyTwoWeekHigh), low52: fin(sd.fiftyTwoWeekLow), sharesOutstanding: fin(ks.sharesOutstanding)
        },
        profile: {
          name: pr.longName || pr.shortName || null, sector: ap.sector || null, industry: ap.industry || null,
          summary: ap.longBusinessSummary ? String(ap.longBusinessSummary).slice(0, 900) : null,
          employees: fin(ap.fullTimeEmployees), website: ap.website || null, city: ap.city || null
        }
      };
    }
  };
}

module.exports = { createStockDetails, yahooProvider, technicals };
