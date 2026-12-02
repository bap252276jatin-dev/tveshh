'use strict';

/* =====================================================================
   TveshDalal  -  Live mock stock-trading competition  (server.js, v2)
   Udyamita  |  Event: Tvesh
   Competition state is in memory (+ auto-save to data.json).
   ===================================================================== */

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { createStockDetails, yahooProvider } = require('./stock-details');
const { createNseProvider, createGoogleProvider } = require('./market-providers');
const { INTERVAL: LIVE_INTERVAL, createLiveMarket, marketSymbol } = require('./live-market');

const { createHeadlineFeed, tagHeadline, stageSchedule, createRankTracker, createStageStream } = require('./stage');
const mailer = require('./mailer');
let pgstore;
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' }));

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

const START_CASH = 1000000;
const LEVERAGE = 2;
const CIRCUIT_LIMIT = 0.20;
const CIRCUIT_DURATION_MS = 5 * 60_000;
const BROKERAGE_RATE = 0.001;
const SLIPPAGE = 0.0002;
const TICK_MS = 3000;
const HIST_MAX = 1200;
const EQ_HIST_MAX = 600;
const MAX_QTY = 100000;
const OPT_T = 5 / 365;
const OPT_VOL = 0.14;
const RISK_FREE = 0.065;

/* ------------------------------ helpers ------------------------------ */
const r2 = (x) => Math.round(x * 100) / 100;
const r05 = (x) => Math.max(0.05, Math.round(x * 20) / 20);
const inr = (n) => '\u20B9' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const rid = (n) => crypto.randomBytes(n).toString('hex');
const pin4 = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function cleanName(s) {
  return String(s || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}
function cleanText(s, n) {
  return String(s || '').replace(/[<>]/g, '').trim().slice(0, n || 200);
}
function clientIp(req) {
  return String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
}
function istNow() {
  const d = new Date(Date.now() + 330 * 60000);
  return { date: d.toISOString().slice(0, 10), hm: d.toISOString().slice(11, 16) };
}
function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) {
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}

/* ------------------------------ state ------------------------------ */
function defaultConfig() {
  return {
    open: false,
    signupOpen: false,
    signupMode: 'roster',
    accessMode: 'id',
    singleDevice: true,
    round: 'all',
    sector: null,
    roundEndsAt: null,
    roundEnded: false,
    autoSquareOff: true,
    squareOffTime: '15:15',
    lastSquareOffDate: '',
    announcement: '',
    stageSymbols: null,
    volMult: 1,
    liveNseSync: false,
    priceMode: process.env.PRICE_MODE === 'sim' ? 'sim' : 'frozen',
    bondRate: 6.5,
    allocationLimit: 0.4
  };
}

const DB = {
  config: defaultConfig(),
  users: Object.create(null),
  roster: [],
  pending: [],
  invites: ['TVESH26', 'UDYAMITA', 'VIP100'],
  news: [],
  stageFreeze: null,
  stageWhales: [],
  bonds: [],
  prediction: null,
  ipo: null,
  bonusCodes: {},
  modeSnap: null,
  seq: 0,
  orderSeq: 0,
  tradeSeq: 0,
  newsSeq: 0,
  audit: []
};

let SESSIONS = {};
const LOCKS = {};
let TICKNO = 0;
let BOARD_CACHE = null;

function audit(type, msg) {
  DB.audit.unshift({ t: Date.now(), type: type, msg: msg });
  if (DB.audit.length > 300) DB.audit.length = 300;
}

/* ------------------------- instruments / market ------------------------- */
const INSTR = [];
const BY = {};
const HISTORY = {};
const HISTORY_SEEDS = {};

/* Stocks come from stocks.json (NSE EQ/BE series: price, prev close, OHLC from the Bhavcopy) */
const STOCK_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'stocks.json'), 'utf8'));
const HAVE = new Set(STOCK_DATA.map((d) => d.s));
const pick = (arr) => arr.filter((x) => HAVE.has(x));
const baseOf = (k, d) => Number(process.env['BASE_' + k]) || d;
const N50 = ['RELIANCE','TCS','HDFCBANK','ICICIBANK','INFY','BHARTIARTL','SBIN','LT','ITC','HINDUNILVR','KOTAKBANK','AXISBANK','BAJFINANCE','MARUTI','SUNPHARMA','M&M','TITAN','ULTRACEMCO','NTPC','ONGC','POWERGRID','ASIANPAINT','COALINDIA','TATASTEEL','JSWSTEEL','HCLTECH','WIPRO','TECHM','BAJAJFINSV','NESTLEIND','ADANIENT','ADANIPORTS','GRASIM','HINDALCO','CIPLA','DRREDDY','EICHERMOT','APOLLOHOSP','BRITANNIA','TATACONSUM','SBILIFE','HDFCLIFE','INDUSINDBK','BEL','SHRIRAMFIN','TRENT','JIOFIN','ETERNAL','BAJAJ-AUTO','HEROMOTOCO','TMPV'];
const SENSEX30 = ['RELIANCE','TCS','HDFCBANK','ICICIBANK','INFY','BHARTIARTL','SBIN','LT','ITC','HINDUNILVR','KOTAKBANK','AXISBANK','BAJFINANCE','MARUTI','SUNPHARMA','M&M','TITAN','ULTRACEMCO','NTPC','POWERGRID','ASIANPAINT','TATASTEEL','HCLTECH','TECHM','BAJAJFINSV','NESTLEIND','ADANIPORTS','INDUSINDBK','ETERNAL','TRENT'];
const BANKS = ['HDFCBANK','ICICIBANK','SBIN','AXISBANK','KOTAKBANK','INDUSINDBK','BANKBARODA','PNB','FEDERALBNK','IDFCFIRSTB','AUBANK','BANDHANBNK'];
const ITS = ['TCS','INFY','HCLTECH','WIPRO','TECHM','LTIM','PERSISTENT','COFORGE','MPHASIS','OFSS'];
// Index levels are approximate until you set BASE_NIFTY, BASE_BANKNIFTY, BASE_SENSEX, BASE_NIFTYIT (env vars) to the real closing values.
const INDEX_DEFS = [
  { sym: 'NIFTY', name: 'Nifty 50', base: baseOf('NIFTY', 24000), cons: pick(N50) },
  { sym: 'BANKNIFTY', name: 'Bank Nifty', base: baseOf('BANKNIFTY', 51500), cons: pick(BANKS) },
  { sym: 'SENSEX', name: 'Sensex', base: baseOf('SENSEX', 79000), cons: pick(SENSEX30) },
  { sym: 'NIFTYIT', name: 'Nifty IT', base: baseOf('NIFTYIT', 38000), cons: pick(ITS) }
];

function addInstr(o) {
  if (o.kind === 'EQ') {
    o.circuitAnchor = o.price;
    o.circuitBand = 0;
    o.circuitUntil = 0;
    o.circuitDirection = null;
  }
  INSTR.push(o);
  BY[o.sym] = o;
}

function checkCircuit(ins) {
  if (ins.kind === 'EQ' && DB.config.open && ins.circuitAnchor > 0) {
    const ratio = ins.price / ins.circuitAnchor;
    const band = ratio >= 1 + CIRCUIT_LIMIT - 1e-10 ? 1 : ratio <= 1 - CIRCUIT_LIMIT + 1e-10 ? -1 : 0;
    if (band !== 0 && band !== ins.circuitBand && Date.now() >= ins.circuitUntil) {
      ins.circuitUntil = Date.now() + CIRCUIT_DURATION_MS;
      ins.circuitDirection = band > 0 ? 'upper' : 'lower';
      audit('CIRCUIT', ins.sym + ' ' + ins.circuitDirection + ' circuit triggered');
    }
    ins.circuitBand = band;
  }
}

function setPrice(ins, p) {
  ins.price = p;
  checkCircuit(ins);
  if (p > ins.high) ins.high = p;
  if (p < ins.low) ins.low = p;
  if (ins.hi52 != null && p > ins.hi52) ins.hi52 = p;
  if (ins.lo52 != null && p < ins.lo52) ins.lo52 = p;
}

function ncdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

function bsPrice(type, S, K, T, r, v) {
  const sq = v * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + v * v / 2) * T) / sq;
  const d2 = d1 - sq;
  return type === 'CE' ? S * ncdf(d1) - K * Math.exp(-r * T) * ncdf(d2) : K * Math.exp(-r * T) * ncdf(-d2) - S * ncdf(-d1);
}

function computeDerived() {
  INDEX_DEFS.forEach((d) => {
    if (DB.config.liveNseSync && (d.sym === 'NIFTY' || d.sym === 'SENSEX')) return;
    let s = 0;
    d.cons.forEach((c) => { s += BY[c].price / BY[c].base - 1; });
    setPrice(BY[d.sym], r2(d.base * (1 + s / d.cons.length)));
  });
  INSTR.forEach((ins) => {
    if (ins.kind === 'FUT') setPrice(ins, r2(BY[ins.under].price * 1.0006));
    else if (ins.kind === 'CE' || ins.kind === 'PE') setPrice(ins, r05(bsPrice(ins.kind, BY[ins.under].price, ins.strike, OPT_T, RISK_FREE, OPT_VOL)));
  });
}

function lazyHist(ins) {
  const t = Date.now(), step = 60000;
  const ref = ins.prev !== undefined ? ins.prev : ins.open;
  const pts = ins.kind === 'EQ' && !ins.ipo ? [ins.open, ins.high, ins.low, ins.price] : [ref, ins.price];
  return pts.map((p, i) => [t - (pts.length - 1 - i) * step, p]);
}

function pushHist(ins) {
  const a = HISTORY[ins.sym];
  if (!a) return;
  const last = a[a.length - 1];
  if (last && last[1] === ins.price) return;
  a.push([Date.now(), ins.price]);
  if (a.length > HIST_MAX) { const removed = a.length - HIST_MAX; a.splice(0, removed); HISTORY_SEEDS[ins.sym] = Math.max(0, (HISTORY_SEEDS[ins.sym] || 0) - removed); }
}

function buildMarket() {
  INSTR.length = 0;
  Object.keys(BY).forEach((k) => delete BY[k]);
  Object.keys(HISTORY).forEach((k) => delete HISTORY[k]);
  Object.keys(HISTORY_SEEDS).forEach((k) => delete HISTORY_SEEDS[k]);

  STOCK_DATA.forEach((d) => {
    addInstr({
      sym: d.s, name: d.n, mkt: 'IN', sector: d.sec, kind: 'EQ', lot: 1,
      base: d.p, price: d.p, open: d.o || d.p, prev: d.pc || d.p, high: d.h || d.p, low: d.l || d.p,
      hi52: null, lo52: null, vol: 0.002, turnover: d.t || 0, n500: !!d.n5
    });
  });

  INDEX_DEFS.forEach((d) => {
    if (!d.cons.length) d.cons = STOCK_DATA.slice().sort((x, y) => y.t - x.t).slice(0, 10).map((x) => x.s);
    const chg = d.cons.reduce((sum, c) => sum + (BY[c].price / BY[c].prev - 1), 0) / d.cons.length;
    const prev = r2(d.base / (1 + chg));
    addInstr({
      sym: d.sym, name: d.name, mkt: 'IDX', sector: 'Index', kind: 'IDX', lot: 1,
      base: d.base, price: d.base, open: prev, prev: prev, high: d.base, low: d.base,
      hi52: null, lo52: null, vol: 0
    });
  });

  const atm = Math.round(BY.NIFTY.price / 50) * 50;
  const FNO = [
    { sym: 'NIFTY-FUT', name: 'Nifty Futures', kind: 'FUT', under: 'NIFTY', lot: 25 },
    { sym: 'BANKNIFTY-FUT', name: 'Bank Nifty Futures', kind: 'FUT', under: 'BANKNIFTY', lot: 15 },
    { sym: 'NIFTY-' + atm + '-CE', name: 'Nifty ' + atm + ' Call', kind: 'CE', under: 'NIFTY', strike: atm, lot: 25 },
    { sym: 'NIFTY-' + atm + '-PE', name: 'Nifty ' + atm + ' Put', kind: 'PE', under: 'NIFTY', strike: atm, lot: 25 },
    { sym: 'NIFTY-' + (atm + 200) + '-CE', name: 'Nifty ' + (atm + 200) + ' Call', kind: 'CE', under: 'NIFTY', strike: atm + 200, lot: 25 },
    { sym: 'NIFTY-' + (atm - 200) + '-PE', name: 'Nifty ' + (atm - 200) + ' Put', kind: 'PE', under: 'NIFTY', strike: atm - 200, lot: 25 }
  ];
  FNO.forEach((d) => {
    addInstr({
      sym: d.sym, name: d.name, mkt: 'FNO', sector: 'Index F&O', kind: d.kind,
      under: d.under, strike: d.strike, lot: d.lot,
      base: 1, price: 1, open: 1, prev: 1, high: 1, low: 1, hi52: 1, lo52: 1, vol: 0
    });
  });

  computeDerived();

  INSTR.forEach((ins) => {
    if (ins.kind === 'FUT' || ins.kind === 'CE' || ins.kind === 'PE') {
      const u = BY[ins.under];
      const pv = ins.kind === 'FUT' ? r2(u.prev * 1.0006) : r05(bsPrice(ins.kind, u.prev, ins.strike, OPT_T, RISK_FREE, OPT_VOL));
      ins.base = ins.price; ins.open = ins.price; ins.prev = pv; ins.high = ins.price; ins.low = ins.price;
      const opt = ins.kind !== 'FUT';
      ins.hi52 = r2(ins.price * (opt ? 2.5 : 1.2));
      ins.lo52 = r2(ins.price * (opt ? 0.2 : 0.8));
    }
    if (ins.kind !== 'EQ') { HISTORY[ins.sym] = lazyHist(ins); HISTORY_SEEDS[ins.sym] = HISTORY[ins.sym].length; }
  });
  DB.bonds.forEach(addBondInstrument);
}

initializeBonds();
buildMarket();

/* Mock bonds: semiannual coupons, date-based settlement and a simplified discount model. */
function dateInYears(years) {
  const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() + years); return d.toISOString().slice(0, 10);
}
function couponDate(maturity, offset) {
  const [year, month, day] = maturity.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1 - offset * 6, 1));
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last)); return d.toISOString().slice(0, 10);
}
function nextBondCoupon(maturity, after) {
  if (maturity <= after) return null;
  let next = maturity;
  for (let n = 1; n <= 80; n++) { const d = couponDate(maturity, n); if (d <= after) break; next = d; }
  return next;
}
function defaultBonds() {
  const today = istNow().date;
  return [
    ['MOCK-GSEC','Mock Government Security','G-SEC',1000,7,5,6.5],
    ['MOCK-TBILL','Mock Treasury Bill','T-BILL',1000,0,1,6],
    ['MOCK-CORP','Mock Corporate Bond','CORPORATE',1000,8,4,8],
    ['MOCK-SGB','Mock Sovereign Gold Bond','SGB',1000,2.5,8,6.5]
  ].map(([sym,name,type,face,coupon,years,initialYield]) => { const maturity = dateInYears(years); return {sym,name,type,face,coupon,maturity,initialYield,issueRate:6.5,nextCoupon:coupon ? nextBondCoupon(maturity,today) : null,matured:false}; });
}
function initializeBonds() { DB.bonds = defaultBonds(); }
function bondYield(b) { return r2(Math.max(0, b.initialYield + (Number(DB.config.bondRate) - b.issueRate))); }
function bondPrice(b) {
  const today = istNow().date;
  if (b.maturity <= today) return b.face;
  const y = bondYield(b) / 200;
  const years = (Date.parse(b.maturity + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / (365.25 * 86400000);
  let price = b.face / Math.pow(1 + y, 2 * years);
  if (b.coupon) for (let n = 0; n <= 80; n++) {
    const date = couponDate(b.maturity, n); if (date <= today) break;
    const t = (Date.parse(date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / (365.25 * 86400000);
    price += b.face * b.coupon / 200 / Math.pow(1 + y, 2 * t);
  }
  return r2(Math.max(0.05, price));
}
function addBondInstrument(b) {
  const price = bondPrice(b);
  addInstr({sym:b.sym,name:b.name,mkt:'BOND',sector:'Bonds',kind:'BOND',lot:1,base:price,price,open:price,prev:price,high:price,low:price,vol:0});
  HISTORY[b.sym] = [[Date.now(), price]]; HISTORY_SEEDS[b.sym] = 1;
}
function removeBondInstruments() {
  for (let i = INSTR.length - 1; i >= 0; i--) if (INSTR[i].kind === 'BOND') { delete BY[INSTR[i].sym]; delete HISTORY[INSTR[i].sym]; delete HISTORY_SEEDS[INSTR[i].sym]; INSTR.splice(i, 1); }
}
function repriceBonds() { DB.bonds.forEach((b) => { const i = BY[b.sym]; if (i && !b.matured) { setPrice(i, bondPrice(b)); pushHist(i); } }); }
function settleBonds() {
  const today = istNow().date; let changed = false;
  DB.bonds.forEach((b) => {
    if (b.matured) return;
    while (b.nextCoupon && b.nextCoupon <= today && b.nextCoupon <= b.maturity) {
      const date = b.nextCoupon;
      Object.keys(DB.users).forEach((id) => { const u = DB.users[id], pos = u.positions[b.sym + '|CNC'];
        if (!pos || pos.qty <= 0) return;
        const amount = r2(pos.qty * b.face * b.coupon / 200);
        u.cash = r2(u.cash + amount); u.realized = r2(u.realized + amount); u.couponIncome = r2(u.couponIncome + amount);
        u.couponPayments.unshift({sym:b.sym,date,amount,qty:pos.qty}); if (u.couponPayments.length > 100) u.couponPayments.length = 100;
        notify(u, 'Mock bond coupon: ' + b.sym + ' ' + inr(amount) + ' credited.', 'success');
      });
      b.nextCoupon = nextBondCoupon(b.maturity, date); changed = true;
    }
    if (b.maturity <= today) {
      Object.keys(DB.users).forEach((id) => { const u = DB.users[id], key = b.sym + '|CNC', pos = u.positions[key];
        u.orders.forEach((o) => { if (o.sym === b.sym && o.status === 'OPEN') { o.status = 'CANCELLED'; o.reason = 'Bond matured.'; } });
        if (!pos || pos.qty <= 0) return;
        const amount = r2(pos.qty * b.face), pnl = r2((b.face - pos.avg) * pos.qty);
        u.cash = r2(u.cash + amount); u.realized = r2(u.realized + pnl); delete u.positions[key];
        u.trades.unshift({id:'T'+(++DB.tradeSeq),t:Date.now(),sym:b.sym,name:b.name,side:'SELL',product:'CNC',type:'MATURITY',qty:pos.qty,lot:1,price:b.face,value:amount,fees:0,pnl,note:'MATURITY'});
        if (u.trades.length > 500) u.trades.length = 500;
        notify(u, 'Mock bond matured: ' + b.sym + ' ' + inr(amount) + ' principal credited.', 'success');
      });
      b.matured = true; if (BY[b.sym]) setPrice(BY[b.sym], b.face); changed = true;
    }
  });
  if (changed) { BOARD_CACHE = null; saveToDisk(); }
}

function addIpoInstrument(sym, name, issuePrice, listPrice) {
  const ins = {
    sym: sym, name: name, mkt: 'IN', sector: 'IPO', kind: 'EQ', lot: 1,
    base: listPrice, price: listPrice, open: issuePrice,
    high: Math.max(issuePrice, listPrice), low: Math.min(issuePrice, listPrice),
    hi52: Math.max(issuePrice, listPrice), lo52: Math.min(issuePrice, listPrice),
    vol: 0.0035, ipo: true
  };
  addInstr(ins);
  HISTORY[sym] = [[Date.now() - TICK_MS, issuePrice], [Date.now(), listPrice]];
  HISTORY_SEEDS[sym] = HISTORY[sym].length;
  return ins;
}

function removeIpoInstruments() {
  for (let i = INSTR.length - 1; i >= 0; i--) {
    if (INSTR[i].ipo) {
      delete BY[INSTR[i].sym];
      delete HISTORY[INSTR[i].sym];
      INSTR.splice(i, 1);
    }
  }
}

function depthOf(ins) {
  const rnd = mulberry32(hashStr(ins.sym) * 31 + TICKNO);
  const step = Math.max(0.05, r05(ins.price * 0.0002));
  const bids = [], asks = [];
  for (let i = 1; i <= 5; i++) {
    bids.push({ p: r2(Math.max(0.05, ins.price - step * i)), q: Math.floor(50 + rnd() * 950) });
    asks.push({ p: r2(ins.price + step * i), q: Math.floor(50 + rnd() * 950) });
  }
  return { bids: bids, asks: asks };
}

function instrView(ins, withDepth) {
  const ref = ins.prev !== undefined ? ins.prev : ins.open;
  const chg = ins.price - ref;
  const o = {
    sym: ins.sym, name: ins.name, mkt: ins.mkt, sector: ins.sector, kind: ins.kind, lot: ins.lot,
    ltp: ins.price, open: ins.open, prev: ref, high: ins.high, low: ins.low, hi52: ins.hi52, lo52: ins.lo52,
    chg: r2(chg), chgPct: ref ? r2(chg / ref * 100) : 0
  };
  const live = liveMarket.quote(ins.sym);
  o.quoteAsOf = live?.asOf ?? null;
  o.quoteSource = live?.source ?? null;
  o.quoteDelayMinutes = live?.delayMinutes ?? null;
  if (live) {
    if (live.change != null) o.chg = live.change;
    if (live.changePct != null) o.chgPct = r2(live.changePct);
  }
  if (ins.kind === 'EQ' && ins.circuitUntil > Date.now()) {
    o.circuit = { direction: ins.circuitDirection, until: ins.circuitUntil };
  } else o.circuit = null;
  if (ins.strike) o.strike = ins.strike;
  if (ins.under) o.underlying = ins.under;
  if (ins.kind === 'BOND') { const b = DB.bonds.find((x) => x.sym === ins.sym); Object.assign(o, { bondType: b.type, face: b.face, coupon: b.coupon, maturity: b.maturity, yield: bondYield(b), nextCoupon: b.nextCoupon, matured: b.matured }); }
  if (withDepth && ins.kind !== 'IDX') o.depth = depthOf(ins);
  return o;
}

/* ------------------------------ users ------------------------------ */
function normUser(u) {
  u.positions = u.positions || {};
  u.couponIncome = Number(u.couponIncome) || 0;
  u.couponPayments = u.couponPayments || [];
  u.orders = u.orders || [];
  u.trades = u.trades || [];
  u.watchlist = u.watchlist || [];
  u.alerts = u.alerts || [];
  u.notifs = u.notifs || [];
  u.equityHist = u.equityHist || [];
  u.nseq = u.nseq || 0;
  u.noticeRead = u.noticeRead || 0;
  u.noticeMuted = u.noticeMuted === true;
  if (typeof u.cash !== 'number') u.cash = START_CASH;
  if (typeof u.capital !== 'number') u.capital = START_CASH;
  u.ipoBlocked = u.ipoBlocked || 0;
  u.realized = u.realized || 0;
  u.feesPaid = u.feesPaid || 0;
  u.tradeCount = u.tradeCount || 0;
  u.team = u.team || '';
  u.recent = [];
  return u;
}

function makeUser(name, team, pin = pin4()) {
  DB.seq++;
  const id = 'TV-' + String(DB.seq).padStart(4, '0');
  const u = normUser({
    id: id, name: name, team: team || '', pin, createdAt: Date.now(),
    banned: false, disabled: false, lastSeen: 0, lastIp: '',
    watchlist: ['RELIANCE', 'TCS', 'NIFTY-FUT']
  });
  DB.users[id] = u;
  if (DB.modeSnap) DB.modeSnap.eq[id] = START_CASH;
  return u;
}

function notify(u, msg, type) {
  u.nseq++;
  u.notifs.unshift({ id: u.nseq, t: Date.now(), msg: msg, type: type || 'info' });
  if (u.notifs.length > 40) u.notifs.length = 40;
  if (u.email && mailer.configured() && ['alert', 'broadcast'].includes(type)) {
    queueNoticeEmail({ to: u.email, name: u.name, subject: 'TveshDalal notification', text: msg });
  }
}
const noticeEmails = [];
let sendingNotices = false;
function queueNoticeEmail(message) {
  noticeEmails.push(message);
  if (sendingNotices) return;
  sendingNotices = true;
  setImmediate(async () => {
    try {
      while (noticeEmails.length) {
        const batch = noticeEmails.splice(0, 5);
        await Promise.all(batch.map(async (mail) => {
          const result = await mailer.sendMail(mail);
          if (!result.ok) console.error('Notification email delivery failed.');
        }));
      }
    } finally { sendingNotices = false; }
  });
}

function equityOf(u) {
  let e = u.cash + u.ipoBlocked;
  Object.keys(u.positions).forEach((k) => {
    const p = u.positions[k];
    const ins = BY[p.sym];
    if (!p.qty || !ins) return;
    if (p.product === 'CNC') e += p.qty * ins.price * ins.lot;
    else e += p.margin + (ins.price - p.avg) * p.qty * ins.lot;
  });
  return e;
}

function killSessions(uid) {
  Object.keys(SESSIONS).forEach((t) => { if (SESSIONS[t] === uid) delete SESSIONS[t]; });
}

/* ------------------------------ trading engine ------------------------------ */
function charges(ins, product, side, turnover) {
  const brokerage = turnover * BROKERAGE_RATE;
  let stt = 0;
  if (ins.mkt === 'IN') {
    if (product === 'CNC') stt = turnover * 0.001;
    else if (side === 'SELL') stt = turnover * 0.00025;
  } else if (ins.mkt === 'FNO') {
    if (side === 'SELL') stt = ins.kind === 'FUT' ? turnover * 0.0002 : turnover * 0.001;
  } else if (ins.mkt === 'US') {
    stt = turnover * 0.0005;
  }
  const txn = turnover * 0.0000345;
  const gst = (brokerage + txn) * 0.18;
  return r2(brokerage + stt + txn + gst);
}

function fillPrice(ins, side) {
  return r2(Math.max(0.05, ins.price * (1 + (side === 'BUY' ? SLIPPAGE : -SLIPPAGE))));
}

/* Pure simulation on copies; returns {err} or the new state to commit. */
function simulate(u, ins, product, side, qty, price) {
  const key = ins.sym + '|' + product;
  const old = u.positions[key] || { sym: ins.sym, product: product, qty: 0, avg: 0, margin: 0 };
  const pos = { sym: old.sym, product: old.product, qty: old.qty, avg: old.avg, margin: old.margin };
  let cash = u.cash, realized = 0;
  const m = ins.lot;
  const turnover = price * qty * m;
  const fees = charges(ins, product, side, turnover);
  const dir = side === 'BUY' ? 1 : -1;

  if (product === 'CNC') {
    if (side === 'BUY') {
      const cost = turnover + fees;
      if (cash < cost - 1e-9) return { err: 'Insufficient funds. Required ' + inr(cost) + ', available ' + inr(cash) + '.' };
      cash -= cost;
      const tq = pos.qty + qty;
      pos.avg = (pos.avg * pos.qty + price * qty) / tq;
      pos.qty = tq;
    } else {
      if (pos.qty < qty) return { err: 'Insufficient holdings. You hold ' + pos.qty + ' (delivery short-selling is not allowed; use MIS to short).' };
      realized = (price - pos.avg) * qty * m;
      cash += turnover - fees;
      pos.qty -= qty;
      if (pos.qty === 0) pos.avg = 0;
    }
  } else {
    let remaining = qty;
    if (pos.qty !== 0 && Math.sign(pos.qty) !== dir) {
      const closeQ = Math.min(remaining, Math.abs(pos.qty));
      const rel = pos.margin * closeQ / Math.abs(pos.qty);
      const pnl = (price - pos.avg) * closeQ * m * Math.sign(pos.qty);
      realized += pnl;
      cash += rel + pnl;
      pos.margin -= rel;
      pos.qty += dir * closeQ;
      remaining -= closeQ;
      if (pos.qty === 0) { pos.avg = 0; pos.margin = 0; }
    }
    cash -= fees;
    if (remaining > 0) {
      const mg = price * remaining * m / LEVERAGE;
      if (cash < mg - 1e-9) return { err: 'Insufficient margin. Required ' + inr(mg + fees) + ' (2x leverage), available ' + inr(u.cash) + '.' };
      cash -= mg;
      pos.margin += mg;
      const aq = Math.abs(pos.qty);
      pos.avg = aq === 0 ? price : (pos.avg * aq + price * remaining) / (aq + remaining);
      pos.qty += dir * remaining;
    }
  }
  return { key: key, pos: pos, cash: cash, realized: realized, fees: fees, turnover: turnover };
}

function allocationError(u, ins, proposed) {
  if (ins.kind !== 'EQ') return null;
  const team = String(u.team || '').trim().toLowerCase();
  const members = team ? Object.values(DB.users).filter((member) => String(member.team || '').trim().toLowerCase() === team) : [u];
  let equity = 0, before = 0, after = 0;
  for (const member of members) {
    equity += equityOf(member);
    for (const p of Object.values(member.positions)) {
      if (p.sym === ins.sym) before += Math.abs(p.qty) * ins.price * ins.lot;
    }
  }
  after = before - Math.abs((u.positions[proposed.key] || {}).qty || 0) * ins.price * ins.lot +
    Math.abs(proposed.pos.qty) * ins.price * ins.lot;
  // Existing over-limit positions may always be reduced.
  if (after <= before + 1e-7) return null;
  const old = u.positions[proposed.key];
  const contribution = (p) => !p || !p.qty ? 0 : p.product === 'CNC'
    ? p.qty * ins.price * ins.lot
    : p.margin + (ins.price - p.avg) * p.qty * ins.lot;
  const postEquity = equity + proposed.cash - u.cash + contribution(proposed.pos) - contribution(old);
  const limit = DB.config.allocationLimit === 0.3 ? 0.3 : 0.4;
  if (!(postEquity > 0) || after > postEquity * limit + 1e-7) {
    return 'Stock exposure would exceed ' + Math.round(limit * 100) + '% of ' + (team ? 'team' : 'account') + ' net worth.';
  }
  return null;
}

function resetCircuits() {
  for (const ins of INSTR) {
    if (ins.kind !== 'EQ') continue;
    ins.circuitAnchor = ins.price;
    ins.circuitBand = 0;
    ins.circuitUntil = 0;
    ins.circuitDirection = null;
  }
}
function circuitError(ins) {
  if (ins.kind !== 'EQ' || ins.circuitUntil <= Date.now()) return null;
  return (ins.circuitDirection === 'upper' ? 'Upper' : 'Lower') + ' circuit active for ' + ins.sym +
    '. Trading resumes at ' + new Date(ins.circuitUntil).toISOString() + '.';
}

function commitTrade(u, ins, product, side, qty, price, r, orderType, note) {
  u.cash = r.cash;
  if (r.pos.qty === 0) delete u.positions[r.key];
  else u.positions[r.key] = r.pos;
  u.realized += r.realized;
  u.feesPaid += r.fees;
  u.tradeCount++;
  const tr = {
    id: 'T' + (++DB.tradeSeq), t: Date.now(), sym: ins.sym, name: ins.name,
    side: side, product: product, type: orderType, qty: qty, lot: ins.lot,
    price: price, value: r2(r.turnover), fees: r.fees, pnl: r2(r.realized), note: note || ''
  };
  u.trades.unshift(tr);
  if (u.trades.length > 500) u.trades.length = 500;
  return tr;
}

function modeError(ins, product, isExit) {
  if (isExit) return null;
  const c = DB.config;
  if (c.sector && ins.sector !== c.sector) return 'Sector challenge is live: only ' + c.sector + ' instruments can be traded.';
  if (c.round !== 'all' && ins.kind === 'BOND') return 'Bonds can be traded in the open arena only.';
  if (c.round === 'R1') {
    if (ins.mkt === 'FNO') return 'Round 1 is equity delivery only (no F&O).';
    if (product !== 'CNC') return 'Round 1 allows only CNC (delivery) orders.';
  } else if (c.round === 'R2') {
    if (ins.mkt === 'FNO') return 'Round 2 is intraday equity only (no F&O).';
    if (product !== 'MIS') return 'Round 2 allows only MIS (intraday) orders.';
  } else if (c.round === 'R3') {
    if (ins.mkt !== 'FNO') return 'Round 3 is Index F&O only.';
  }
  return null;
}

function closeable(u, ins, product, side) {
  const p = u.positions[ins.sym + '|' + product];
  if (!p || !p.qty) return 0;
  if (product === 'CNC') return side === 'SELL' ? p.qty : 0;
  return (side === 'BUY' ? p.qty < 0 : p.qty > 0) ? Math.abs(p.qty) : 0;
}

function executeOrder(u, o, ins, price, immediate) {
  const halt = circuitError(ins);
  if (halt) return { err: halt };
  let qty = o.qty;
  if (o.reduceOnly) {
    const c = closeable(u, ins, o.product, o.side);
    if (c <= 0) {
      o.status = 'CANCELLED';
      o.reason = 'No open position to exit.';
      return { err: o.reason };
    }
    qty = Math.min(qty, c);
  }
  const r = simulate(u, ins, o.product, o.side, qty, price);
  if (!r.err) r.err = allocationError(u, ins, r);
  if (r.err) {
    if (!immediate) {
      o.status = 'REJECTED';
      o.reason = r.err;
      notify(u, 'Order rejected: ' + o.side + ' ' + o.sym + '. ' + r.err, 'danger');
    }
    return { err: r.err };
  }
  const short = o.side === 'SELL' && o.product !== 'CNC' && (u.positions[r.key]?.qty || 0) <= 0;
  const tr = commitTrade(u, ins, o.product, o.side, qty, price, r, o.type, o.reduceOnly ? 'EXIT' : '');
  if (r.turnover >= 500_000) {
    DB.stageWhales.unshift({ t: tr.t, team: u.team || 'Independent trader', sym: tr.sym,
      side: short ? 'SHORTED' : o.side === 'BUY' ? 'BOUGHT' : 'SOLD', value: tr.value, price: tr.price });
    DB.stageWhales.length = Math.min(DB.stageWhales.length, 12);
  }
  o.status = 'EXECUTED';
  o.fillPrice = price;
  o.filledAt = Date.now();
  o.filledQty = qty;
  o.tradeId = tr.id;
  notify(u, o.type + ' ' + o.side + ' ' + qty + ' ' + o.sym + ' executed @ ' + inr(price) + (tr.pnl ? ' (P&L ' + inr(tr.pnl) + ')' : ''), tr.pnl < 0 ? 'warn' : 'success');
  return { ok: true, trade: tr };
}

function placeOrder(u, b) {
  settleBonds();
  const ins = BY[String(b.sym || '').toUpperCase()];
  if (!ins || ins.kind === 'IDX') return { err: 'Unknown or non-tradable instrument.' };
  const side = String(b.side || '').toUpperCase();
  if (side !== 'BUY' && side !== 'SELL') return { err: 'Side must be BUY or SELL.' };
  const product = String(b.product || 'CNC').toUpperCase();
  if (product !== 'CNC' && product !== 'MIS') return { err: 'Product must be CNC or MIS.' };
  if (ins.kind === 'BOND' && product !== 'CNC') return { err: 'Mock bonds are delivery only.' };
  if (ins.kind === 'BOND' && DB.bonds.find((x) => x.sym === ins.sym).matured) return { err: 'This mock bond has matured.' };
  const type = String(b.type || 'MARKET').toUpperCase();
  if (type !== 'MARKET' && type !== 'LIMIT' && type !== 'SL') return { err: 'Order type must be MARKET, LIMIT or SL.' };
  const qty = Math.floor(Number(b.qty));
  if (!(qty >= 1)) return { err: 'Quantity must be at least 1.' };
  if (qty > (ins.mkt === 'FNO' ? 200 : MAX_QTY)) return { err: 'Quantity exceeds the allowed maximum.' };
  if (u.banned) return { err: 'Your account is suspended from trading. Contact the organisers.' };
  if (!DB.config.open) return { err: 'Market is closed. Orders are accepted only while the market is open.' };
  const halt = circuitError(ins);
  if (halt) return { err: halt };

  const reduceOnly = !!b.reduceOnly;
  const exitQty = closeable(u, ins, product, side);
  const merr = modeError(ins, product, reduceOnly || exitQty >= qty);
  if (merr) return { err: merr };

  let price = null, trigger = null;
  if (type === 'LIMIT') {
    price = r2(Number(b.price));
    if (!(price > 0)) return { err: 'Enter a valid limit price.' };
  }
  if (type === 'SL') {
    trigger = r2(Number(b.trigger));
    if (!(trigger > 0)) return { err: 'Enter a valid trigger price.' };
    if (side === 'SELL' && trigger >= ins.price) return { err: 'Stop-loss SELL trigger must be below the current price (' + inr(ins.price) + ').' };
    if (side === 'BUY' && trigger <= ins.price) return { err: 'Stop-loss BUY trigger must be above the current price (' + inr(ins.price) + ').' };
  }

  const now = Date.now();
  u.recent = (u.recent || []).filter((t) => now - t < 60000);
  u.recent.push(now);
  if (u.recent.length === 26) audit('FLAG', u.id + ' (' + u.name + ') placed 25+ orders in one minute.');
  if (u.orders.filter((o) => o.status === 'OPEN').length >= 40) return { err: 'Too many open orders (max 40). Cancel some first.' };

  const o = {
    id: 'O' + (++DB.orderSeq), t: now, sym: ins.sym, name: ins.name,
    side: side, product: product, type: type, qty: qty, price: price, trigger: trigger,
    reduceOnly: reduceOnly, status: 'OPEN', ltpAtPlace: ins.price
  };

  let fp = null;
  if (type === 'MARKET') fp = fillPrice(ins, side);
  else if (type === 'LIMIT') fp = limitFill(ins, side, price);

  if (fp !== null) {
    const res = executeOrder(u, o, ins, fp, true);
    if (res.err) return { err: res.err };
    u.orders.unshift(o);
    trimOrders(u);
    return { ok: true, order: o, trade: res.trade, executed: true };
  }

  u.orders.unshift(o);
  trimOrders(u);
  notify(u, o.type + ' ' + o.side + ' ' + o.qty + ' ' + o.sym + ' placed (' + (type === 'LIMIT' ? 'limit ' + inr(price) : 'trigger ' + inr(trigger)) + ').', 'info');
  return { ok: true, order: o, executed: false };
}

function limitFill(ins, side, limit) {
  if (side === 'BUY' && ins.price <= limit) return Math.min(limit, fillPrice(ins, 'BUY'));
  if (side === 'SELL' && ins.price >= limit) return Math.max(limit, fillPrice(ins, 'SELL'));
  return null;
}

function trimOrders(u) {
  if (u.orders.length > 200) {
    const open = u.orders.filter((o) => o.status === 'OPEN');
    const rest = u.orders.filter((o) => o.status !== 'OPEN').slice(0, 200 - open.length);
    u.orders = open.concat(rest).sort((a, b) => b.t - a.t);
  }
}

function processOrders() {
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    u.orders.forEach((o) => {
      if (o.status !== 'OPEN') return;
      if (u.banned) { o.status = 'CANCELLED'; o.reason = 'Account suspended.'; return; }
      const ins = BY[o.sym];
      if (!ins) { o.status = 'CANCELLED'; return; }
      if (circuitError(ins)) return;
      let fp = null;
      if (o.type === 'LIMIT') fp = limitFill(ins, o.side, o.price);
      else if (o.type === 'SL') {
        if ((o.side === 'SELL' && ins.price <= o.trigger) || (o.side === 'BUY' && ins.price >= o.trigger)) fp = fillPrice(ins, o.side);
      }
      if (fp !== null) executeOrder(u, o, ins, fp, false);
    });
  });
}

function processAlerts() {
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    if (!u.alerts.length) return;
    u.alerts = u.alerts.filter((a) => {
      const ins = BY[a.sym];
      if (!ins) return false;
      if ((a.dir === 'ABOVE' && ins.price >= a.price) || (a.dir === 'BELOW' && ins.price <= a.price)) {
        notify(u, 'Price alert: ' + a.sym + ' is ' + (a.dir === 'ABOVE' ? 'above ' : 'below ') + inr(a.price) + ' (LTP ' + inr(ins.price) + ').', 'alert');
        return false;
      }
      return true;
    });
  });
}

function closePosition(u, p, note) {
  const ins = BY[p.sym];
  if (!ins || !p.qty) return false;
  const side = p.qty > 0 ? 'SELL' : 'BUY';
  const price = fillPrice(ins, side);
  const r = simulate(u, ins, p.product, side, Math.abs(p.qty), price);
  if (r.err) return false;
  const q = Math.abs(p.qty);
  const tr = commitTrade(u, ins, p.product, side, q, price, r, 'MARKET', note);
  notify(u, note + ': ' + side + ' ' + q + ' ' + ins.sym + ' @ ' + inr(price) + ' (P&L ' + inr(tr.pnl) + ')', 'warn');
  return true;
}

function squareOffAll(note) {
  let n = 0;
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    Object.keys(u.positions).forEach((k) => {
      const p = u.positions[k];
      if (p && p.product === 'MIS' && p.qty) {
        if (closePosition(u, p, note)) n++;
      }
    });
    u.orders.forEach((o) => {
      if (o.status === 'OPEN' && o.product === 'MIS') { o.status = 'CANCELLED'; o.reason = note; }
    });
  });
  return n;
}

function marginCalls() {
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    Object.keys(u.positions).forEach((k) => {
      const p = u.positions[k];
      const ins = p && BY[p.sym];
      if (!p || p.product !== 'MIS' || !p.qty || !ins) return;
      const pnl = (ins.price - p.avg) * p.qty * ins.lot;
      if (pnl <= -0.9 * p.margin) closePosition(u, p, 'MARGIN CALL');
    });
  });
}

/* ------------------------------ market tick ------------------------------ */
function stepPrices() {
  if (DB.config.liveNseSync) return;
  if ((DB.config.priceMode || 'frozen') !== 'sim') { computeDerived(); return; }
  const vm = DB.config.volMult || 1;
  const cIN = (Math.random() - 0.5) * 0.0012, cUS = (Math.random() - 0.5) * 0.0016;
  INSTR.forEach((ins) => {
    if (ins.kind !== 'EQ') return;
    const common = ins.mkt === 'US' ? cUS : cIN;
    const idio = (Math.random() + Math.random() - 1) * ins.vol;
    const rev = (ins.base - ins.price) / ins.base * 0.002;
    setPrice(ins, Math.max(0.05, r2(ins.price * (1 + (common * 0.7 + idio) * vm + rev))));
  });
  computeDerived();
}

function sampleEquity() {
  const t = Date.now();
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    u.equityHist.push([t, r2(equityOf(u))]);
    if (u.equityHist.length > EQ_HIST_MAX) u.equityHist.splice(0, u.equityHist.length - EQ_HIST_MAX);
  });
}

function checkTimers() {
  const c = DB.config;
  const now = Date.now();
  if (c.roundEndsAt && now >= c.roundEndsAt) {
    c.roundEndsAt = null;
    c.roundEnded = true;
    c.open = false;
    const n = squareOffAll('ROUND END SQUARE-OFF');
    DB.news.unshift({ id: ++DB.newsSeq, t: now, headline: 'Round ended. Market closed. ' + n + ' intraday position(s) squared off.', target: 'ALL', pct: 0, system: true });
    audit('ROUND', 'Round timer expired. Market closed, ' + n + ' MIS positions squared off.');
  }
  if (c.autoSquareOff && c.open) {
    const ist = istNow();
    if (ist.hm === c.squareOffTime && c.lastSquareOffDate !== ist.date) {
      c.lastSquareOffDate = ist.date;
      const n = squareOffAll('AUTO SQUARE-OFF ' + c.squareOffTime);
      DB.news.unshift({ id: ++DB.newsSeq, t: now, headline: 'Auto square-off at ' + c.squareOffTime + ' IST: ' + n + ' intraday position(s) closed.', target: 'ALL', pct: 0, system: true });
      audit('SQUAREOFF', 'Auto square-off executed (' + n + ' positions).');
    }
  }
}

function tick() {
  TICKNO++;
  settleBonds();
  if (DB.config.open) {
    stepPrices();
    INSTR.forEach(pushHist);
    processAlerts();
    processOrders();
    marginCalls();
  }
  if (TICKNO % 5 === 0) sampleEquity();
  checkTimers();
}

/* ------------------------------ leaderboard / views ------------------------------ */
function computeBoard() {
  const t = Date.now();
  if (BOARD_CACHE && t - BOARD_CACHE.t < 1500) return BOARD_CACHE.v;

  const rows = Object.keys(DB.users).map((k) => DB.users[k]).filter((u) => !u.banned && !u.disabled).map((u) => {
    const eq = equityOf(u);
    const pnl = eq - u.capital;
    const snap = DB.modeSnap ? DB.modeSnap.eq[u.id] : undefined;
    const base = snap === undefined ? u.capital : snap;
    return {
      id: u.id, name: u.name, team: u.team, equity: r2(eq), pnl: r2(pnl),
      pct: r2(pnl / u.capital * 100), modePnl: DB.modeSnap ? r2(eq - base) : null, trades: u.tradeCount
    };
  });
  rows.sort((a, b) => b.pnl - a.pnl);
  rows.forEach((r, i) => { r.rank = i + 1; });

  const teamMap = Object.create(null);
  rows.forEach((r) => {
    if (!r.team) return;
    const tm = teamMap[r.team] || (teamMap[r.team] = { team: r.team, members: 0, pnl: 0, equity: 0 });
    tm.members++;
    tm.pnl += r.pnl;
    tm.equity += r.equity;
  });
  const teams = Object.keys(teamMap).map((k) => {
    const x = teamMap[k];
    return { team: x.team, members: x.members, pnl: r2(x.pnl), equity: r2(x.equity), pct: r2(x.pnl / (x.members * START_CASH) * 100) };
  }).sort((a, b) => b.pnl - a.pnl);
  teams.forEach((x, i) => { x.rank = i + 1; });

  let modeRows = [];
  if (DB.modeSnap) {
    modeRows = rows.map((r) => ({ id: r.id, name: r.name, team: r.team, modePnl: r.modePnl })).sort((a, b) => b.modePnl - a.modePnl);
    modeRows.forEach((r, i) => { r.rank = i + 1; });
  }

  const v = { ts: t, open: DB.config.open, mode: modeInfo(), rows: rows.slice(0, 300), teams: teams, modeRows: modeRows.slice(0, 100), total: rows.length };
  BOARD_CACHE = { t: t, v: v };
  return v;
}

function publicBoard() {
  const frozen = DB.stageFreeze;
  return frozen ? { ...frozen.board, open: DB.config.open, mode: modeInfo(), frozenAt: frozen.at } : computeBoard();
}

function stageTeams(board = computeBoard()) {
  const capitals = new Map();
  for (const u of Object.values(DB.users)) {
    if (!u.team || u.banned || u.disabled) continue;
    capitals.set(u.team, (capitals.get(u.team) || 0) + u.capital);
  }
  return board.teams.map(({ team, rank, equity, pnl, members }) => {
    const label = /^(.*?)\s+\(([^()]+)\)$/.exec(team);
    const capital = capitals.get(team);
    return { key: team, name: label?.[1] || team, college: label?.[2] || '', members, rank, equity,
      pct: capital > 0 ? r2(pnl / capital * 100) : null };
  });
}

function modeInfo() {
  const c = DB.config;
  return { round: c.round, sector: c.sector, roundEndsAt: c.roundEndsAt, roundEnded: c.roundEnded };
}

function meView(u) {
  const eq = equityOf(u);
  const positions = [];
  let marginUsed = 0, invested = 0, unrealized = 0;

  Object.keys(u.positions).forEach((k) => {
    const p = u.positions[k];
    const ins = BY[p.sym];
    if (!p.qty || !ins) return;
    const pnl = (ins.price - p.avg) * p.qty * ins.lot;
    const basis = Math.abs(p.avg * p.qty * ins.lot);
    unrealized += pnl;
    if (p.product === 'MIS') marginUsed += p.margin;
    else invested += p.avg * p.qty * ins.lot;
    positions.push({
      key: k, sym: p.sym, name: ins.name, mkt: ins.mkt, product: p.product,
      qty: p.qty, avg: r2(p.avg), ltp: ins.price, lot: ins.lot,
      pnl: r2(pnl), pnlPct: basis ? r2(pnl / basis * 100) : 0,
      value: r2(ins.price * Math.abs(p.qty) * ins.lot), margin: r2(p.margin || 0)
    });
  });

  const board = publicBoard();
  const me = board.rows.find((r) => r.id === u.id);
  const ipo = DB.ipo ? ipoView(u) : null;
  const pr = DB.prediction ? predView(u) : null;

  return {
    user: { id: u.id, name: u.name, team: u.team, banned: u.banned },
    cash: r2(u.cash), equity: r2(eq), capital: r2(u.capital),
    pnl: r2(eq - u.capital), pct: r2((eq - u.capital) / u.capital * 100),
    marginUsed: r2(marginUsed), invested: r2(invested), unrealized: r2(unrealized),
    realized: r2(u.realized), couponIncome: r2(u.couponIncome), couponPayments: u.couponPayments.slice(0, 50), feesPaid: r2(u.feesPaid), ipoBlocked: r2(u.ipoBlocked),
    rank: me ? me.rank : null, totalPlayers: board.total, modePnl: me ? me.modePnl : null, frozenAt: board.frozenAt ?? null,
    positions: positions, orders: u.orders.slice(0, 100), trades: u.trades.slice(0, 200),
    allocationLimit: DB.config.allocationLimit, brokerageRate: BROKERAGE_RATE,
    watchlist: u.watchlist, alerts: u.alerts, notifs: u.notifs.slice(0, 25), noticeRead: u.noticeRead, noticeMuted: u.noticeMuted,
    unreadNotices: u.notifs.filter((n) => n.id > u.noticeRead).length,
    equityHist: u.equityHist, ipo: ipo, prediction: pr, mode: modeInfo(), open: DB.config.open, leverage: LEVERAGE
  };
}

function ipoView(u) {
  const i = DB.ipo;
  return { name: i.name, sym: i.sym, price: i.price, lotSize: i.lotSize, maxLots: i.maxLots, status: i.status, myLots: i.bids[u.id] || 0, listPrice: i.listPrice || null };
}

function predView(u) {
  const p = DB.prediction;
  const out = { id: p.id, question: p.question, options: p.options, bonus: p.bonus, status: p.status, myVote: p.votes[u.id] || null, answer: p.answer || null };
  if (p.status !== 'OPEN') {
    out.counts = {};
    p.options.forEach((o) => { out.counts[o] = 0; });
    Object.keys(p.votes).forEach((k) => { out.counts[p.votes[k]]++; });
  }
  return out;
}

/* ------------------------------ auth ------------------------------ */
function auth(req, res, next) {
  const tk = req.headers['x-token'] || req.query.token;
  const uid = tk && SESSIONS[tk];
  const u = uid && DB.users[uid];
  if (!u || u.disabled) return res.status(401).json({ error: 'Session expired. Please log in again.' });
  u.lastSeen = Date.now();
  u.lastIp = clientIp(req);
  req.u = u;
  req.token = tk;
  next();
}

function adminAuth(req, res, next) {
  const k = req.headers['x-admin-key'] || req.query.key;
  if (!k || k !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Invalid admin password.' });
  next();
}

function issueToken(u) {
  if (DB.config.singleDevice) killSessions(u.id);
  const tk = rid(24);
  SESSIONS[tk] = u.id;
  return tk;
}

function lockCheck(key) {
  const L = LOCKS[key];
  if (L && L.until && L.until > Date.now()) return Math.ceil((L.until - Date.now()) / 1000);
  return 0;
}

function lockFail(key) {
  const L = LOCKS[key] || (LOCKS[key] = { n: 0, until: 0 });
  L.n++;
  if (L.n >= 5) { L.n = 0; L.until = Date.now() + 60000; }
}

// Persist successful mutations before reporting success to the client.
app.use('/api', (req, res, next) => {
  if (req.method !== 'POST') return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 || body?.ok === false) return json(body);
    void persistState().then(() => json(body), () => {
      res.status(503);
      json({ error: 'Could not save changes. Check current state before retrying.' });
    });
    return res;
  };
  next();
});
const roster = require('./roster').install(app, {
  DB, clientIp, cleanName, cleanText, makeUser, audit, killSessions, notify, adminAuth, persistState
});

app.post('/api/notifications', auth, (req, res) => {
  const { muted, readThrough } = req.body || {};
  if (typeof muted === 'boolean') req.u.noticeMuted = muted;
  if (Number.isSafeInteger(readThrough) && readThrough >= 0) {
    req.u.noticeRead = Math.max(req.u.noticeRead, Math.min(readThrough, req.u.nseq));
  }
  res.json({ ok: true, noticeMuted: req.u.noticeMuted, noticeRead: req.u.noticeRead });
});

/* ------------------------------ public routes ------------------------------ */
app.get('/healthz', (req, res) => res.json({ ok: true, t: Date.now() }));

app.get('/api/config', (req, res) => {
  res.json({
    event: 'Tvesh \u00B7 Udyamita',
    accessMode: DB.config.accessMode,
    signupOpen: DB.config.signupOpen,
    open: DB.config.open,
    startCash: START_CASH,
    leverage: LEVERAGE,
    mode: modeInfo()
  });
});

app.post('/api/login', (req, res) => {
  const b = req.body || {};
  const ip = clientIp(req);
  let u;

  if (DB.config.accessMode === 'invite' && b.userId === undefined) {
    const name = cleanName(b.name);
    const code = String(b.code || '').trim().toUpperCase();
    const lk = 'ip:' + ip;
    const wait = lockCheck(lk);
    if (wait) return res.status(429).json({ error: 'Too many failed attempts. Try again in ' + wait + ' seconds.' });
    if (!name || DB.invites.indexOf(code) < 0) {
      lockFail(lk);
      audit('LOGIN_FAIL', 'Invite login failed from ' + ip);
      return res.status(400).json({ error: 'Invalid name or invite code.' });
    }
    u = Object.keys(DB.users).map((k) => DB.users[k]).find((x) => !x.email && !x.collegeId && x.name.toLowerCase() === name.toLowerCase());
    if (!u) u = makeUser(name, '');
  } else {
    const id = roster.resolve(b.userId);
    const pin = String(b.pin || '').trim();
    const lk = id || ('ip:' + ip);
    const wait = lockCheck(lk);
    if (wait) return res.status(429).json({ error: 'Too many failed attempts. Try again in ' + wait + ' seconds.' });
    u = DB.users[id];
    if (!u || u.pin !== pin) {
      lockFail(lk);
      audit('LOGIN_FAIL', 'Failed participant login from ' + ip);
      return res.status(400).json({ error: 'Invalid login ID or code.' });
    }
    delete LOCKS[lk];
  }

  if (u.disabled) return res.status(403).json({ error: 'This account has been disabled. Please contact the organisers.' });
  u.lastIp = ip;
  u.lastSeen = Date.now();
  const token = issueToken(u);
  audit('LOGIN', u.id + ' (' + u.name + ') logged in from ' + ip);
  res.json({ token: token, user: { id: u.id, name: u.name, team: u.team } });
});

app.post('/api/logout', auth, (req, res) => {
  delete SESSIONS[req.token];
  res.json({ ok: true });
});

let MOV = { t: 0, v: null };
const liveInterest = new Map();
const liveClients = new Set();
const liveHistory = new Map();
const YahooFinance = require('yahoo-finance2').default;
const liveYahoo = new YahooFinance({ suppressNotices: ['yahooSurvey'], versionCheck: false, validation: { logErrors: false } });

function liveUser(token) {
  const user = DB.users[SESSIONS[token]];
  return user && !user.disabled ? user : null;
}

function activeLiveSymbols() {
  const viewed = [], tracked = [];
  const now = Date.now();
  for (const [token, interest] of liveInterest) {
    const user = liveUser(token);
    if (!user || now - interest.at > 45_000) { liveInterest.delete(token); continue; }
    if (interest.viewed) viewed.push(interest.viewed);
    tracked.push(...user.watchlist, ...Object.values(user.positions).map((position) => position.sym),
      ...user.orders.filter((order) => order.status === 'OPEN').map((order) => order.sym));
  }
  const stage = stageStream.watching() ? INSTR.filter((ins) => ins.kind === 'EQ' && !ins.ipo && HAVE.has(ins.sym)).map((ins) => ins.sym) : [];
  if (stage.length) tracked.push(...stageStockSymbols());
  return { viewed, tracked, stage };
}

function applyLiveQuote(symbol, quote) {
  const ins = BY[symbol];
  if (!ins || ins.ipo) return false;
  if (quote.prev !== null) ins.prev = quote.prev;
  if (quote.open !== null) ins.open = quote.open;
  if (quote.high !== null) ins.high = quote.high;
  if (quote.low !== null) ins.low = quote.low;
  setPrice(ins, quote.price);
  const points = liveHistory.get(symbol) || [];
  if (points.at(-1)?.[0] === quote.asOf) points[points.length - 1] = [quote.asOf, quote.price];
  else points.push([quote.asOf, quote.price]);
  if (points.length > HIST_MAX) points.shift();
  liveHistory.set(symbol, points);
  pushHist(ins);
  return true;
}

function streamWrite(client, message) {
  if (!liveUser(client.token) || client.res.writableEnded || !client.res.write(message)) {
    liveClients.delete(client);
    client.res.end();
  }
}

const liveMarket = createLiveMarket({
  catalog: HAVE,
  providers: [
    createNseProvider(),
    { source: 'yahoo', fetchQuotes: (symbols) => liveYahoo.quote(symbols, { return: 'array' }, {
      fetchOptions: { signal: AbortSignal.timeout(5500) }
    }) },
    createGoogleProvider()
  ],
  getInterest: activeLiveSymbols,
  apply: applyLiveQuote,
  emit: (status, changed) => {
    let symbols = changed;
    if (changed.length) {
      computeDerived();
      BOARD_CACHE = null;
      MOV.t = 0;
      const modeled = INSTR.filter((ins) => (ins.kind === 'IDX' && !marketSymbol(ins.sym, HAVE)) || ins.mkt === 'FNO');
      modeled.forEach(pushHist);
      symbols = changed.concat(modeled.map((ins) => ins.sym));
    }
    if (changed.length) stageStream.publish();
    if (!liveClients.size) return;
    const payload = JSON.stringify({ liveSync: status, instruments: symbols.map((sym) => instrView(BY[sym], false)) });
    for (const client of liveClients) streamWrite(client, 'data: ' + payload + '\n\n');
  }
});

function setLiveSync(on, reset = false) {
  DB.config.liveNseSync = on;
  if (!on || reset) liveHistory.clear();
  liveMarket.setEnabled(on, reset);
  if (on) void liveMarket.poll();
}

app.get('/api/live/stream', auth, (req, res) => {
  if (liveClients.size >= 300) return res.status(503).json({ error: 'Market stream is busy.' });
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const client = { token: req.token, res };
  liveClients.add(client);
  res.on('close', () => liveClients.delete(client));
  streamWrite(client, 'data: ' + JSON.stringify({ liveSync: liveMarket.snapshot(), instruments: [] }) + '\n\n');
});
setInterval(() => {
  for (const client of liveClients) streamWrite(client, ': heartbeat\n\n');
  if (!liveMarket.snapshot().enabled || liveMarket.snapshot().status === 'closed') activeLiveSymbols();
  void liveMarket.poll();
}, LIVE_INTERVAL);


function movers() {
  const t = Date.now();
  if (MOV.v && t - MOV.t < 3000) return MOV.v;
  const a = INSTR.filter((i) => i.kind === 'EQ' && i.n500).map((i) => instrView(i, false)).sort((x, y) => y.chgPct - x.chgPct);
  MOV = { t: t, v: { up: a.slice(0, 8), down: a.slice(-8).reverse() } };
  return MOV.v;
}

app.get('/api/prices', (req, res) => {
  res.json({
    ts: Date.now(), tick: TICKNO, open: DB.config.open, mode: modeInfo(), priceMode: DB.config.priceMode || 'frozen',
    liveSync: liveMarket.snapshot(),
    announcement: DB.config.announcement,
    squareOffTime: DB.config.autoSquareOff ? DB.config.squareOffTime : null,
    instruments: INSTR.filter((i) => i.kind !== 'EQ' || i.ipo).map((i) => instrView(i, false)),
    movers: movers(),
    news: DB.news.slice(0, 15)
  });
});

app.get('/api/sectors', (req, res) => {
  const m = {};
  INSTR.forEach((i) => { if (i.kind === 'EQ' && !i.ipo) m[i.sector] = (m[i.sector] || 0) + 1; });
  res.json({ sectors: Object.keys(m).sort().map((k) => ({ name: k, count: m[k] })) });
});

app.get('/api/market', (req, res) => {
  const q = String(req.query.q || '').trim().toUpperCase().slice(0, 30);
  const sec = String(req.query.sector || '');
  const sort = String(req.query.sort || 'pop');
  const limit = Math.max(1, Math.min(300, parseInt(req.query.limit, 10) || 50));
  let a = INSTR.filter((i) => i.kind === 'EQ' && !i.ipo && (!sec || i.sector === sec) && (req.query.n500 !== '1' || i.n500));
  if (q) {
    a = a.map((i) => {
      const s = i.sym.toUpperCase(), n = i.name.toUpperCase();
      const sc = s === q ? 4 : s.indexOf(q) === 0 ? 3 : n.indexOf(q) === 0 ? 2 : (s.indexOf(q) >= 0 || n.indexOf(q) >= 0) ? 1 : 0;
      return { i: i, sc: sc };
    }).filter((x) => x.sc).sort((x, y) => y.sc - x.sc || (y.i.turnover || 0) - (x.i.turnover || 0)).map((x) => x.i);
  } else if (sort === 'az') a.sort((x, y) => (x.sym < y.sym ? -1 : 1));
  else if (sort === 'gain' || sort === 'loss') {
    const c = (i) => (i.prev ? (i.price - i.prev) / i.prev : 0);
    a.sort((x, y) => (sort === 'gain' ? c(y) - c(x) : c(x) - c(y)));
  } else if (sort === 'price') a.sort((x, y) => y.price - x.price);
  else a.sort((x, y) => (y.n500 ? 1 : 0) - (x.n500 ? 1 : 0) || (y.turnover || 0) - (x.turnover || 0));
  res.json({ total: a.length, items: a.slice(0, limit).map((i) => instrView(i, false)) });
});

app.get('/api/quotes', (req, res) => {
  const syms = String(req.query.syms || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean).slice(0, 60);
  const dep = req.query.depth === '1' && syms.length === 1;
  res.json({ items: syms.map((x) => BY[x]).filter(Boolean).map((i) => instrView(i, dep)) });
});

const stockDetails = createStockDetails(yahooProvider());
app.get('/api/stock/:symbol/details', async (req, res, next) => {
  const base = req.params.symbol.trim().toUpperCase().replace(/\.NS$/, '');
  if (!/^[A-Z0-9&-]{1,32}$/.test(base) || !HAVE.has(base)) {
    return res.json({ status: 'unsupported' });
  }
  try { res.json(await stockDetails(base + '.NS')); }
  catch (error) { next(error); }
});

app.get('/api/history/:sym', (req, res) => {
  const sym = String(req.params.sym || '').toUpperCase();
  const ins = BY[sym];
  if (!ins) return res.status(404).json({ error: 'Unknown instrument.' });
  if (!HISTORY[sym]) { HISTORY[sym] = lazyHist(ins); HISTORY_SEEDS[sym] = HISTORY[sym].length; }
  res.json({ sym: sym, points: HISTORY[sym], seedCount: HISTORY_SEEDS[sym] || 0, livePoints: liveHistory.get(sym) || [] });
});

app.get('/api/leaderboard', (req, res) => res.json(publicBoard()));

const trackStageRanks = createRankTracker();
const hasCollegeLogo = fs.existsSync(path.join(__dirname, 'public', 'college-logo.png'));
const stageFeed = createHeadlineFeed({ enabled: process.env.STAGE_RSS_DISABLED !== '1' });
function stageStockSymbols() { return DB.config.stageSymbols || pick(N50).slice(0, 50); }
function stageSnapshot() {
  const now = Date.now();
  const quote = (ins) => {
    const { sym, ltp, chg, chgPct, quoteDelayMinutes, quoteAsOf, quoteSource } = instrView(ins, false);
    return { sym, ltp, chg, chgPct, quoteDelayMinutes, quoteAsOf, quoteSource };
  };
  const equities = stageStockSymbols().map((sym) => BY[sym]).filter((ins) => ins?.kind === 'EQ' && !ins.ipo);
  const stocks = equities.map(quote);
  const allStocks = INSTR.filter((ins) => ins.kind === 'EQ').map(quote);
  const ordered = [...allStocks].sort((a, b) => b.chgPct - a.chgPct || a.sym.localeCompare(b.sym));
  const schedule = stageSchedule(now, DB.config.autoSquareOff ? DB.config.squareOffTime : null);
  const quoteFresh = (q) => q.quoteSource && schedule.weekday && now >= schedule.openAt && now < schedule.closeAt &&
    q.quoteAsOf >= schedule.openAt && q.quoteAsOf <= now + 5000 && now - q.quoteAsOf <= ((q.quoteDelayMinutes || 0) + 5) * 60_000;
  const freshCount = allStocks.filter(quoteFresh).length;
  const instruments = [...equities, BY.NIFTY, BY.BANKNIFTY, BY.SENSEX];
  const known = new Set(instruments.map((ins) => ins.sym));
  const eventNews = DB.news.slice(0, 12).map(({ headline, t, target }) =>
    ({ headline, t, tag: known.has(target?.toUpperCase()) ? target.toUpperCase() : tagHeadline(headline, instruments), source: 'Event desk' }));
  const rss = stageFeed.headlines().map(({ headline, t }) =>
    ({ headline, t, tag: tagHeadline(headline, instruments), source: 'Economic Times' }));
  const frozen = DB.stageFreeze;
  const teams = frozen?.teams || stageTeams();
  const breaking = DB.news.find((n) => n.stageBreaking);
  return {
    now, schedule,
    open: DB.config.open, priceMode: DB.config.priceMode, announcement: DB.config.announcement,
    indices: [BY.NIFTY, BY.SENSEX].map(quote), stocks,
    gainers: ordered.filter((p) => p.chgPct > 0).slice(0, 3),
    losers: ordered.filter((p) => p.chgPct < 0).reverse().slice(0, 3),
    moverCount: allStocks.length, moverFreshCount: freshCount, moverLiveSync: liveMarket.snapshot().enabled,
    collegeLogo: hasCollegeLogo, teams: trackStageRanks(teams), teamCount: teams.length, frozenAt: frozen?.at ?? null,
    whales: DB.stageWhales,
    news: eventNews.concat(rss).sort((a, b) => b.t - a.t).slice(0, 24),
    rssAvailable: rss.length > 0,
    breaking: breaking && now - breaking.t < 5000 ? { id: breaking.stageBreaking, t: breaking.t, headline: breaking.headline } : null
  };
}
const stageStream = createStageStream(stageSnapshot);
app.get('/api/stage/stream', (req, res) => {
  void stageFeed.refresh();
  stageStream.connect(req, res);
});
setInterval(() => {
  if (!stageStream.watching()) return;
  void stageFeed.refresh();
  stageStream.publish();
}, 1500);

/* ------------------------------ participant routes ------------------------------ */
app.get('/api/me', auth, (req, res) => {
  const viewed = typeof req.query.viewed === 'string' ? req.query.viewed : '';
  liveInterest.set(req.token, { at: Date.now(), viewed: HAVE.has(viewed) ? viewed : null });
  res.json(meView(req.u));
});

app.post('/api/trade', auth, (req, res) => {
  const r = placeOrder(req.u, req.body || {});
  if (r.err) return res.status(400).json({ error: r.err });
  res.json(r);
});

app.post('/api/order/cancel', auth, (req, res) => {
  const o = req.u.orders.find((x) => x.id === String((req.body || {}).id));
  if (!o) return res.status(404).json({ error: 'Order not found.' });
  if (o.status !== 'OPEN') return res.status(400).json({ error: 'Only open orders can be cancelled.' });
  o.status = 'CANCELLED';
  o.reason = 'Cancelled by you.';
  res.json({ ok: true });
});

app.post('/api/watchlist', auth, (req, res) => {
  const b = req.body || {};
  const sym = String(b.sym || '').toUpperCase();
  if (!BY[sym]) return res.status(400).json({ error: 'Unknown instrument.' });
  const u = req.u;
  const i = u.watchlist.indexOf(sym);
  if (b.on && i < 0) {
    if (u.watchlist.length >= 40) return res.status(400).json({ error: 'Watchlist is full (max 40).' });
    u.watchlist.push(sym);
  }
  if (!b.on && i >= 0) u.watchlist.splice(i, 1);
  res.json({ ok: true, watchlist: u.watchlist });
});

app.post('/api/alert', auth, (req, res) => {
  const b = req.body || {};
  const sym = String(b.sym || '').toUpperCase();
  const price = r2(Number(b.price));
  const dir = String(b.dir || '').toUpperCase();
  if (!BY[sym]) return res.status(400).json({ error: 'Unknown instrument.' });
  if (!(price > 0) || (dir !== 'ABOVE' && dir !== 'BELOW')) return res.status(400).json({ error: 'Enter a valid alert price and direction.' });
  if (req.u.alerts.length >= 20) return res.status(400).json({ error: 'Maximum 20 alerts.' });
  req.u.alerts.push({ id: 'A' + rid(3), sym: sym, price: price, dir: dir, t: Date.now() });
  res.json({ ok: true, alerts: req.u.alerts });
});

app.post('/api/alert/remove', auth, (req, res) => {
  const id = String((req.body || {}).id);
  req.u.alerts = req.u.alerts.filter((a) => a.id !== id);
  res.json({ ok: true, alerts: req.u.alerts });
});

app.post('/api/bonus', auth, (req, res) => {
  const code = String((req.body || {}).code || '').trim().toUpperCase();
  const bc = DB.bonusCodes[code];
  const u = req.u;
  if (!code || !bc) return res.status(400).json({ error: 'Invalid bonus code.' });
  if (bc.used.indexOf(u.id) >= 0) return res.status(400).json({ error: 'You have already redeemed this code.' });
  if (bc.maxUses > 0 && bc.used.length >= bc.maxUses) return res.status(400).json({ error: 'This code has reached its redemption limit.' });
  bc.used.push(u.id);
  u.cash += bc.amount;
  notify(u, 'Bonus code redeemed: +' + inr(bc.amount), 'success');
  audit('BONUS', u.id + ' redeemed ' + code + ' (+' + inr(bc.amount) + ')');
  res.json({ ok: true, amount: bc.amount });
});

app.post('/api/predict', auth, (req, res) => {
  const p = DB.prediction;
  const opt = String((req.body || {}).option || '');
  if (!p || p.status !== 'OPEN') return res.status(400).json({ error: 'No prediction poll is open right now.' });
  if (p.options.indexOf(opt) < 0) return res.status(400).json({ error: 'Invalid option.' });
  if (p.votes[req.u.id]) return res.status(400).json({ error: 'You have already voted in this poll.' });
  p.votes[req.u.id] = opt;
  res.json({ ok: true, prediction: predView(req.u) });
});

app.post('/api/ipo/bid', auth, (req, res) => {
  const i = DB.ipo;
  const u = req.u;
  if (!i || i.status !== 'OPEN') return res.status(400).json({ error: 'IPO bidding is not open.' });
  if (u.banned) return res.status(400).json({ error: 'Your account is suspended from trading.' });
  const lots = Math.floor(Number((req.body || {}).lots));
  if (!(lots >= 0) || lots > i.maxLots) return res.status(400).json({ error: 'Lots must be between 0 and ' + i.maxLots + '.' });
  const prev = i.bids[u.id] || 0;
  const prevAmt = prev * i.lotSize * i.price, newAmt = lots * i.lotSize * i.price;
  if (u.cash + prevAmt < newAmt - 1e-9) return res.status(400).json({ error: 'Insufficient funds. Required ' + inr(newAmt) + '.' });
  u.cash += prevAmt - newAmt;
  u.ipoBlocked += newAmt - prevAmt;
  if (lots === 0) delete i.bids[u.id];
  else i.bids[u.id] = lots;
  res.json({ ok: true, ipo: ipoView(u) });
});

/* ------------------------------ admin routes ------------------------------ */
app.post('/api/admin/login', (req, res) => {
  const ip = clientIp(req);
  const lk = 'admin:' + ip;
  const wait = lockCheck(lk);
  if (wait) return res.status(429).json({ error: 'Too many attempts. Try again in ' + wait + ' seconds.' });
  if (!ADMIN_PASSWORD || String((req.body || {}).password || '') !== ADMIN_PASSWORD) {
    lockFail(lk);
    return res.status(401).json({ error: 'Invalid admin password.' });
  }
  delete LOCKS[lk];
  res.json({ ok: true });
});

app.get('/api/admin/live-quotes', adminAuth, (req, res) => {
  const sync = liveMarket.snapshot();
  res.json({ enabled: sync.enabled, status: sync.status, generation: liveMarket.generation(), symbols: sync.enabled && sync.status !== 'closed' ? liveMarket.relayBatch() : [] });
});

app.post('/api/admin/live-quotes', adminAuth, (req, res) => {
  const rows = req.body?.quotes;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > HAVE.size + 2) {
    return res.status(400).json({ error: 'Provide a bounded list of quotes.' });
  }
  if (req.body.generation !== undefined && req.body.generation !== liveMarket.generation()) {
    return res.status(409).json({ error: 'Live market sync changed while quotes were loading.' });
  }
  const result = liveMarket.acceptRelay(rows, req.body.requestedSymbols);
  if (result.error) return res.status(409).json(result);
  res.json(result);
});

app.get('/api/admin/state', adminAuth, (req, res) => {
  const now = Date.now();
  const online = {};
  Object.keys(SESSIONS).forEach((t) => { online[SESSIONS[t]] = true; });
  const ipMap = {};
  const users = Object.keys(DB.users).sort().map((k) => {
    const u = DB.users[k];
    const eq = equityOf(u);
    if (u.lastIp) (ipMap[u.lastIp] = ipMap[u.lastIp] || []).push(u.id);
    return {
      id: u.id, name: u.name, team: u.team, pin: u.pin, rosterAccount: !!(u.email || u.collegeId),
      cash: r2(u.cash), equity: r2(eq), pnl: r2(eq - u.capital),
      banned: u.banned, disabled: u.disabled, online: !!online[u.id],
      lastSeen: u.lastSeen, lastIp: u.lastIp, trades: u.tradeCount,
      openOrders: u.orders.filter((o) => o.status === 'OPEN').length
    };
  });
  const sharedIps = Object.keys(ipMap).filter((ip) => ipMap[ip].length > 1).map((ip) => ({ ip: ip, users: ipMap[ip] }));
  const bonusCodes = Object.keys(DB.bonusCodes).map((c) => ({
    code: c, amount: DB.bonusCodes[c].amount, maxUses: DB.bonusCodes[c].maxUses, used: DB.bonusCodes[c].used.length
  }));

  let pred = null;
  if (DB.prediction) {
    const p = DB.prediction;
    const counts = {};
    p.options.forEach((o) => { counts[o] = 0; });
    Object.keys(p.votes).forEach((k) => { counts[p.votes[k]]++; });
    pred = {
      id: p.id, question: p.question, options: p.options, bonus: p.bonus,
      status: p.status, answer: p.answer, counts: counts,
      votes: Object.keys(p.votes).length, winners: p.winners || 0
    };
  }

  let ipo = null;
  if (DB.ipo) {
    const i = DB.ipo;
    ipo = {
      name: i.name, sym: i.sym, price: i.price, lotSize: i.lotSize, maxLots: i.maxLots,
      status: i.status, bidders: Object.keys(i.bids).length,
      totalLots: Object.keys(i.bids).reduce((s, k) => s + i.bids[k], 0),
      listPrice: i.listPrice || null
    };
  }

  res.json({
    now: now, stageFrozenAt: DB.stageFreeze?.at ?? null, config: DB.config, liveSync: liveMarket.snapshot(), invites: DB.invites, users: users, sharedIps: sharedIps,
    bonusCodes: bonusCodes, prediction: pred, ipo: ipo, bonds: DB.bonds.map((b) => Object.assign({}, b, { yield: bondYield(b), price: BY[b.sym] ? BY[b.sym].price : null })),
    news: DB.news.slice(0, 30), audit: DB.audit.slice(0, 120),
    sectors: Array.from(new Set(INSTR.filter((i) => i.kind === 'EQ').map((i) => i.sector))).sort(),
    stats: {
      users: users.length, online: Object.keys(online).length,
      trades: DB.tradeSeq, orders: DB.orderSeq,
      equityTotal: r2(users.reduce((s, x) => s + x.equity, 0))
    },
    leverage: LEVERAGE, startCash: START_CASH
  });
});

function matchTarget(ins, target) {
  if (ins.kind !== 'EQ') return false;
  const t = String(target || 'ALL').trim();
  if (!t || t.toUpperCase() === 'ALL') return true;
  return ins.sector.toLowerCase() === t.toLowerCase() || ins.sym === t.toUpperCase() || ins.mkt === t.toUpperCase();
}

function takeModeSnapshot() {
  const c = DB.config;
  if (c.round === 'all' && !c.sector) { DB.modeSnap = null; return; }
  const eq = {};
  Object.keys(DB.users).forEach((k) => { eq[k] = r2(equityOf(DB.users[k])); });
  DB.modeSnap = { key: c.round + '|' + (c.sector || ''), at: Date.now(), eq: eq };
}

function resetTradingState(wipeUsers) {
  if (wipeUsers) { DB.users = Object.create(null); DB.roster = []; DB.pending = []; DB.seq = 0; SESSIONS = {}; }
  Object.keys(DB.users).forEach((k) => {
    const u = DB.users[k];
    u.cash = START_CASH; u.capital = START_CASH;
    u.positions = {}; u.orders = []; u.trades = []; u.alerts = [];
    u.equityHist = []; u.notifs = []; u.ipoBlocked = 0;
    u.realized = 0; u.couponIncome = 0; u.couponPayments = []; u.feesPaid = 0; u.tradeCount = 0; u.recent = [];
  });
  removeIpoInstruments();
  buildMarket();
  DB.ipo = null; DB.prediction = null; DB.news = []; DB.modeSnap = null;
  DB.stageFreeze = null; DB.stageWhales = [];
  DB.orderSeq = 0; DB.tradeSeq = 0; DB.newsSeq = 0;
  Object.keys(DB.bonusCodes).forEach((c) => { DB.bonusCodes[c].used = []; });
  const c = DB.config;
  setLiveSync(false);
  c.open = false; c.round = 'all'; c.sector = null;
  c.roundEndsAt = null; c.roundEnded = false; c.announcement = ''; c.lastSquareOffDate = '';
  BOARD_CACHE = null;
}

app.post('/api/admin/action', adminAuth, (req, res) => {
  const b = req.body || {};
  const a = String(b.action || '');
  const c = DB.config;
  const fail = (m) => res.status(400).json({ error: m });
  const ok = (extra) => { BOARD_CACHE = null; res.json(Object.assign({ ok: true }, extra || {})); };
  let u;

  switch (a) {
    case 'market': {
      c.open = !!b.open;
      if (c.open) { c.roundEnded = false; INSTR.forEach(checkCircuit); }
      audit('MARKET', 'Market ' + (c.open ? 'OPENED' : 'PAUSED'));
      return ok();
    }
    case 'setAccessMode': {
      if (b.mode !== 'id' && b.mode !== 'invite') return fail('Mode must be "id" or "invite".');
      c.accessMode = b.mode;
      audit('ACCESS', 'Access mode set to ' + b.mode);
      return ok();
    }
    case 'setSingleDevice': {
      c.singleDevice = !!b.on;
      audit('ACCESS', 'Single-device lock ' + (c.singleDevice ? 'ON' : 'OFF'));
      return ok();
    }
    case 'addInvite': {
      const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (code.length < 3) return fail('Invite code must be at least 3 characters (letters/numbers).');
      if (DB.invites.indexOf(code) < 0) DB.invites.push(code);
      return ok();
    }
    case 'removeInvite': {
      DB.invites = DB.invites.filter((x) => x !== String(b.code || '').toUpperCase());
      return ok();
    }
    case 'createUser': {
      const name = cleanName(b.name);
      if (!name) return fail('Enter a participant name.');
      u = makeUser(name, cleanName(b.team));
      audit('USER', 'Created ' + u.id + ' (' + u.name + ')');
      return ok({ created: [{ id: u.id, name: u.name, team: u.team, pin: u.pin }] });
    }
    case 'bulkCreate': {
      const lines = String(b.text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 500);
      if (!lines.length) return fail('Paste at least one name (one per line).');
      const defTeam = cleanName(b.team);
      const created = [];
      lines.forEach((ln) => {
        const parts = ln.split(',');
        const name = cleanName(parts[0]);
        const team = cleanName(parts[1]) || defTeam;
        if (!name) return;
        const nu = makeUser(name, team);
        created.push({ id: nu.id, name: nu.name, team: nu.team, pin: nu.pin });
      });
      audit('USER', 'Bulk created ' + created.length + ' participants');
      return ok({ created: created });
    }
    case 'setTeam': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('User not found.');
      u.team = cleanName(b.team);
      return ok();
    }
    case 'resetPin': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('User not found.');
      if (u.email || u.collegeId) return fail('Reset this participant’s code in the Roster tab.');
      let nextPin;
      do { nextPin = pin4(); } while (nextPin === u.pin);
      u.pin = nextPin;
      killSessions(u.id);
      audit('USER', 'PIN reset for ' + u.id);
      return ok({ id: u.id, pin: u.pin });
    }
    case 'setDisabled': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('User not found.');
      u.disabled = !!b.on;
      if (u.disabled) killSessions(u.id);
      audit('USER', u.id + (u.disabled ? ' disabled' : ' enabled'));
      return ok();
    }
    case 'ban': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('User not found.');
      u.banned = !!b.on;
      if (u.banned) u.orders.forEach((o) => { if (o.status === 'OPEN') { o.status = 'CANCELLED'; o.reason = 'Account suspended.'; } });
      audit('USER', u.id + (u.banned ? ' BANNED (disqualified)' : ' unbanned'));
      return ok();
    }
    case 'deleteUser': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('User not found.');
      killSessions(u.id);
      delete DB.users[u.id];
      audit('USER', 'Deleted ' + u.id);
      return ok();
    }
    case 'giveCash': {
      const amt = Math.round(Number(b.amount));
      if (!isFinite(amt) || amt === 0) return fail('Enter a non-zero amount.');
      const targets = String(b.id || '').toUpperCase() === 'ALL'
        ? Object.keys(DB.users).map((k) => DB.users[k])
        : [DB.users[String(b.id || '').toUpperCase()]];
      if (!targets[0]) return fail('User not found.');
      let n = 0;
      targets.forEach((t) => {
        if (t.cash + amt < 0) return;
        t.cash += amt;
        if (!b.countsAsProfit) t.capital += amt;
        notify(t, (amt > 0 ? 'Organisers credited ' : 'Organisers debited ') + inr(Math.abs(amt)) + ' to your account.', amt > 0 ? 'success' : 'warn');
        n++;
      });
      audit('CASH', (amt > 0 ? 'Gave ' : 'Took ') + inr(Math.abs(amt)) + ' to ' + n + ' user(s)' + (b.countsAsProfit ? ' (counts as profit)' : ''));
      return ok({ affected: n });
    }
    case 'setStageStocks': {
      const input = typeof b.symbols === 'string' ? b.symbols.trim() : null;
      if (input === null || input.length > 2000) return fail('Enter a list of NSE stock symbols.');
      const symbols = [...new Set(input.toUpperCase().split(/[\s,]+/).filter(Boolean))];
      if (symbols.length && (symbols.length < 30 || symbols.length > 50)) return fail('Enter 30–50 unique stocks or leave blank for the default list.');
      const invalid = symbols.find((sym) => !HAVE.has(sym) || BY[sym]?.kind !== 'EQ' || BY[sym]?.ipo);
      if (invalid) return fail('Unknown competition equity: ' + invalid);
      c.stageSymbols = symbols.length ? symbols : null;
      audit('STAGE', 'Updated projector stock list');
      return ok();
    }
    case 'setStageFreeze': {
      if (typeof b.frozen !== 'boolean') return fail('Choose whether to freeze standings.');
      if (b.frozen && !DB.stageFreeze) {
        BOARD_CACHE = null;
        const board = computeBoard();
        DB.stageFreeze = { at: Date.now(), board, teams: stageTeams(board) };
        audit('STAGE', 'Leaderboard frozen');
      } else if (!b.frozen && DB.stageFreeze) {
        DB.stageFreeze = null;
        audit('STAGE', 'Leaderboard unfrozen');
      }
      return ok();
    }
    case 'news': {
      const headline = cleanText(b.headline, 160);
      const pct = Math.max(-25, Math.min(25, Number(b.pct) || 0));
      if (!headline) return fail('Enter a headline.');
      const target = cleanText(b.target || 'ALL', 30);
      const rateChange = b.bondRateChange === undefined || b.bondRateChange === '' ? 0 : Number(b.bondRateChange);
      if (!Number.isFinite(rateChange) || Math.abs(rateChange) > 10 || c.bondRate + rateChange < 0 || c.bondRate + rateChange > 30) return fail('Bond rate change must keep the rate between 0 and 30%.');
      let hit = 0;
      INSTR.forEach((ins) => {
        if (matchTarget(ins, target) && !(c.liveNseSync && HAVE.has(ins.sym) && !ins.ipo)) {
          setPrice(ins, Math.max(0.05, r2(ins.price * (1 + pct / 100))));
          hit++;
        }
      });
      computeDerived();
      if (rateChange) { c.bondRate = r2(c.bondRate + rateChange); repriceBonds(); }
      INSTR.forEach(pushHist);
      DB.news.unshift({ id: ++DB.newsSeq, t: Date.now(), headline: headline, target: target, pct: pct, bondRateChange: rateChange, ...(b.breaking === true ? { stageBreaking: crypto.randomUUID() } : {}) });
      if (DB.news.length > 60) DB.news.length = 60;
      audit('NEWS', headline + ' [' + target + ' ' + pct + '%]');
      return ok({ hit: hit });
    }
    case 'setBondRate': {
      const rate = Number(b.rate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 30) return fail('Bond interest rate must be between 0 and 30%.');
      c.bondRate = rate; repriceBonds(); audit('BONDS', 'Mock interest rate set to ' + rate + '%'); return ok();
    }
    case 'createBond': {
      const sym = String(b.sym || '').trim().toUpperCase(), name = cleanText(b.name, 80), type = String(b.type || '');
      const face = Number(b.face), coupon = Number(b.coupon), initialYield = Number(b.yield), maturity = String(b.maturity || '');
      const date = Date.parse(maturity + 'T00:00:00Z'), today = istNow().date;
      if (!/^[A-Z0-9-]{2,20}$/.test(sym) || BY[sym]) return fail('Use a unique symbol of 2–20 letters, digits or hyphens.');
      if (!name || !['G-SEC','T-BILL','CORPORATE','SGB'].includes(type)) return fail('Enter a name and choose a bond type.');
      if (!Number.isFinite(face) || face < 1 || face > 1000000 || !Number.isFinite(coupon) || coupon < 0 || coupon > 30 || !Number.isFinite(initialYield) || initialYield < 0 || initialYield > 30) return fail('Check face value, coupon and yield.');
      if (type === 'T-BILL' && coupon !== 0) return fail('T-bills have no coupon.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(maturity) || !Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== maturity || maturity <= today || date > Date.now() + 40 * 366 * 86400000) return fail('Choose a future maturity date within 40 years.');
      const bond = { sym, name, type, face: r2(face), coupon, maturity, initialYield, issueRate: Number(c.bondRate), nextCoupon: coupon ? nextBondCoupon(maturity, today) : null, matured: false };
      DB.bonds.push(bond); addBondInstrument(bond); audit('BONDS', 'Created mock bond ' + sym); return ok();
    }
    case 'setLiveNseSync': {
      if (typeof b.on !== 'boolean') return fail('Select whether live sync is on or off.');
      setLiveSync(b.on);
      audit('MARKET', 'Live NSE Market Sync ' + (b.on ? 'ON' : 'OFF'));
      return ok();
    }
    case 'setPriceMode': {
      if (b.mode !== 'frozen' && b.mode !== 'sim') return fail('Mode must be frozen or sim.');
      c.priceMode = b.mode;
      audit('MARKET', 'Price mode set to ' + b.mode);
      return ok();
    }
    case 'announce': {
      c.announcement = cleanText(b.text, 200);
      return ok();
    }
    case 'squareOff': {
      const n = squareOffAll('ADMIN SQUARE-OFF');
      audit('SQUAREOFF', 'Manual square-off (' + n + ' positions)');
      return ok({ closed: n });
    }
    case 'setRound': {
      const rd = String(b.round || 'all');
      if (['all', 'R1', 'R2', 'R3'].indexOf(rd) < 0) return fail('Invalid round.');
      c.round = rd;
      c.sector = b.sector ? cleanText(b.sector, 30) : null;
      const mins = Number(b.minutes);
      c.roundEndsAt = mins > 0 ? Date.now() + Math.min(mins, 600) * 60000 : null;
      c.roundEnded = false;
      resetCircuits();
      takeModeSnapshot();
      audit('ROUND', 'Mode set: round=' + rd + ', sector=' + (c.sector || 'none') + (mins > 0 ? ', ' + mins + ' min timer' : ''));
      return ok();
    }
    case 'setConfig': {
      if (b.allocationLimit !== undefined && ![0.3, 0.4].includes(b.allocationLimit)) return fail('Allocation limit must be 30% or 40%.');
      if (b.squareOffTime !== undefined) {
        if (!/^\d{2}:\d{2}$/.test(String(b.squareOffTime))) return fail('Time must be HH:MM (IST, 24h).');
        c.squareOffTime = String(b.squareOffTime);
        c.lastSquareOffDate = '';
      }
      if (b.allocationLimit !== undefined) c.allocationLimit = b.allocationLimit;
      if (b.autoSquareOff !== undefined) c.autoSquareOff = !!b.autoSquareOff;
      if (b.volMult !== undefined) c.volMult = Math.max(0.2, Math.min(5, Number(b.volMult) || 1));
      return ok();
    }
    case 'addBonusCode': {
      const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      const amt = Math.round(Number(b.amount));
      if (code.length < 3 || !(amt > 0)) return fail('Enter a code (3+ characters) and a positive amount.');
      DB.bonusCodes[code] = { amount: amt, maxUses: Math.max(0, Math.floor(Number(b.maxUses) || 0)), used: [] };
      return ok();
    }
    case 'removeBonusCode': {
      delete DB.bonusCodes[String(b.code || '').toUpperCase()];
      return ok();
    }
    case 'createPoll': {
      const q = cleanText(b.question, 200);
      const bonus = Math.round(Number(b.bonus));
      let opts = Array.isArray(b.options) ? b.options.map((x) => cleanText(x, 40)).filter(Boolean) : ['UP', 'DOWN'];
      opts = Array.from(new Set(opts)).slice(0, 6);
      if (!q || opts.length < 2 || !(bonus >= 0)) return fail('Enter a question, 2+ options and a bonus amount.');
      DB.prediction = { id: 'P' + rid(3), question: q, options: opts, bonus: bonus, status: 'OPEN', votes: {}, answer: null, winners: 0 };
      audit('POLL', 'Poll created: ' + q);
      return ok();
    }
    case 'closePoll': {
      if (!DB.prediction) return fail('No poll.');
      DB.prediction.status = 'CLOSED';
      return ok();
    }
    case 'resolvePoll': {
      const p = DB.prediction;
      if (!p) return fail('No poll.');
      if (p.status === 'RESOLVED') return fail('Poll already resolved.');
      if (p.options.indexOf(String(b.answer)) < 0) return fail('Pick a valid answer option.');
      p.answer = String(b.answer);
      p.status = 'RESOLVED';
      let w = 0;
      Object.keys(p.votes).forEach((uid) => {
        if (p.votes[uid] === p.answer && DB.users[uid]) {
          DB.users[uid].cash += p.bonus;
          notify(DB.users[uid], 'Prediction correct! Bonus +' + inr(p.bonus), 'success');
          w++;
        }
      });
      p.winners = w;
      audit('POLL', 'Poll resolved: ' + p.answer + ', ' + w + ' winner(s)');
      return ok({ winners: w });
    }
    case 'clearPoll': {
      DB.prediction = null;
      return ok();
    }
    case 'createIpo': {
      const name = cleanText(b.name, 40);
      const sym = String(b.sym || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      const price = r2(Number(b.price));
      const lotSize = Math.floor(Number(b.lotSize) || 10);
      const maxLots = Math.floor(Number(b.maxLots) || 20);
      if (DB.ipo && DB.ipo.status !== 'LISTED') return fail('An IPO is already in progress. Cancel or list it first.');
      if (!name || sym.length < 3 || !(price > 0) || lotSize < 1 || maxLots < 1) return fail('Enter IPO name, symbol (3+ letters), issue price, lot size and max lots.');
      if (BY[sym]) return fail('That symbol already exists.');
      DB.ipo = { name: name, sym: sym, price: price, lotSize: lotSize, maxLots: maxLots, status: 'OPEN', bids: {} };
      audit('IPO', 'IPO opened: ' + name + ' (' + sym + ') @ ' + inr(price));
      return ok();
    }
    case 'closeIpo': {
      if (!DB.ipo || DB.ipo.status !== 'OPEN') return fail('No open IPO.');
      DB.ipo.status = 'CLOSED';
      return ok();
    }
    case 'listIpo': {
      const i = DB.ipo;
      if (!i || i.status === 'LISTED') return fail('No IPO to list.');
      const gain = Math.max(-60, Math.min(300, Number(b.gainPct)));
      if (!isFinite(gain)) return fail('Enter the listing gain/loss %.');
      const listPrice = r2(Math.max(0.05, i.price * (1 + gain / 100)));
      addIpoInstrument(i.sym, i.name, i.price, listPrice);
      let n = 0;
      Object.keys(i.bids).forEach((uid) => {
        const bu = DB.users[uid];
        if (!bu) return;
        const qty = i.bids[uid] * i.lotSize;
        const amt = qty * i.price;
        bu.ipoBlocked = Math.max(0, bu.ipoBlocked - amt);
        const key = i.sym + '|CNC';
        bu.positions[key] = { sym: i.sym, product: 'CNC', qty: qty, avg: i.price, margin: 0 };
        notify(bu, 'IPO allotted: ' + qty + ' shares of ' + i.sym + ' @ ' + inr(i.price) + '. Listed at ' + inr(listPrice) + '.', 'success');
        n++;
      });
      i.status = 'LISTED';
      i.listPrice = listPrice;
      DB.news.unshift({
        id: ++DB.newsSeq, t: Date.now(),
        headline: i.name + ' (' + i.sym + ') lists at ' + inr(listPrice) + ' (' + (gain >= 0 ? '+' : '') + gain + '% vs issue price).',
        target: i.sym, pct: gain
      });
      audit('IPO', i.sym + ' listed at ' + inr(listPrice) + ', ' + n + ' allottees');
      return ok({ allottees: n, listPrice: listPrice });
    }
    case 'cancelIpo': {
      const i = DB.ipo;
      if (!i) return fail('No IPO.');
      if (i.status !== 'LISTED') {
        Object.keys(i.bids).forEach((uid) => {
          const bu = DB.users[uid];
          if (bu) {
            const amt = i.bids[uid] * i.lotSize * i.price;
            bu.ipoBlocked = Math.max(0, bu.ipoBlocked - amt);
            bu.cash += amt;
            notify(bu, 'IPO cancelled. Your bid amount was refunded.', 'info');
          }
        });
      }
      DB.ipo = null;
      audit('IPO', 'IPO cancelled/cleared');
      return ok();
    }
    case 'resetTrading': {
      resetTradingState(false);
      audit('RESET', 'Trading reset (participants kept)');
      return ok();
    }
    case 'wipeAll': {
      resetTradingState(true);
      DB.audit = [];
      audit('RESET', 'Full wipe (participants deleted)');
      return ok();
    }
    default:
      return fail('Unknown action.');
  }
});

/* ------------------------------ export / backup ------------------------------ */
app.get('/api/admin/export', adminAuth, (req, res) => {
  const type = String(req.query.type || 'leaderboard');
  let rows;
  if (type === 'credentials') {
    rows = [['User ID', 'PIN', 'Name', 'Team']];
    Object.keys(DB.users).sort().forEach((k) => {
      const u = DB.users[k];
      rows.push([u.id, u.pin, u.name, u.team]);
    });
  } else if (type === 'codes') {
    const safe = (value) => /^[=+@\-\t\r\n]/.test(String(value ?? '')) ? "'" + value : value;
    rows = [['User ID', 'Login Code', 'Name', 'Gmail', 'College ID', 'Team']];
    Object.values(DB.users).forEach((u) => rows.push([u.id, u.pin, u.name, u.email || '', u.collegeId || '', u.team].map(safe)));
  } else if (type === 'trades') {
    rows = [['Trade ID', 'Time (ISO)', 'User ID', 'Name', 'Symbol', 'Side', 'Product', 'Type', 'Qty', 'Lot', 'Price', 'Value', 'Fees', 'Realised P&L', 'Note']];
    Object.keys(DB.users).forEach((k) => {
      const u = DB.users[k];
      u.trades.forEach((t) => rows.push([t.id, new Date(t.t).toISOString(), u.id, u.name, t.sym, t.side, t.product, t.type, t.qty, t.lot, t.price, t.value, t.fees, t.pnl, t.note]));
    });
  } else {
    const bd = computeBoard();
    rows = [['Rank', 'User ID', 'Name', 'Team', 'Equity', 'P&L', 'Return %', 'Trades']];
    bd.rows.forEach((r) => rows.push([r.rank, r.id, r.name, r.team, r.equity, r.pnl, r.pct, r.trades]));
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="tveshdalal-' + type + '.csv"');
  res.send(toCsv(rows));
});

function makeBackup() {
  return {
    version: 2, savedAt: Date.now(), config: DB.config, users: DB.users, roster: DB.roster, pending: DB.pending, bonds: DB.bonds,
    invites: DB.invites, news: DB.news, stageFreeze: DB.stageFreeze, stageWhales: DB.stageWhales, prediction: DB.prediction, ipo: DB.ipo,
    bonusCodes: DB.bonusCodes, modeSnap: DB.modeSnap, seq: DB.seq,
    orderSeq: DB.orderSeq, tradeSeq: DB.tradeSeq, newsSeq: DB.newsSeq, audit: DB.audit,
    market: INSTR.map((i) => ({
      sym: i.sym, name: i.name, price: i.price, open: i.open, prev: i.prev,
      high: i.high, low: i.low, hi52: i.hi52, lo52: i.lo52, base: i.base, ipo: !!i.ipo,
      circuitAnchor: i.circuitAnchor, circuitBand: i.circuitBand, circuitUntil: i.circuitUntil, circuitDirection: i.circuitDirection
    }))
  };
}

function restoreBackup(b) {
  if (!b || typeof b !== 'object' || !b.users || !b.config) throw new Error('This is not a valid TveshDalal backup file.');
  DB.config = Object.assign(defaultConfig(), b.config);
  DB.users = Object.assign(Object.create(null), b.users);
  DB.roster = Array.isArray(b.roster) ? b.roster : [];
  DB.pending = Array.isArray(b.pending) ? b.pending : [];
  const legacyIpoSymbols = new Set((b.market || []).filter((m) => m.ipo).map((m) => m.sym));
  DB.bonds = Array.isArray(b.bonds) ? b.bonds : defaultBonds().filter((bond) => !legacyIpoSymbols.has(bond.sym) && (!BY[bond.sym] || BY[bond.sym].kind === 'BOND' || BY[bond.sym].ipo));
  removeIpoInstruments();
  removeBondInstruments();
  DB.bonds.forEach(addBondInstrument);
  Object.keys(DB.users).forEach((k) => normUser(DB.users[k]));
  DB.invites = Array.isArray(b.invites) ? b.invites : [];
  DB.news = b.news || [];
  DB.stageFreeze = b.stageFreeze?.board && Array.isArray(b.stageFreeze.teams) ? b.stageFreeze : null;
  DB.stageWhales = Array.isArray(b.stageWhales) ? b.stageWhales.slice(0, 12) : [];
  DB.prediction = b.prediction || null;
  DB.ipo = b.ipo || null;
  DB.bonusCodes = b.bonusCodes || {};
  DB.modeSnap = b.modeSnap || null;
  DB.seq = b.seq || 0;
  DB.orderSeq = b.orderSeq || 0;
  DB.tradeSeq = b.tradeSeq || 0;
  DB.newsSeq = b.newsSeq || 0;
  DB.audit = b.audit || [];
  SESSIONS = {};
  (b.market || []).forEach((m) => {
    let ins = BY[m.sym];
    if (!ins && m.ipo) ins = addIpoInstrument(m.sym, m.name, m.open, m.price);
    if (!ins || ins.kind === 'BOND') return;
    ins.price = m.price; ins.open = m.open; ins.high = m.high;
    if (Number.isFinite(m.prev)) ins.prev = m.prev;
    ins.low = m.low; ins.hi52 = m.hi52; ins.lo52 = m.lo52;
    if (m.ipo) ins.base = m.base;
    if (ins.kind === 'EQ') {
      ins.circuitAnchor = Number.isFinite(m.circuitAnchor) && m.circuitAnchor > 0 ? m.circuitAnchor : ins.price;
      ins.circuitBand = [-1, 0, 1].includes(m.circuitBand) ? m.circuitBand : 0;
      ins.circuitUntil = Number.isFinite(m.circuitUntil) ? m.circuitUntil : 0;
      ins.circuitDirection = ['upper', 'lower'].includes(m.circuitDirection) ? m.circuitDirection : null;
    }
  });
  setLiveSync(DB.config.liveNseSync === true, true);
  computeDerived();
  BOARD_CACHE = null;
}

app.get('/api/admin/backup', adminAuth, (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="tveshdalal-backup-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json"');
  res.send(JSON.stringify(makeBackup()));
});

app.post('/api/admin/restore', adminAuth, (req, res) => {
  try {
    restoreBackup((req.body || {}).data);
    audit('RESTORE', 'Backup restored. All participants must log in again.');
    res.json({ ok: true, users: Object.keys(DB.users).length });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Restore failed.' });
  }
});

/* ------------------------------ auto-save ------------------------------ */
let lastSaved = '';
let saveQueue = Promise.resolve();
function persistState() {
  const snapshot = makeBackup();
  delete snapshot.savedAt;
  const data = JSON.stringify(snapshot);
  const write = saveQueue.then(async () => {
    if (data === lastSaved) return;
    if (pgstore.enabled) await pgstore.save(data);
    else {
      await fs.promises.writeFile(DATA_FILE + '.tmp', data, { mode: 0o600 });
      await fs.promises.rename(DATA_FILE + '.tmp', DATA_FILE);
    }
    lastSaved = data;
  });
  saveQueue = write.catch(() => console.error('Could not persist competition state.'));
  return write;
}
function saveToDisk() { void persistState().catch(() => {}); }

async function loadState() {
  pgstore = require('./pgstore').createStore(process.env.DATABASE_URL);
  const stored = pgstore.enabled ? await pgstore.load() : null;
  const state = stored ?? (fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null);
  if (state !== null) {
    restoreBackup(JSON.parse(state));
    DB.config.open = false;
    if (pgstore.enabled && stored === null) await persistState();
  }
}

/* ------------------------------ pages ------------------------------ */
const PUB = path.join(__dirname, 'public');
app.get('/admin', (req, res) => res.sendFile(path.join(PUB, 'admin.html')));
app.get(['/screen', '/live-screen'], (req, res) => res.sendFile(path.join(PUB, 'screen.html')));
app.use(express.static(PUB));
app.get('/', (req, res) => res.sendFile(path.join(PUB, 'index.html')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

loadState().then(() => {
  setInterval(saveToDisk, 20000);
  setInterval(() => {
    try { tick(); } catch { console.error('Competition tick failed.'); }
  }, TICK_MS);
  app.listen(PORT, () => console.log('TveshDalal server running on port ' + PORT));
}).catch(() => {
  console.error('Could not load competition state. Check the database or saved file before starting.');
  process.exit(1);
});
