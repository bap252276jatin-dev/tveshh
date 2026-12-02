'use strict';

const { SaxesParser } = require('saxes');

const MARKETS_RSS = 'https://economictimes.indiatimes.com/rssfeeds/1977021501.cms';
const RSS_LIMIT = 512 * 1024;
const RSS_INTERVAL = 60_000;
const HEADLINE_LIFETIME = 48 * 60 * 60_000;

function parseHeadlines(xml) {
  if (Buffer.byteLength(xml) > RSS_LIMIT) return [];
  const rows = [];
  const parser = new SaxesParser();
  const stack = [];
  let item, valid = true;
  parser.on('doctype', () => { valid = false; });
  parser.on('error', () => { valid = false; });
  parser.on('opentag', ({ name }) => {
    stack.push(name);
    if (stack.join('/') === 'rss/channel/item') item = { title: '', pubDate: '' };
  });
  const append = (text) => {
    const field = stack.at(-1);
    if (item && stack.length === 4 && Object.hasOwn(item, field)) item[field] += text;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (item && stack.length === 3) {
      const headline = item.title.replace(/\s+/g, ' ').trim().slice(0, 240);
      const t = Date.parse(item.pubDate);
      if (headline && Number.isFinite(t)) rows.push({ headline, t });
      item = null;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return valid ? rows.sort((a, b) => b.t - a.t).slice(0, 30) : [];
}

function createHeadlineFeed({ fetcher = fetch, enabled = true, clock = Date.now } = {}) {
  let rows = [], nextFetch = -Infinity, inFlight = null;
  async function refresh() {
    if (!enabled || clock() < nextFetch) return;
    if (inFlight) return inFlight;
    nextFetch = clock() + RSS_INTERVAL;
    inFlight = (async () => {
      try {
        const response = await fetcher(MARKETS_RSS, { signal: AbortSignal.timeout(6_000) });
        if (!response.ok || !response.body) return;
        let size = 0;
        const chunks = [];
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > RSS_LIMIT) return;
          chunks.push(chunk);
        }
        const parsed = parseHeadlines(Buffer.concat(chunks).toString('utf8'));
        if (parsed.length) rows = parsed;
      } catch { /* Keep cached headlines during publisher/network outages. */ }
    })();
    try { await inFlight; } finally { inFlight = null; }
  }
  return { refresh, headlines: () => rows.filter((n) => clock() - n.t <= HEADLINE_LIFETIME && n.t <= clock() + 300_000) };
}

function tagHeadline(headline, instruments) {
  const words = new Set(headline.toUpperCase().match(/[A-Z0-9&-]+/g) || []);
  if (/\bBANK\s*NIFTY\b/i.test(headline)) return 'BANKNIFTY';
  if (/\bZOMATO\b/i.test(headline) && instruments.some((i) => i.sym === 'ETERNAL')) return 'ETERNAL';
  const normalized = headline.toUpperCase().replace(/[^A-Z0-9]+/g, ' ');
  return instruments.find(({ sym, name }) => {
    if (sym.length >= 3 && !['ALL', 'IT', 'ARE'].includes(sym) && words.has(sym)) return true;
    const meaningful = name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().replace(/\s+(?:LTD|LIMITED)$/, '');
    return meaningful.includes(' ') && (' ' + normalized + ' ').includes(' ' + meaningful + ' ');
  })?.sym || '';
}

function stageSchedule(now, squareOffTime) {
  const offset = 330 * 60_000;
  const ist = new Date(now + offset);
  const midnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - offset;
  const weekday = ist.getUTCDay() % 6 !== 0;
  const [hours, minutes] = String(squareOffTime).split(':').map(Number);
  const squareOff = hours * 60 + minutes;
  return {
    weekday, openAt: midnight + 555 * 60_000, closeAt: midnight + 930 * 60_000,
    squareAt: Number.isInteger(squareOff) && minutes >= 0 && minutes < 60 && squareOff >= 555 && squareOff < 930 ? midnight + squareOff * 60_000 : null
  };
}

function createRankTracker() {
  let order = [], changes = new Map();
  return (teams) => {
    if (teams.length !== order.length || teams.some(({ key }, i) => key !== order[i])) {
      const previous = new Map(order.map((key, i) => [key, i + 1]));
      order = teams.map(({ key }) => key);
      changes = new Map(teams.map(({ key, rank }) => [key, previous.has(key) ? previous.get(key) - rank : 0]));
    }
    return teams.slice(0, 10).map((team) => ({ ...team, movement: changes.get(team.key) || 0 }));
  };
}

function createStageStream(snapshot) {
  const clients = new Set();
  function send(res, message) {
    if (res.writableEnded || !res.write(message)) {
      clients.delete(res);
      res.end();
    }
  }
  function publish() {
    if (!clients.size) return;
    const message = 'data: ' + JSON.stringify(snapshot()) + '\n\n';
    for (const res of clients) send(res, message);
  }
  function connect(req, res) {
    if (clients.size >= 40) return res.status(503).json({ error: 'Stage stream is busy.' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    clients.add(res);
    res.on('close', () => clients.delete(res));
    send(res, 'retry: 3000\ndata: ' + JSON.stringify(snapshot()) + '\n\n');
  }
  return { connect, publish, watching: () => clients.size > 0 };
}

module.exports = { MARKETS_RSS, parseHeadlines, createHeadlineFeed, tagHeadline, stageSchedule, createRankTracker, createStageStream };
