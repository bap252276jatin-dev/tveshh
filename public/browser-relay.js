(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TveshBrowserRelay = factory();
})(typeof window === 'undefined' ? globalThis : window, function () {
  'use strict';
  function ticker(symbol) {
    if (symbol === 'NIFTY') return 'NSE:NIFTY';
    if (symbol === 'SENSEX') return 'BSE:SENSEX';
    return 'NSE:' + symbol;
  }
  async function fetchQuotes(symbols, fetcher) {
    fetcher = fetcher || fetch;
    const results = [];
    const batches = [];
    for (let i = 0; i < symbols.length; i += 100) batches.push(symbols.slice(i, i + 100));
    for (let i = 0; i < batches.length; i += 4) {
      const group = batches.slice(i, i + 4).map(async function (batch) {
        const byTicker = new Map(batch.map(function (symbol) { return [ticker(symbol), symbol]; }));
        const response = await fetcher('https://scanner.tradingview.com/india/scan', {
          method: 'POST', headers: { 'Content-Type': 'text/plain' }, credentials: 'omit',
          body: JSON.stringify({ symbols: { tickers: [...byTicker.keys()], query: { types: [] } },
            columns: ['close|1', 'close[1]', 'update_mode', 'time|1'] }),
          signal: AbortSignal.timeout(8000)
        });
        if (!response.ok) throw new Error('Quote source unavailable');
        const data = await response.json();
        return (Array.isArray(data.data) ? data.data : []).flatMap(function (row) {
          const symbol = byTicker.get(row.s), values = row.d;
          if (!symbol || !Array.isArray(values)) return [];
          const [price, previousClose, mode, seconds] = values;
          const delayed = typeof mode === 'string' && /^delayed_streaming_(\d+)$/.exec(mode);
          const delayMinutes = delayed ? Number(delayed[1]) / 60 : mode === 'streaming' ? 0 : NaN;
          if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(previousClose) || previousClose <= 0 ||
              !Number.isFinite(seconds) || !Number.isFinite(delayMinutes) || delayMinutes > 30) return [];
          return [{ symbol: symbol, price: price, changePct: (price / previousClose - 1) * 100, source: 'tradingview',
            timestamp: seconds * 1000, delayMinutes: delayMinutes }];
        });
      });
      const settled = await Promise.allSettled(group);
      settled.forEach(function (result) { if (result.status === 'fulfilled') results.push(...result.value); });
    }
    return results;
  }
  return { fetchQuotes: fetchQuotes };
});
