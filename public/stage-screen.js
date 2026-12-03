'use strict';

const byId = (id) => document.getElementById(id);
const safe = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const whole = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clockFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
const signed = (n) => (n > 0 ? '+' : '') + decimal.format(n);
const color = (n) => n > 0 ? 'up' : n < 0 ? 'down' : '';
const money = (n, format = decimal) => '₹' + format.format(n);
const arrow = (n) => n > 0 ? '▲ ' : n < 0 ? '▼ ' : '';
const empty = (text) => '<p class="empty">' + safe(text) + '</p>';
const markup = new Map();
let state, receivedAt, audio, soundOn = false, previousLeader = '';
let leaderTimer, breakingTimer, lastBreaking, newsOffset = 0;

function html(id, value) {
  if (markup.get(id) === value) return;
  byId(id).innerHTML = value;
  markup.set(id, value);
}

function renderClock() {
  if (!state) return;
  const now = state.now + (performance.now() - receivedAt);
  const { weekday, openAt, squareAt, closeAt } = state.schedule;
  const scheduledOpen = weekday && now >= openAt && now < closeAt;
  const square = scheduledOpen && state.open && squareAt !== null && now >= squareAt;
  const phase = !scheduledOpen ? 'closed' : !state.open ? 'paused' : square ? 'square' : 'live';
  const status = byId('market-status');
  status.className = 'status ' + phase;
  status.lastElementChild.textContent = {
    closed: 'MARKET CLOSED', paused: 'MARKET PAUSED', square: 'AUTO SQUARE-OFF & FINAL CALCULATION', live: 'MARKET LIVE'
  }[phase];
  const remaining = weekday ? Math.max(0, Math.ceil((closeAt - now) / 1000)) : 0;
  byId('time-left').textContent = [Math.floor(remaining / 3600), Math.floor(remaining / 60) % 60, remaining % 60]
    .map((n) => String(n).padStart(2, '0')).join(':');
  byId('clock-label').textContent = remaining ? 'LEFT · IST' : 'IST CLOSE';
  byId('countdown').classList.toggle('final', scheduledOpen && remaining <= 300);
}

function quoteFresh(q, now, schedule) {
  return q.quoteSource && schedule.weekday && now >= schedule.openAt && now < schedule.closeAt &&
    q.quoteAsOf >= schedule.openAt && now - q.quoteAsOf <= ((q.quoteDelayMinutes || 0) + 5) * 60_000;
}

function renderMarkets() {
  for (const q of state.indices) {
    const id = q.sym.toLowerCase();
    byId(id + '-price').textContent = decimal.format(q.ltp);
    const change = byId(id + '-change');
    const fresh = quoteFresh(q, state.now, state.schedule);
    const label = fresh ? q.quoteDelayMinutes > 0 ? q.quoteDelayMinutes + 'm delay' : 'Exchange'
      : q.quoteAsOf ? 'Last quote' : 'Competition';
    change.className = color(q.chgPct);
    change.textContent = signed(q.chg) + ' (' + signed(q.chgPct) + '%) · ' + label;
  }
  byId('stock-count').textContent = state.moverLiveSync
    ? whole.format(state.moverCount) + ' STOCKS · ' + whole.format(state.moverFreshCount) + ' RECENT QUOTES'
    : whole.format(state.moverCount) + ' STOCKS · COMPETITION PRICES';
  const anyQuote = state.stocks.some((q) => quoteFresh(q, state.now, state.schedule));
  byId('tape-mode').textContent = anyQuote ? 'EXCHANGE / COMPETITION' : 'COMPETITION PRICES';
  const mover = (p) => {
    const recent = quoteFresh(p, state.now, state.schedule);
    const age = state.moverLiveSync ? (recent ? (p.quoteDelayMinutes > 0 ? ' · ' + p.quoteDelayMinutes + 'm delay' : '') : ' · last price') : '';
    return '<div class="mover"><b>' + safe(p.sym) + '<small class="mover-age">' + safe(age) + '</small></b><span class="' + color(p.chgPct) + '">' + signed(p.chgPct) + '%</span></div>';
  };
  html('gainers', state.gainers.map(mover).join('') || empty('No gainers'));
  html('losers', state.losers.map(mover).join('') || empty('No losers'));
  ribbon('stock-ribbon', state.stocks.map((p) => '<b>' + safe(p.sym) + '</b> &nbsp;' + money(p.ltp) +
    ' &nbsp;<span class="' + color(p.chgPct) + '">' + arrow(p.chgPct) + signed(p.chgPct) + '%</span>'));
}

function renderTeams() {
  const hidden = !state.frozenAt;
  byId('freeze').hidden = hidden;
  byId('team-count').textContent = state.teamCount + (state.teamCount === 1 ? ' team' : ' teams');
  const teams = state.teams;
  html('teams', teams.map((t) => {
    const move = hidden ? t.movement : 0;
    return '<div role="row" class="rank-row team"><span role="cell" class="rank-badge medal-' + t.rank + '">#' + t.rank +
      '</span><span role="cell" class="move ' + color(move) + '">' + (move ? arrow(move) + (move > 0 ? '+' : '') + move : '—') +
      '</span><span role="cell" class="team-label"><b>' + safe(t.name) + '</b><small>' +
      safe(t.college || (t.members + (t.members === 1 ? ' member' : ' members'))) +
      '</small></span><span role="cell" class="worth">' + money(t.equity, whole) +
      '</span><span role="cell" class="return ' + color(t.pct) + '">' + (t.pct === null ? '—' : signed(t.pct) + '%') + '</span></div>';
  }).join('') || empty('Waiting for teams to join.'));
  const leader = teams[0];
  if (!leader) previousLeader = '';
  else if (hidden && !stateResync) {
    if (previousLeader && previousLeader !== leader.key) {
      clearTimeout(leaderTimer);
      const alert = byId('leader-alert');
      alert.textContent = '👑 NEW MARKET LEADER: ' + leader.name + ' takes #1 Spot!';
      alert.hidden = false;
      leaderTimer = setTimeout(() => { alert.hidden = true; }, 5000);
    }
    previousLeader = leader.key;
  } else if (hidden) previousLeader = leader.key;
  if (!hidden) {
    previousLeader = leader?.key || '';
    byId('leader-alert').hidden = true;
  }
}

function renderNews() {
  if (!state) return;
  const items = state.news;
  const pinned = byId('pinned');
  pinned.hidden = !state.announcement;
  pinned.textContent = state.announcement ? '📌 ' + state.announcement : '';
  byId('news-source').textContent = state.rssAvailable ? 'ECONOMIC TIMES · EVENT DESK' : 'EVENT DESK · RSS UNAVAILABLE';
  const count = Math.min(items.length, 3);
  const rotated = Array.from({ length: count }, (_, i) => items[(newsOffset + i) % items.length]);
  html('news-list', rotated.map((n) => '<div class="headline">' +
    (n.tag ? '<span class="tag">[' + safe(n.tag) + ']</span>' : '') +
    '<div class="headline-main"><b>' + safe(n.headline) + '</b><small class="eyebrow">' +
    safe(n.source) + ' · ' + safe(clockFormat.format(n.t)) + '</small></div></div>').join('') || empty('Waiting for headlines.'));
  const rules = [
    'EVENT RULE · Use virtual capital only. Competition prices can differ from exchange prices.',
    state.frozenAt ? 'EVENT RULE · Standings frozen for blind trading' : 'EVENT RULE · Follow the organisers’ announcements for round and trading rules.'
  ];
  ribbon('news-ribbon', [state.announcement && '📌 ' + state.announcement,
    ...items.slice(0, 8).map((n) => (n.tag ? '[' + n.tag + '] ' : '') + n.headline + ' — ' + n.source), ...rules].filter(Boolean).map(safe));
}

const ribbons = new Map();
function ribbon(id, items) {
  const area = byId(id);
  const track = area.firstElementChild;
  const key = items.join('\n');
  const previous = ribbons.get(id);
  if (previous?.key === key) return;
  const first = track.firstElementChild || document.createElement('div');
  const second = track.lastElementChild || document.createElement('div');
  first.className = second.className = 'ticker-group';
  second.setAttribute('aria-hidden', 'true');
  first.innerHTML = second.innerHTML = items.map((item) => '<span class="ticker-item">' + item + '</span>').join('');
  if (!previous) {
    track.append(first, second);
    new ResizeObserver(() => sizeRibbon(area, track, first)).observe(area);
  }
  ribbons.set(id, { key });
  sizeRibbon(area, track, first);
}
function sizeRibbon(area, track, first) {
  track.style.setProperty('--ribbon-width', area.clientWidth + 'px');
  const size = first.getBoundingClientRect().width;
  const duration = Math.max(12, size / Math.max(35, area.clientWidth * .055));
  if (Math.abs(duration - (Number(track.dataset.seconds) || 0)) > .2) {
    track.style.setProperty('--duration', duration + 's');
    track.dataset.seconds = duration;
  }
  track.classList.add('running');
}

function renderWhales() {
  html('whales', state.whales.slice(0, 3).map((w) =>
    '<div class="whale"><time>' + safe(clockFormat.format(w.t)) + '</time><div>' +
    (w.side === 'SHORTED' ? '📉 ' : '🔥 ') + '<strong>' + safe(w.team) + '</strong> ' + safe(w.side) + ' ' +
    money(w.value, whole) + ' of <b>' + safe(w.sym) + '</b> @ ' + money(w.price) + '</div></div>').join('') || empty('No qualifying trades yet.'));
}

function playChime() {
  if (!soundOn || audio?.state !== 'running') return;
  [660, 880, 784].forEach((freq, i) => {
    const start = audio.currentTime + i * .14;
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    oscillator.frequency.value = freq;
    gain.gain.setValueAtTime(.05, start);
    gain.gain.exponentialRampToValueAtTime(.001, start + .28);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(start);
    oscillator.stop(start + .28);
  });
}
function renderBreaking() {
  const n = state.breaking;
  if (!n || n.id === lastBreaking) return;
  const ttl = stateResync ? 5000 - (state.now - n.t) : 5000;
  if (ttl <= 0) return;
  lastBreaking = n.id;
  byId('breaking-text').textContent = n.headline;
  byId('breaking').hidden = false;
  if (!stateResync) playChime();
  clearTimeout(breakingTimer);
  breakingTimer = setTimeout(() => { byId('breaking').hidden = true; }, ttl);
}

byId('sound').addEventListener('click', async () => {
  try {
    if (!audio) audio = new AudioContext();
    if (audio.state === 'suspended') await audio.resume();
    soundOn = !soundOn;
    byId('sound').setAttribute('aria-pressed', String(soundOn));
    byId('sound').setAttribute('aria-label', soundOn ? 'Mute stage chime' : 'Enable stage chime');
    if (soundOn) playChime();
  } catch { byId('sound').disabled = true; }
});
byId('fullscreen').addEventListener('click', () => {
  const change = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  change.catch(() => {});
});

let stateResync = true;
const stream = new EventSource('/api/stage/stream');
stream.onmessage = (event) => {
  try { state = JSON.parse(event.data); } catch { return; }
  receivedAt = performance.now();
  byId('connection').textContent = '● CONNECTED';
  byId('connection').classList.add('connected');
  byId('competition-mode').textContent = state.open ? 'COMPETITION OPEN' : 'COMPETITION PAUSED';
  const logo = byId('college-logo');
  if (state.collegeLogo && !logo.hasAttribute('src')) { logo.src = '/college-logo.png'; logo.alt = 'College logo'; logo.hidden = false; }
  renderClock();
  renderMarkets();
  renderTeams();
  renderNews();
  renderWhales();
  renderBreaking();
  stateResync = false;
};
stream.onerror = () => {
  byId('connection').textContent = 'RECONNECTING';
  byId('connection').classList.remove('connected');
  stateResync = true;
};
setInterval(renderClock, 250);
setInterval(() => { newsOffset++; renderNews(); }, 60_000);
