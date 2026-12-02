'use strict';

const INTERVAL = 15_000;
const INDEX_SYMBOLS = { NIFTY: '^NSEI', SENSEX: '^BSESN' };
const indexEntries = Object.entries(INDEX_SYMBOLS);
const istOffset = 330 * 60_000;

function sessionAt(time) {
  const ist = new Date(time + istOffset);
  const day = ist.getUTCDay();
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return { date: ist.toISOString().slice(0, 10), open: day >= 1 && day <= 5 && minute >= 555 && minute < 930 };
}

function marketSymbol(symbol, catalog) {
  if (Object.hasOwn(INDEX_SYMBOLS, symbol)) return INDEX_SYMBOLS[symbol];
  return catalog.has(symbol) ? symbol + '.NS' : null;
}

function positive(value) { return Number.isFinite(value) && value > 0 ? value : null; }
function finite(value) { return Number.isFinite(value) ? value : null; }

function parseQuote(raw, source, now, session) {
  const price = positive(raw.regularMarketPrice);
  const asOf = +raw.regularMarketTime;
  if (!price || !Number.isFinite(asOf) || asOf <= 0 || asOf > now + 5000) return null;
  const quoteSession = sessionAt(asOf);
  const delayMinutes = finite(raw.exchangeDataDelayedBy);
  const allowedAge = (Math.max(0, Math.min(delayMinutes ?? 0, 30)) + 5) * 60_000;
  if (!quoteSession.open || quoteSession.date !== session.date || now - asOf > allowedAge) return null;
  const changePct = finite(raw.regularMarketChangePercent);
  const prev = positive(raw.regularMarketPreviousClose) ??
    (changePct !== null && changePct > -100 ? positive(price / (1 + changePct / 100)) : null);
  return {
    source, price, asOf, prev,
    change: finite(raw.regularMarketChange) ?? (prev === null ? null : price - prev), changePct,
    open: positive(raw.regularMarketOpen), high: positive(raw.regularMarketDayHigh), low: positive(raw.regularMarketDayLow),
    delayMinutes
  };
}

function createLiveMarket({ catalog, providers, getInterest, apply, emit, clock = Date.now, batchSize = 50 }) {
  let enabled = false, state = 'off', generation = 0, inFlight = false, sources = [];
  const cooldowns = new Map();
  let lastSyncAt = null, viewedCursor = 0, trackedCursor = 0, stageCursor = 0, relayStageCursor = 0;
  let relayAt = null, relaySources = [], relayState = 'waiting';
  const quotes = new Map();
  const snapshot = () => {
    const now = clock();
    const relayCurrent = enabled && relayAt && now - relayAt <= 45_000 && sessionAt(now).date === sessionAt(relayAt).date;
    return { enabled, status: enabled && !sessionAt(now).open ? 'closed' : relayCurrent ? relayState : state,
      lastSyncAt: relayCurrent ? relayAt : lastSyncAt, sources: relayCurrent ? relaySources : sources };
  };
  function publish(changed = []) { emit(snapshot(), changed); }
  function setEnabled(on, reset = false) {
    if (enabled === on && !reset) return;
    enabled = on;
    generation++;
    quotes.clear();
    lastSyncAt = null;
    sources = [];
    relayAt = null;
    relaySources = [];
    state = on ? 'waiting' : 'off';
    publish();
  }

  function pick(values, limit, cursor) {
    const count = Math.min(limit, values.length);
    return Array.from({ length: count }, (_, i) => values[(cursor + i) % values.length]);
  }

  function relaySymbols() {
    const { viewed, tracked, stage = [] } = getInterest();
    return ['NIFTY', 'SENSEX', ...new Set([...viewed, ...tracked, ...stage].filter((symbol) => catalog.has(symbol)))];
  }

  function relayBatch() {
    const { viewed, tracked, stage = [] } = getInterest();
    const priority = [...new Set([...viewed, ...tracked])].filter((symbol) => catalog.has(symbol));
    const prioritySet = new Set(priority);
    const rest = [...new Set(stage)].filter((symbol) => catalog.has(symbol) && !prioritySet.has(symbol));
    // Preserve participant interest in every browser request while rotating the full stage universe.
    const selected = pick(rest, 200, relayStageCursor);
    relayStageCursor += selected.length;
    return ['NIFTY', 'SENSEX', ...priority, ...selected];
  }

  function acceptRelay(rows, requested) {
    const now = clock(), session = sessionAt(now);
    if (!enabled || !session.open) return { error: 'Live market sync is off or outside exchange hours.' };
    const allowed = new Set(relaySymbols());
    const changed = [], connected = new Set(), accepted = new Set();
    for (const row of rows) {
      const delay = row?.delayMinutes ?? 0;
      if (!row || !allowed.has(row.symbol) || accepted.has(row.symbol) ||
          !['tradingview', 'yahoo'].includes(row.source) ||
          !Number.isFinite(row.timestamp) || !Number.isFinite(row.price) ||
          !Number.isFinite(row.changePct) || row.changePct <= -100 || !Number.isFinite(delay) ||
          delay < 0 || delay > 30) continue;
      const quote = parseQuote({ regularMarketPrice: row.price, regularMarketTime: row.timestamp,
        regularMarketChangePercent: row.changePct, exchangeDataDelayedBy: delay },
      'browser-' + row.source, now, session);
      const previous = quotes.get(row.symbol);
      if (!quote || (previous && quote.asOf < previous.asOf)) continue;
      if (!previous || Object.keys(quote).some((prop) => quote[prop] !== previous[prop])) {
        if (apply(row.symbol, quote) === false) continue;
        quotes.set(row.symbol, quote);
        changed.push(row.symbol);
      }
      accepted.add(row.symbol);
      connected.add(quote.source);
    }
    if (accepted.size) {
      relayAt = now;
      relaySources = [...connected];
      const expected = Array.isArray(requested) && requested.length && requested.every((symbol) => allowed.has(symbol))
        ? new Set(requested).size : allowed.size;
      relayState = accepted.size >= expected ? 'syncing' : 'partial';
      publish(changed);
    }
    return { accepted: accepted.size, rejected: rows.length - accepted.size };
  }

  async function poll() {
    if (!enabled) return;
    const now = clock();
    const session = sessionAt(now);
    if (!session.open || inFlight) { publish(); return; }
    if (lastSyncAt && sessionAt(lastSyncAt).date !== session.date) {
      state = 'waiting';
      lastSyncAt = null;
      sources = [];
    }
    const { viewed, tracked, stage = [] } = getInterest();
    const prioritized = [...new Set(viewed)].filter((s) => catalog.has(s));
    const other = [...new Set(tracked)].filter((s) => catalog.has(s) && !prioritized.includes(s));
    const room = batchSize - indexEntries.length;
    const prioritySet = new Set([...prioritized, ...other]);
    const stageOther = [...new Set(stage)].filter((s) => catalog.has(s) && !prioritySet.has(s));
    const stageLimit = stageOther.length ? Math.min(stageOther.length, Math.ceil(room / 4)) : 0;
    const priorityRoom = room - stageLimit;
    // Reserve room for watchlists/holdings even if many different stocks are open.
    const viewLimit = other.length ? priorityRoom - Math.min(other.length, Math.ceil(priorityRoom / 4)) : priorityRoom;
    const primary = pick(prioritized, viewLimit, viewedCursor);
    const extra = pick(other, priorityRoom - primary.length, trackedCursor);
    const stageBatch = pick(stageOther, room - primary.length - extra.length, stageCursor);
    viewedCursor += primary.length;
    trackedCursor += extra.length;
    stageCursor += stageBatch.length;
    const request = new Map([...indexEntries, ...primary.concat(extra, stageBatch).map((s) => [s, marketSymbol(s, catalog)])].map(([s, y]) => [y, s]));
    const epoch = generation;
    inFlight = true;
    const stillCurrent = (time) => epoch === generation && sessionAt(time).open && sessionAt(time).date === session.date;
    try {
      const accepted = new Map();
      let unavailable = false;
      for (const { source, fetchQuotes } of providers) {
        if (accepted.size === request.size || !stillCurrent(clock())) break;
        if (clock() < (cooldowns.get(source) ?? 0)) { unavailable = true; continue; }
        try {
          const missing = [...request.keys()].filter((key) => !accepted.has(key));
          const result = await fetchQuotes(missing);
          const time = clock();
          if (!stillCurrent(time)) return;
          for (const raw of result) {
            const symbol = request.get(raw.symbol);
            if (!symbol || accepted.has(raw.symbol)) continue;
            const quote = parseQuote(raw, source, time, session);
            const previous = quotes.get(symbol);
            if (!quote || (previous && quote.asOf < previous.asOf)) continue;
            accepted.set(raw.symbol, quote);
          }
        } catch (error) {
          if (!stillCurrent(clock())) return;
          const status = Number(error?.code ?? error?.status ?? error?.statusCode);
          const blocked = [401, 403, 429].includes(status) || /too many requests/i.test(error?.message ?? '');
          cooldowns.set(source, clock() + (blocked ? 5 * 60_000 : 60_000));
          unavailable = true;
        }
      }
      const time = clock();
      if (!stillCurrent(time)) return;
      const changed = [];
      const connected = new Set();
      let valid = 0;
      for (const [key, quote] of accepted) {
        const symbol = request.get(key);
        const previous = quotes.get(symbol);
        if (previous && (quote.asOf < previous.asOf ||
            (quote.asOf === previous.asOf && previous.source.startsWith('browser-')))) continue;
        if (!previous || Object.keys(quote).some((prop) => quote[prop] !== previous[prop])) {
          if (apply(symbol, quote) === false) continue;
          quotes.set(symbol, quote);
          changed.push(symbol);
        }
        valid++;
        connected.add(quote.source);
      }
      if (valid) lastSyncAt = time;
      sources = [...connected];
      state = valid === request.size ? 'syncing' : valid ? 'partial' : unavailable ? 'unavailable' : 'waiting';
      publish(changed);
    } finally {
      inFlight = false;
    }
  }
  return { poll, snapshot, setEnabled, relaySymbols, relayBatch, acceptRelay, generation: () => generation, quote: (symbol) => enabled ? quotes.get(symbol) : undefined };
}

module.exports = { INTERVAL, createLiveMarket, marketSymbol, sessionAt };
