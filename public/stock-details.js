'use strict';

const marketDetails = (() => {
  const panel = $('market-details');
  const navigation = $('details-tabs');
  const overview = $('details-overview');
  const technical = $('details-technicals');
  const status = $('details-status');
  const refresh = $('details-retry');
  const fmt = (x, options) => Number.isFinite(x) ? new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2, ...options }).format(x) : '—';
  const money = (value, currency) => fmt(value, { style: 'currency', currency: /^[A-Z]{3}$/.test(currency ?? '') ? currency : 'INR' });
  const amount = (value, currency) => currency === 'INR' && Number.isFinite(value) ? '₹' + fmt(value / 1e7) + ' Cr' : currency ? money(value, currency) : fmt(value);
  const pct = (x) => Number.isFinite(x) ? fmt(x) + '%' : '—';
  const stamp = (date) => new Date(date).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST';
  const metric = (rows) => '<dl class="details-metrics">' + rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('') + '</dl>';
  const table = (headers, rows) => '<table class="details-table"><thead><tr>' + headers.map((h) => `<th scope="col">${esc(h)}</th>`).join('') + '</tr></thead><tbody>' +
    rows.map(([label, ...values]) => `<tr><th scope="row">${esc(label)}</th>${values.map((val) => `<td>${esc(val)}</td>`).join('')}</tr>`).join('') + '</tbody></table>';
  const card = (title, html) => `<section class="details-card"><h3>${title}</h3>${html}</section>`;
  let selected, response, sequence = 0, period = 'quarterly';

  function activate(button) {
    for (const tab of navigation.querySelectorAll('button')) {
      const on = tab === button;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      $(tab.getAttribute('aria-controls')).hidden = !on;
    }
  }
  navigation.addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab) activate(tab);
  });
  navigation.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...navigation.querySelectorAll('button')];
    const tab = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs.find((item) => item !== event.target);
    if (tab) { event.preventDefault(); activate(tab); tab.focus(); }
  });

  function renderFinancials() {
    const data = response.financials;
    const rows = data[period];
    $('details-financials').innerHTML = rows.length ? table(['Period ended', 'Revenue', 'Net profit'], rows.map((r) => [r.date, amount(r.revenue, data.currency), amount(r.profit, data.currency)]))
      : '<p class="mu">Yahoo has no figures for this period.</p>';
  }

  overview.addEventListener('click', (event) => {
    const button = event.target.closest('[data-period]');
    if (!button) return;
    period = button.dataset.period;
    for (const choice of overview.querySelectorAll('[data-period]')) choice.setAttribute('aria-pressed', String(choice === button));
    renderFinancials();
  });

  function renderOverview(data) {
    const q = data.quote, f = data.fundamentals, h = data.holdings;
    const price = (value) => money(value, q.currency);
    overview.innerHTML =
      card('Performance', metric([['Yahoo price', price(q.price)], ['Open', price(q.open)], ['Previous close', price(q.prevClose)], ['Volume', fmt(q.volume)],
        ['Day low', price(q.low)], ['Day high', price(q.high)], ['52-week low', price(q.low52)], ['52-week high', price(q.high52)]])) +
      card('Fundamentals', metric([['Market cap', amount(f.marketCap, q.currency)], ['P/E (TTM)', fmt(f.pe)], ['ROE', pct(f.roePct)],
        ['EPS (TTM)', price(f.eps)], ['P/B', fmt(f.pb)], ['Dividend yield', pct(f.dividendYieldPct)], ['Book value', price(f.bookValue)],
        ['Debt-to-equity', f.debtToEquityPct == null ? '—' : fmt(f.debtToEquityPct / 100) + '×'], ['Industry', f.industry ?? '—']])) +
      card('Financial performance', `<div class="details-period" aria-label="Financial period"><button type="button" data-period="quarterly" aria-pressed="${period === 'quarterly'}">Quarterly</button><button type="button" data-period="yearly" aria-pressed="${period === 'yearly'}">Yearly</button></div><div id="details-financials"></div>`) +
      card('Shareholding', metric([['Promoters (NSE filing)', pct(h.promoterPct)], ['Institutions (Yahoo)', pct(h.institutionalPct)], ['Insiders (Yahoo)', pct(h.insiderPct)]]) +
        '<p class="mu">Yahoo does not report the NSE promoter breakdown. Insider holdings are a separate figure.</p>');
    renderFinancials();
  }

  function renderTechnicals(data) {
    const t = data.technicals;
    if (!t) { technical.innerHTML = '<p class="mu">No completed daily candles available for this stock.</p>'; return; }
    const price = (value) => money(value, data.quote.currency);
    const label = t.summary.label;
    const signal = (value) => value ? value[0].toUpperCase() + value.slice(1) : '—';
    technical.innerHTML =
      card('Summary', `<p class="details-verdict ${label === 'Bullish' ? 'up' : label === 'Bearish' ? 'dn' : 'mu'}">${label ?? 'Not enough data'}</p>` +
        metric([['Bullish', t.summary.bullish], ['Neutral', t.summary.neutral], ['Bearish', t.summary.bearish]]) +
        `<p class="mu">${t.samples} daily candles through ${esc(t.date)}. Votes use RSI, MACD histogram and the close vs available SMAs.</p>`) +
      card('Indicators', table(['Indicator', 'Value', 'Signal'], [['RSI (14)', fmt(t.rsi), signal(t.signals.rsi)],
        ['MACD (12, 26, 9)', fmt(t.macd.value), signal(t.signals.macd)], ['MACD signal line', fmt(t.macd.signal), '—'],
        ['MACD histogram', fmt(t.macd.histogram), '—'], ['Beta vs Nifty 50', fmt(t.beta), t.beta != null ? t.betaSamples + ' matched returns' : '—']])) +
      card('Support and resistance', t.pivots ? metric([['R3', price(t.pivots.r3)], ['R2', price(t.pivots.r2)], ['R1', price(t.pivots.r1)],
        ['Pivot', price(t.pivots.pivot)], ['S1', price(t.pivots.s1)], ['S2', price(t.pivots.s2)], ['S3', price(t.pivots.s3)]]) +
        `<p class="mu">Classic pivots for the next session, based on the completed ${esc(t.pivots.date)} candle.</p>` : '<p class="mu">No complete high and low available.</p>') +
      card('Moving averages', table(['Period', 'SMA', 'EMA'], t.averages.map((r) => [r.period + 'D', price(r.sma), price(r.ema)])));
  }

  async function load(symbol) {
    const request = ++sequence;
    status.textContent = 'Loading Yahoo Finance data…';
    refresh.hidden = true;
    panel.setAttribute('aria-busy', 'true');
    const data = await api('stock/' + encodeURIComponent(symbol) + '/details');
    if (request !== sequence) return;
    panel.setAttribute('aria-busy', 'false');
    const messages = {
      unsupported: 'Yahoo market data does not apply to this instrument.',
      not_found: 'Yahoo Finance has no data for this NSE symbol.',
      busy: 'Market data is busy. Try again shortly.',
      unavailable: 'Yahoo Finance is temporarily unavailable.'
    };
    if (!['ok', 'partial'].includes(data.status)) {
      status.textContent = messages[data.status] ?? messages.unavailable;
      refresh.hidden = data.status === 'unsupported' || data.status === 'not_found';
      return;
    }
    response = data;
    const q = data.quote;
    status.textContent = 'Yahoo Finance · ' + (q.asOf ? 'Quote as of ' + stamp(q.asOf) : 'Quote time unavailable') +
      (q.delayMinutes > 0 ? ' · ' + q.delayMinutes + ' min exchange delay' : '') +
      (data.status === 'partial' ? ' · Some sections temporarily unavailable' : '');
    refresh.hidden = false;
    renderOverview(data);
    renderTechnicals(data);
  }

  refresh.addEventListener('click', () => { if (selected) load(selected); });
  return {
    select(symbol, instrument) {
      ++sequence;
      selected = symbol;
      response = null;
      period = 'quarterly';
      overview.innerHTML = '';
      technical.innerHTML = '';
      activate(navigation.querySelector('button'));
      panel.setAttribute('aria-busy', 'false');
      refresh.hidden = true;
      panel.hidden = !symbol || (!!instrument && instrument.kind !== 'EQ');
      if (!panel.hidden) load(symbol);
    }
  };
})();
