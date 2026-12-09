// tests/engine27.mjs — v6.10: the validated overnight weather profile, the tick floor, their gates, and the KXRAIN / city coverage fixes.
// Offline: pure functions plus an Engine with a fake exchange client and fake forecasts. No network.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS } from '../js/config.js';
import { normalizeMarket } from '../js/kalshi.js';
import { classify } from '../js/classify.js';
import { findCity } from '../js/models/weather.js';
import { findRainCity, rainCode } from '../js/models/rain.js';
import { leanHigh, leanRain, hiwinDecision, HIWIN } from '../js/models/lean.js';
import { overnightWindow, overnightSpec, leanMembers, LEAN_HIGH } from '../js/overnight.js';
import { tickFloorSide, tickFloorEligible, tickFloorStop, tickFloorSize, TICKFLOOR } from '../js/tickfloor.js';
import { strategyRecord, overnightGate, tickFloorGate } from '../js/strategies.js';
import { SEED_PRIORITY_SERIES } from '../js/scanplan.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} != ${b}`);

// ---------------------------------------------------------------- the lean proxy matches the paper runner (paper_weather_runner.py) number for number
const MEM = [44.2, 46.0, 45.1, 47.3];
test('lean proxy: probabilities and standard errors equal the Python runner (greater / less / between)', () => {
  const g = leanHigh({ strikeType: 'greater', floor: 44, cap: null }, MEM), l = leanHigh({ strikeType: 'less', floor: null, cap: 47 }, MEM), b = leanHigh({ strikeType: 'between', floor: 45, cap: 46 }, MEM);
  near(g.p, 0.5515848077453379); near(g.se, 0.12376559797031095);
  near(l.p, 0.824346305306333); near(l.se, 0.09522505107320223);
  near(b.p, 0.37593111305167093); near(b.se, 0.061082885147903866);
});
test('lean proxy: rain kernel equals the Python runner', () => {
  const r = leanRain([0.0, 0.02, 0.15, 0.0]);
  near(r.p, 0.4661661027152667); near(r.se, 0.12737166338478664);
});
test('hiwin decision: same side, price, posterior and lower bound as the Python runner', () => {
  const a = hiwinDecision({ bid: 0.62, ask: 0.66 }, { p: 0.95, se: 0.02 });
  assert.equal(a.side, 'yes'); near(a.price, 0.66); near(a.post, 0.8870558375634517); near(a.lcb, 0.8538366615208278);
  const b = hiwinDecision({ bid: 0.20, ask: 0.24 }, { p: 0.02, se: 0.01 });
  assert.equal(b.side, 'no'); near(b.price, 0.8); near(b.post, 0.04666666666666666); near(b.lcb, 0.935374359000277);
  assert.equal(hiwinDecision({ bid: 0.30, ask: 0.34 }, { p: 0.99, se: 0.01 }), null, 'the posterior may move only 30 points from the market');
  assert.equal(hiwinDecision({ bid: 0.62, ask: 0.66 }, { p: 0.60, se: 0.02 }), null, 'win chance under 75%');
  assert.equal(hiwinDecision({ bid: 0.005, ask: 0.66 }, { p: 0.95, se: 0.02 }), null, 'no real bid');
  assert.equal(HIWIN.minWinProb, 0.75); assert.equal(HIWIN.minEdge, 0.04); assert.equal(HIWIN.zConf, 1.28); assert.equal(HIWIN.priorStrength, 30); assert.equal(HIWIN.cap, 0.30);
});

// ---------------------------------------------------------------- scope of the validated profile
test('overnight window is 00:00–08:00 UTC inclusive of the 08:xx hour', () => {
  assert.equal(overnightWindow(Date.UTC(2026, 11, 9, 0, 0)).inWindow, true);
  assert.equal(overnightWindow(Date.UTC(2026, 11, 9, 8, 59)).inWindow, true);
  assert.equal(overnightWindow(Date.UTC(2026, 11, 9, 9, 0)).inWindow, false);
  assert.equal(overnightWindow(Date.UTC(2026, 11, 8, 23, 59)).inWindow, false);
  assert.equal(overnightWindow(Date.UTC(2026, 11, 9, 3)).day, '2026-12-09');
});
test('the profile covers 24 daily-high series and KXRAIN stations; lows and unknown stations are out', () => {
  assert.equal(Object.keys(LEAN_HIGH).length, 24);
  assert.equal(overnightSpec({ series: 'KXHIGHNY' }).kind, 'hi');
  assert.equal(overnightSpec({ series: 'KXHIGHTTTN' }).kind, 'hi');
  assert.equal(overnightSpec({ series: 'KXLOWTNYC' }), null, 'daily-LOW ladders failed the October selection rule');
  assert.equal(overnightSpec({ series: 'KXLOWNY' }), null);
  assert.equal(overnightSpec({ series: 'KXRAIN', ticker: 'KXRAIN-26DEC09-PIT' }).kind, 'rain');
  assert.equal(overnightSpec({ series: 'KXRAIN', ticker: 'KXRAIN-26DEC09-ZZZ' }), null);
  assert.equal(overnightSpec({ series: 'KXBTCD' }), null);
});
test('members need all four systems at an hour; the day is the NWS climate day', () => {
  const times = Array.from({ length: 48 }, (_, i) => `2026-12-${i < 24 ? '09' : '10'}T${String(i % 24).padStart(2, '0')}:00`);
  const mk = (peak) => times.map((_, i) => (i === 14 ? peak : 40));
  const fc = { times, rows: { gfs_seamless: mk(50), ecmwf_ifs025: mk(51), icon_seamless: mk(52), gem_seamless: mk(53) } };
  assert.deepEqual(leanMembers(fc, '2026-12-09', 'America/New_York', 'hi'), [50, 51, 52, 53]);
  fc.rows.gem_seamless[14] = null; // one system missing at the warmest hour → that hour is dropped for everyone
  assert.deepEqual(leanMembers(fc, '2026-12-09', 'America/New_York', 'hi'), [40, 40, 40, 40]);
  assert.equal(leanMembers({ times, rows: { gfs_seamless: mk(50) } }, '2026-12-09', 'America/New_York', 'hi'), null, 'fewer than four systems');
  const rain = { times, rows: Object.fromEntries(['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless', 'gem_seamless'].map((k) => [k, times.map((_, i) => (i === 5 ? 25.4 : 0))])) };
  assert.deepEqual(leanMembers(rain, '2026-12-09', 'America/New_York', 'rain'), [1, 1, 1, 1], 'millimetres → inches');
});

// ---------------------------------------------------------------- coverage fixes
test('KXRAIN is a rain family and its station comes from the ticker; the four extra cities exist', () => {
  assert.equal(classify({ series: 'KXRAIN', title: '', yesSub: '' }).family, 'rain');
  assert.equal(classify({ series: 'KXRAINNYC', title: '', yesSub: '' }).family, 'rain');
  assert.equal(classify({ series: 'KXRAINMNYC', title: '', yesSub: '' }).family !== 'rain', true, 'monthly totals are a different market');
  const m = { series: 'KXRAIN', ticker: 'KXRAIN-26DEC09-PIT', title: '', subtitle: '', rules: '' };
  assert.equal(rainCode(m), 'PIT'); assert.equal(findRainCity(m).key, 'PIT'); near(findRainCity(m).lat, 40.48);
  for (const s of ['KXHIGHTEWR', 'KXHIGHTSAN', 'KXHIGHTSDF', 'KXHIGHTTTN']) assert.ok(findCity({ series: s, title: '', subtitle: '', rules: '' }), s);
  assert.ok(SEED_PRIORITY_SERIES.includes('KXRAIN') && SEED_PRIORITY_SERIES.includes('KXHIGHTSEA'));
});

// ---------------------------------------------------------------- tick floor (pure)
const NOW = Date.UTC(2026, 11, 9, 12);
const mkt = (over = {}) => ({ status: 'active', marketType: 'binary', closeMs: NOW + 10 * 3600_000, bid: 0.01, ask: 0.05, ...over });
test('tick floor: the 99¢ side is the one opposite a 1¢ bid, on either side of the book', () => {
  assert.deepEqual(tickFloorSide({ bid: 0.01, ask: 0.05 }), { side: 'no', price: 0.99, floorSide: 'yes' });
  assert.deepEqual(tickFloorSide({ bid: 0.95, ask: 0.99 }), { side: 'yes', price: 0.99, floorSide: 'no' });
  assert.equal(tickFloorSide({ bid: 0.02, ask: 0.06 }), null, 'a 2¢ floor lost money in the data — not traded');
  assert.equal(tickFloorSide({ bid: 0.03, ask: 0.97 }), null);
  assert.equal(tickFloorSide({ bid: null, ask: 0.99 }), null);
});
test('tick floor: eligibility needs 1–36 h to close, a spread ≤ 10¢ and a plain binary market', () => {
  assert.equal(tickFloorEligible(mkt(), NOW).ok, true);
  assert.equal(tickFloorEligible(mkt({ closeMs: NOW + 30 * 60_000 }), NOW).ok, false);
  assert.equal(tickFloorEligible(mkt({ closeMs: NOW + 40 * 3600_000 }), NOW).ok, false);
  assert.equal(tickFloorEligible(mkt({ ask: 0.20 }), NOW).ok, false, 'spread 19¢');
  assert.equal(tickFloorEligible(mkt({ mve: true }), NOW).ok, false);
  assert.equal(tickFloorEligible(mkt({ status: 'closed' }), NOW).ok, false);
});
test('tick floor: self-stop after a loss today, and for good once ≥ 2 losses push the rate above 1%', () => {
  const win = (i) => ({ pnl: 0.007, closedAt: NOW - (i + 2) * 86_400_000 });
  const ok = Array.from({ length: 108 }, (_, i) => win(i)).concat([{ pnl: -0.99, closedAt: NOW - 20 * 86_400_000 }]);
  assert.equal(tickFloorStop(ok, NOW).ok, true, '1 loss in 109 is break-even territory, not a stop');
  assert.equal(tickFloorStop(ok.concat([{ pnl: -0.99, closedAt: NOW - 1000 }]), NOW).ok, false, 'a loss today');
  assert.equal(tickFloorStop(ok.concat([{ pnl: -0.99, closedAt: NOW - 3 * 86_400_000 }]), NOW).ok, false, '2 losses in 110 = 1.8%');
  assert.equal(tickFloorStop(ok.concat([{ pnl: -0.99, closedAt: NOW - 3 * 86_400_000 }]), NOW + 86_400_000 * 5).ok, false, 'permanent');
  const tiny = [{ pnl: -0.99, closedAt: NOW - 3 * 86_400_000 }];
  assert.equal(tickFloorStop(tiny, NOW).ok, true, 'one old loss on a short record is not yet a stop');
});
test('tick floor: sizing — 10% a bet up to $100, 40% in total, whole contracts, exact fee, edge re-checked', () => {
  const big = tickFloorSize({ price: 0.99, equity: 5000, cash: 5000 });
  assert.ok(big.stake <= 100 + 1e-9 && big.count >= 99 && big.count <= 100, `${big.count}`);
  const small = tickFloorSize({ price: 0.99, equity: 25, cash: 25 });
  assert.equal(small.count, 2); assert.ok(small.stake <= 2.5);
  const full = tickFloorSize({ price: 0.99, equity: 1000, cash: 1000, openCost: 400 });
  assert.equal(full.count, 0); assert.match(full.reason, /cap/);
  const part = tickFloorSize({ price: 0.99, equity: 1000, cash: 1000, openCost: 350 });
  assert.ok(part.stake <= 50 + 1e-9 && part.count > 0);
  assert.equal(tickFloorSize({ price: 0.99, equity: 8, cash: 8 }).count, 0, 'under one contract');
  assert.equal(tickFloorSize({ price: 0.99, equity: 1000, cash: 50 }).stake <= 50, true, 'never more than the cash');
  assert.equal(TICKFLOOR.live, false, 'starts in paper');
});

// ---------------------------------------------------------------- records and gates
const trade = (pnl, count = 10, cost = 6) => ({ pnl, count, cost });
test('strategy record and the overnight gate (n ≥ 50, win ≥ 75%, expectancy > 0 with its 95% range above 0)', () => {
  assert.equal(strategyRecord([]).n, 0);
  const rows = (w, l) => [...Array(w).fill(0).map(() => trade(3.3)), ...Array(l).fill(0).map(() => trade(-6.4))];
  const good = strategyRecord(rows(40, 10)); // 80% win, +0.33*40... per-contract +0.33 / -0.64
  assert.equal(good.n, 50); near(good.winRate, 0.8);
  assert.equal(overnightGate(strategyRecord(rows(20, 5))).pass, false, '25 trades');
  assert.equal(overnightGate(strategyRecord(rows(37, 13))).pass, false, '74% win');
  assert.equal(overnightGate(strategyRecord(rows(38, 12).map((r, i) => (i < 20 ? r : trade(r.pnl > 0 ? 0.1 : -6.4))))).pass, false, 'range includes zero');
  assert.equal(overnightGate(strategyRecord(rows(60, 10).map((r) => ({ ...r })))).pass, true);
});
test('tick floor gate needs 100 settled bets, at most 1 loss and a profit', () => {
  const w = (n) => Array.from({ length: n }, () => ({ pnl: 0.07, count: 10, cost: 9.9 }));
  assert.equal(tickFloorGate(strategyRecord(w(99))).pass, false);
  assert.equal(tickFloorGate(strategyRecord(w(100))).pass, true);
  assert.equal(tickFloorGate(strategyRecord([...w(100), { pnl: -9.9, count: 10, cost: 9.9 }])).pass, false, 'one loss wipes out the profit of 140 wins: no profit');
  assert.equal(tickFloorGate(strategyRecord([...w(300), { pnl: -9.9, count: 10, cost: 9.9 }])).pass, true, '1 loss allowed when still profitable');
  assert.equal(tickFloorGate(strategyRecord([...w(300), { pnl: -9.9, count: 10, cost: 9.9 }, { pnl: -9.9, count: 10, cost: 9.9 }])).pass, false, '2 losses');
});

// ---------------------------------------------------------------- engine integration (fake exchange, fake forecasts)
const AT = Date.UTC(2026, 11, 9, 3, 10); // 03:10 UTC on Dec 9
function rig({ mode = 'paper' } = {}) {
  let t = AT;
  const s = structuredClone(DEFAULTS); s.autoTrade = true; s.mode = mode; s.liveArmed = mode === 'live'; s.paperBankroll = 1000;
  s.learn.deepScan = false; s.learn.quickLearn = false;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: async () => ({ ok: false, status: 503, text: async () => '{}', json: async () => ({}), headers: new Map() }), now: () => t });
  eng.running = true;
  const books = new Map();
  eng.client = { signer: null, orderbook: async (tk) => books.get(tk) || null, marketsByTickers: async (ts) => ts.map((x) => eng.raw.get(x)).filter(Boolean), exchangeStatus: async () => ({ exchange_active: true, trading_active: true }) };
  eng.raw = new Map();
  const times = Array.from({ length: 96 }, (_, i) => { const d = new Date(Date.UTC(2026, 11, 8) + i * 3600_000); return d.toISOString().slice(0, 13) + ':00'; });
  const peaks = [48, 49.33, 50.67, 52];
  eng.sources.leanForecast = async (lat, lon, tz, kind) => {
    const names = ['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless', 'gem_seamless'];
    return { times, rows: Object.fromEntries(names.map((nm, j) => [nm, times.map((tm) => (tm.startsWith('2026-12-09') ? (tm.endsWith('T15:00') ? (kind === 'temp' ? peaks[j] : 0) : kind === 'temp' ? 40 : 0) : null))])) };
  };
  return { eng, s, books, tick: (ms) => { t += ms; } };
}
const raw = (o) => ({ status: 'active', market_type: 'binary', title: 'x', ...o });
function put(eng, books, r, book) {
  eng.raw.set(r.ticker, r);
  const m = normalizeMarket(r); m.cls = classify(m); eng.markets.set(m.ticker, m);
  if (book) books.set(m.ticker, book);
  return m;
}
const closeIso = (ms) => new Date(ms).toISOString();

test('overnight strategy: buys a market that clears the bar, once, tagged, and never sells it early', async () => {
  const { eng, books } = rig();
  const tk = 'KXHIGHNY-26DEC09-T44';
  put(eng, books, raw({ ticker: tk, event_ticker: 'KXHIGHNY-26DEC09', series_ticker: 'KXHIGHNY', strike_type: 'greater', floor_strike: 44, yes_bid_dollars: '0.5900', yes_ask_dollars: '0.6100', yes_bid_size_fp: '500', yes_ask_size_fp: '500', close_time: closeIso(AT + 40 * 3600_000) }), { yesBids: [[0.59, 500]], noBids: [[0.39, 500]] });
  // a daily-LOW ladder of the same day and a market for tomorrow: out of scope
  put(eng, books, raw({ ticker: 'KXLOWNY-26DEC09-T30', event_ticker: 'KXLOWNY-26DEC09', series_ticker: 'KXLOWNY', strike_type: 'greater', floor_strike: 30, yes_bid_dollars: '0.5900', yes_ask_dollars: '0.6100', close_time: closeIso(AT + 40 * 3600_000) }), { yesBids: [[0.59, 500]], noBids: [[0.39, 500]] });
  put(eng, books, raw({ ticker: 'KXHIGHNY-26DEC10-T44', event_ticker: 'KXHIGHNY-26DEC10', series_ticker: 'KXHIGHNY', strike_type: 'greater', floor_strike: 44, yes_bid_dollars: '0.5900', yes_ask_dollars: '0.6100', close_time: closeIso(AT + 60 * 3600_000) }), { yesBids: [[0.59, 500]], noBids: [[0.39, 500]] });
  assert.equal(await eng.overnightBets(), 1);
  const pos = [...eng.ledger.positions.values()];
  assert.equal(pos.length, 1); assert.equal(pos[0].ticker, tk); assert.equal(pos[0].tag, 'overnight'); assert.equal(pos[0].side, 'yes'); assert.equal(pos[0].family, 'overnight');
  assert.ok(pos[0].cost <= 25 + 1e-6 && pos[0].cost <= 0.06 * 1000 + 1e-6, `cost ${pos[0].cost}`);
  eng._ovn.clear();
  assert.equal(await eng.overnightBets(), 0, 'a ticker already in the ledger is never bought twice');
  eng.predByTicker.set(tk, { p: 0.01, se: 0.01, ts: AT, tradeable: true });
  eng.s.exec.minHoldSec = 0;
  await eng.executor.manageExits(eng.markets, eng.predByTicker);
  assert.equal(eng.ledger.positions.size, 1, 'held to settlement');
  assert.equal(eng.strategyStatus().overnight.record.n, 0);
});
test('overnight strategy: nothing outside 00:00–08:00 UTC', async () => {
  const { eng, books, tick } = rig();
  put(eng, books, raw({ ticker: 'KXHIGHNY-26DEC09-T44', event_ticker: 'KXHIGHNY-26DEC09', series_ticker: 'KXHIGHNY', strike_type: 'greater', floor_strike: 44, yes_bid_dollars: '0.5900', yes_ask_dollars: '0.6100', close_time: closeIso(AT + 40 * 3600_000) }), { yesBids: [[0.59, 500]], noBids: [[0.39, 500]] });
  tick(7 * 3600_000); // 10:10 UTC
  assert.equal(await eng.overnightBets(), 0); assert.equal(eng.ledger.positions.size, 0);
});
test('Live mode: an unproven strategy paper-trades on the proving-ground ledger, not with real money', async () => {
  const { eng, books } = rig({ mode: 'live' });
  put(eng, books, raw({ ticker: 'KXHIGHNY-26DEC09-T44', event_ticker: 'KXHIGHNY-26DEC09', series_ticker: 'KXHIGHNY', strike_type: 'greater', floor_strike: 44, yes_bid_dollars: '0.5900', yes_ask_dollars: '0.6100', yes_bid_size_fp: '500', yes_ask_size_fp: '500', close_time: closeIso(AT + 40 * 3600_000) }), { yesBids: [[0.59, 500]], noBids: [[0.39, 500]] });
  assert.equal(eng.strategyStatus().overnight.realMoney, false);
  const n = await eng.overnightBets();
  assert.equal(n, 1);
  assert.equal(eng.ledgers.live.positions.size, 0, 'nothing real');
  assert.equal(eng.ledgers.paper.positions.size, 1);
  assert.equal([...eng.ledgers.paper.positions.values()][0].tag, 'overnight');
});
test('tick floor: needs two separate looks, re-reads the quote, buys the 99¢ side, holds it, one bet per market', async () => {
  const { eng, books, tick } = rig();
  const tk = 'KXSOMETHING-26DEC10-A';
  const r = raw({ ticker: tk, event_ticker: 'KXSOMETHING-26DEC10', series_ticker: 'KXSOMETHING', yes_bid_dollars: '0.0100', yes_ask_dollars: '0.0500', yes_bid_size_fp: '300', yes_ask_size_fp: '300', close_time: closeIso(AT + 10 * 3600_000) });
  const book = { yesBids: [[0.01, 300]], noBids: [[0.95, 300]] };
  put(eng, books, r, book);
  assert.equal(await eng.tickFloorBets(), 0, 'first look only');
  await new Promise((res) => setTimeout(res, 3)); tick(20_000);
  put(eng, books, r, book); // a re-read quote
  assert.equal(await eng.tickFloorBets(), 1);
  const p = [...eng.ledger.positions.values()][0];
  assert.equal(p.tag, 'tickfloor'); assert.equal(p.side, 'no'); near(p.cost / p.count, 0.99, 0.001);
  assert.ok(p.cost <= 0.1 * 1000 + 1e-6);
  eng.s.exec.minHoldSec = 0; eng.predByTicker.set(tk, { p: 0.5, se: 0.01, ts: eng.now(), tradeable: true });
  await eng.executor.manageExits(eng.markets, eng.predByTicker);
  assert.equal(eng.ledger.positions.size, 1, 'never sold early');
  tick(20_000); put(eng, books, r, book);
  assert.equal(await eng.tickFloorBets(), 0, 'one bet per market');
});
test('tick floor: refuses when the 1¢ bid has moved, and after a loss stops for the day', async () => {
  const { eng, books, tick } = rig();
  const tk = 'KXSOMETHING-26DEC10-B';
  const r = raw({ ticker: tk, event_ticker: 'KXSOMETHING-26DEC10', series_ticker: 'KXSOMETHING', yes_bid_dollars: '0.0100', yes_ask_dollars: '0.0500', yes_bid_size_fp: '300', yes_ask_size_fp: '300', close_time: closeIso(AT + 10 * 3600_000) });
  put(eng, books, r, { yesBids: [[0.01, 300]], noBids: [[0.95, 300]] });
  await eng.tickFloorBets(); await new Promise((res) => setTimeout(res, 3)); tick(20_000);
  put(eng, books, r, { yesBids: [[0.01, 300]], noBids: [[0.95, 300]] });
  eng.raw.set(tk, { ...r, yes_bid_dollars: '0.0400' }); // the bid moved just before the order
  assert.equal(await eng.tickFloorBets(), 0); assert.equal(eng.ledger.positions.size, 0);
  assert.match(eng.stratNote.tickFloor, /moved/);
  // a tick-floor loss closed today
  eng.ledger.closed.push({ id: 'x', ticker: 'OLD', side: 'no', count: 10, cost: 9.9, pnl: -9.9, closedAt: eng.now() - 1000, tag: 'tickfloor', family: 'tickfloor' });
  eng.raw.set(tk, r); tick(20_000); put(eng, books, r, { yesBids: [[0.01, 300]], noBids: [[0.95, 300]] });
  assert.equal(await eng.tickFloorBets(), 0); assert.match(eng.stratNote.tickFloor, /lost today/);
});
test('tick floor: never an event the bot already holds with another strategy', async () => {
  const { eng, books, tick } = rig();
  const r = raw({ ticker: 'KXSOMETHING-26DEC10-C', event_ticker: 'KXSOMETHING-26DEC10', series_ticker: 'KXSOMETHING', yes_bid_dollars: '0.0100', yes_ask_dollars: '0.0500', yes_bid_size_fp: '300', yes_ask_size_fp: '300', close_time: closeIso(AT + 10 * 3600_000) });
  eng.ledger.buy({ ticker: 'KXSOMETHING-26DEC10-D', side: 'yes', count: 1, price: 0.5, fee: 0.02, meta: { event: 'KXSOMETHING-26DEC10', family: 'weather', category: 'Weather' }, ts: eng.now() });
  put(eng, books, r, { yesBids: [[0.01, 300]], noBids: [[0.95, 300]] });
  await eng.tickFloorBets(); await new Promise((res) => setTimeout(res, 3)); tick(20_000); put(eng, books, r, { yesBids: [[0.01, 300]], noBids: [[0.95, 300]] });
  assert.equal(await eng.tickFloorBets(), 0);
});
test('settings: both strategies exist, are on, and start in paper', () => {
  assert.equal(DEFAULTS.strategies.overnight.enabled, true); assert.equal(DEFAULTS.strategies.overnight.live, false);
  assert.equal(DEFAULTS.strategies.tickFloor.enabled, true); assert.equal(DEFAULTS.strategies.tickFloor.live, false);
  assert.equal(DEFAULTS.strategies.tickFloor.minBets, 100);
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log('  ✓', n); } catch (e) { failed++; console.log('  ✗', n, '\n     ', e.message.split('\n')[0]); }
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
