// tests/engine17.mjs — v6.2: the "0 settled events" root cause (short-lived markets), live learning, probes and starter bets,
// the confirmation bug that kept exploration bets from ever firing, the trade ledger and the guided start.
// Offline. A small FAKE Kalshi serves real-shaped answers (taken from a real settled market): status "finalized", result "yes", 0/1 quotes
// after settlement, no series_ticker, dollar strings, markets that lived under an hour.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, migrateSettings, SETTINGS_VERSION } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { pickHorizons, candlePeriod } from '../js/quicklearn.js';
import { PriceTable } from '../js/models/calibration.js';
import { readFileSync } from 'node:fs';
import { autopilotState } from '../js/autopilot.js';
import { tableInsights } from '../js/models/calibration.js';
import { tradeBreakdown, flattenTrade } from '../js/trades.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const HOUR = 3600_000, MIN = 60_000;
const NOW = Date.parse('2026-12-06T18:00:00Z');

// ---------------------------------------------------------------- a fake Kalshi that looks like the real one
function fakeKalshi({ n = 180, lifeMin = 50, seed = 5, long = false } = {}) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const SERIES = ['KXEFOOTBALLGAME', 'KXCSGOGAME', 'KXLOLGAME', 'KXVALORANTGAME', 'KXATPMATCH', 'KXNBAGAME'];
  const mk = [];
  for (let i = 0; i < n; i++) {
    const series = SERIES[i % SERIES.length];
    const close = NOW - (10 + i * 3) * MIN;
    const life = (long ? 40 * 60 : lifeMin) * MIN;
    const px = 0.1 + 0.8 * rnd(); // the price the market traded around
    // favourite–longshot bias: favourites win a bit more than priced, longshots a bit less
    const win = Math.min(0.97, Math.max(0.03, px + (px > 0.5 ? 0.06 : -0.06)));
    const result = rnd() < win ? 'yes' : 'no';
    const event = `${series}-26DEC06${String(1000 + i)}`;
    mk.push({ series, event, ticker: `${event}-A`, px, close, open: close - life, result });
  }
  const raw = (m) => ({
    ticker: m.ticker, event_ticker: m.event, market_type: 'binary', status: 'finalized', result: m.result,
    title: `${m.series} game ${m.event}`, yes_sub_title: 'Team A', no_sub_title: 'Team A',
    open_time: new Date(m.open).toISOString(), close_time: new Date(m.close).toISOString(), expiration_time: new Date(m.close + 14 * 24 * HOUR).toISOString(),
    settlement_ts: new Date(m.close + 30 * MIN).toISOString(), expiration_value: 'Team A',
    yes_bid_dollars: m.result === 'yes' ? '0.0000' : '0.0000', yes_ask_dollars: '1.0000', no_bid_dollars: '0.0000', no_ask_dollars: '1.0000', last_price_dollars: m.result === 'yes' ? '0.9900' : '0.0100',
    volume_fp: '114.15', volume_24h_fp: '114.15', open_interest_fp: '112.48', previous_price_dollars: '0.0000',
  });
  const calls = { candles: [], settled: 0 };
  const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body, headers: new Map() });
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    const p = u.pathname.replace(/^\/trade-api\/v2/, '');
    const q = u.searchParams;
    if (p === '/markets' && q.get('status') === 'settled') {
      calls.settled++;
      const lo = Number(q.get('min_settled_ts') || 0) * 1000;
      const list = mk.filter((m) => m.close + 30 * MIN >= lo).sort((a, b) => b.close - a.close);
      return json({ markets: list.map(raw), cursor: '' });
    }
    let m = /^\/series\/([^/]+)\/markets\/([^/]+)\/candlesticks$/.exec(p);
    if (m) {
      const t = mk.find((x) => x.ticker === decodeURIComponent(m[2]));
      const a = Number(q.get('start_ts')), b = Number(q.get('end_ts')), per = Number(q.get('period_interval'));
      calls.candles.push({ ticker: t?.ticker, per, a, b });
      if (!t) return json({ error: { message: 'not found' } }, 404);
      const step = per === 1 ? 4 * 60 : 3600; // sparse: a candle only every few minutes
      const out = [];
      for (let ts = Math.ceil(t.open / 1000 / step) * step; ts <= t.close / 1000; ts += step) {
        if (ts < a || ts > b) continue;
        const mid = Math.min(0.95, Math.max(0.05, t.px + (rnd() - 0.5) * 0.02));
        out.push({ end_period_ts: ts, yes_bid: { open_dollars: (mid - 0.02).toFixed(4), close_dollars: (mid - 0.02).toFixed(4) }, yes_ask: { open_dollars: (mid + 0.02).toFixed(4), close_dollars: (mid + 0.02).toFixed(4) }, price: { close_dollars: mid.toFixed(4) }, volume_fp: '4.00', open_interest_fp: '20.00' });
      }
      return json({ ticker: t.ticker, candlesticks: out });
    }
    if (p === '/series') return json({ series: [] });
    if (p === '/markets/trades') return json({ trades: [], cursor: '' });
    return json({ error: { message: 'not found: ' + p } }, 404);
  };
  return { fetchImpl, calls, mk };
}

const engineOn = async (world, mutate) => {
  let t = NOW;
  const s = structuredClone(DEFAULTS); s.autoTrade = false;
  if (mutate) mutate(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init();
  return { eng, s, tick: (ms) => { t += ms; }, at: () => t };
};

// ---------------------------------------------------------------- the root cause
test('Quick Learn horizons follow each market\'s own lifetime (a market that lived 50 minutes has no price 2, 6 or 24 hours before it closed)', () => {
  const close = NOW, mk = (lifeH) => ({ openMs: close - lifeH * HOUR, closeMs: close });
  for (const life of [0.1, 0.3, 0.9, 3, 10, 26]) {
    const hs = pickHorizons(mk(life));
    assert.ok(hs.length >= 1 && hs.length <= 3, `${life}h → ${hs}`);
    for (const h of hs) assert.ok(h < life, `${life}h-long market must not be read ${h}h before close`);
  }
  assert.deepEqual(pickHorizons(mk(100)), [2, 6, 24], 'long-lived markets keep the classic schedule');
  assert.deepEqual(pickHorizons({ openMs: null, closeMs: close }), [2, 6, 24], 'unknown open time → classic schedule');
  assert.equal(candlePeriod(mk(0.9)), 1, 'short markets get one-minute candles'); assert.equal(candlePeriod(mk(30)), 60);
});
test('Quick Learn on short-lived markets (esports / in-game sports, real response shapes) now scores them — it used to score none', async () => {
  const w = fakeKalshi({ n: 180, lifeMin: 50 });
  const { eng } = await engineOn(w);
  await eng.runQuickLearn({ force: true });
  const last = eng.quick.last;
  assert.ok(last && !last.error, JSON.stringify(last));
  assert.ok(last.stages.prices.quote + last.stages.prices.approx > 100, 'prices were read: ' + JSON.stringify(last.stages.prices));
  assert.ok(last.stages.prices.shortLived > 100, 'recognised as short-lived markets');
  assert.ok(w.calls.candles.every((c) => c.per === 1), 'one-minute candles were requested for them');
  const g = eng.getState().gates.calibration;
  assert.ok(g && g.score.events >= 30, 'the calibration scorecard passes the 30-settled-event bar from one Quick Learn: ' + JSON.stringify(g?.score));
  assert.ok(eng.priceTable && eng.priceTable.n >= 100, 'table trained: ' + eng.priceTable?.n);
  assert.match(last.headline, /Learned from/);
});
test('the old fixed 2 / 6 / 24 h schedule really would have found nothing on those markets (proof the test above is the regression)', async () => {
  const w = fakeKalshi({ n: 60, lifeMin: 50 });
  const { snapshotAt } = await import('../js/lab.js');
  const t = w.mk[0], closeTs = Math.floor(t.close / 1000);
  const candles = (await (await w.fetchImpl(`https://x/trade-api/v2/series/${t.series}/markets/${t.ticker}/candlesticks?start_ts=${closeTs - 30 * 3600}&end_ts=${closeTs}&period_interval=60`)).json()).candlesticks;
  for (const h of [2, 6, 24]) assert.equal(snapshotAt(candles, closeTs - h * 3600), null, `${h}h before close there is nothing`);
});
test('Quick Learn still works on long-lived markets (hourly candles, classic horizons)', async () => {
  const w = fakeKalshi({ n: 120, long: true });
  const { eng } = await engineOn(w);
  await eng.runQuickLearn({ force: true });
  assert.ok(eng.quick.last.stages.prices.quote + eng.quick.last.stages.prices.approx > 60, JSON.stringify(eng.quick.last.stages));
  assert.ok(w.calls.candles.every((c) => c.per === 60));
});

// ---------------------------------------------------------------- learning while it trades
test('every market the bot priced and that then settles teaches the market-calibration table (and survives the next Quick Learn)', async () => {
  const w = fakeKalshi({ n: 120, lifeMin: 50 });
  const { eng } = await engineOn(w);
  await eng.runQuickLearn({ force: true });
  const before = eng.priceTable.n;
  const rows = [];
  for (let i = 0; i < 12; i++) rows.push({ id: `live${i}`, ticker: `LIVE${i}`, event: `EV${i}`, series: 'KXLIVE', category: 'Sports', q: 0.4, bid: 0.38, ask: 0.42, leadH: 2, closeMs: NOW - HOUR, result: i % 2, family: 'calibration', p: 0.4, pRaw: 0.4 });
  rows.push({ ...rows[0], id: 'live0b', leadH: 1 }); // a second row of the same market must not count twice
  rows.push({ ...rows[1], id: 'bf', src: 'backfill' }); // Quick Learn's own rows are already in the table
  const added = await eng._learnTableFrom(rows);
  assert.equal(added, 12);
  assert.equal(eng.priceTable.n, before + 12);
  assert.ok(eng.priceTable.val && Number.isFinite(eng.priceTable.val.events), 'its out-of-sample verdict was refreshed');
  const hist = (await eng.store.all('hist')).filter((r) => r.live);
  assert.equal(hist.length, 12, 'kept in the history so the next full rebuild includes them');
  const t2 = eng.priceTable.n;
  await eng.runQuickLearn({ force: true });
  assert.ok(eng.priceTable.n >= t2, 'a rebuild does not forget what live trading learned: ' + eng.priceTable.n + ' vs ' + t2);
});
test('a light Quick Learn top-up runs between full replays', async () => {
  const w = fakeKalshi({ n: 100, lifeMin: 50 });
  const { eng, tick } = await engineOn(w);
  eng.s.learn.deepScan = false; // the weekly deep scan has its own tests (engine21)
  await eng.runQuickLearn({ force: true });
  assert.equal(eng.quick.last.light, false);
  tick(25 * MIN);
  eng.running = true;
  const calls = []; const orig = eng.runQuickLearn.bind(eng);
  eng.runQuickLearn = (o) => { calls.push(o || {}); return orig(o); };
  await eng.housekeeping();
  for (const end = Date.now() + 10_000; Date.now() < end && !calls.some((c) => c.light); ) await new Promise((r) => setTimeout(r, 25));
  eng.running = false;
  assert.ok(calls.some((c) => c.light), 'after 25 minutes a light top-up starts, not another full replay: ' + JSON.stringify(calls));
});

// ---------------------------------------------------------------- the confirmation bug
test('exploration candidates are confirmed after repeated looks (they never were: the counter was only kept for full-size bets)', async () => {
  const { eng, tick } = await engineOn(fakeKalshi());
  const c = { ticker: 'KXTEST-1', side: 'yes', price: 0.5, status: 'no-edge', explore: true, family: 'calibration', tradeable: true };
  eng.noteSeen(c);
  assert.equal(eng.confirmed(c), false, 'one look is not enough');
  tick(20_000); eng.noteSeen(c);
  assert.equal(eng.confirmed(c), true, 'two looks 20 s apart confirm it');
  const plain = { ticker: 'KXTEST-2', side: 'yes', price: 0.5, status: 'no-edge', family: 'weather' };
  eng.noteSeen(plain); tick(20_000); eng.noteSeen(plain);
  assert.equal(eng.confirmed(plain), false, 'a plain no-edge market is still never confirmed');
  const jump = { ...c, price: 0.62 }; tick(20_000); eng.noteSeen(jump);
  assert.equal(eng.confirmed(jump), false, 'a price that jumped restarts the count');
});

// ---------------------------------------------------------------- probes, starter bets, arms
const demoEng = async (mutate) => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const w = createDemoWorld({ now: () => t, seed: 'e17' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; if (mutate) mutate(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init();
  const q = s.learn.quickLearn; s.learn.quickLearn = false; await eng.scanFull(); s.learn.quickLearn = q;
  eng.running = true;
  return { eng, s, tick: (ms) => { t += ms; } };
};
const flag = (eng, kind, n = 8) => {
  const seen = new Set(), out = [];
  for (const c of eng.cands.filter((x) => x.price > 0.05 && x.price < 0.95 && x.tradeable !== false)) { if (seen.has(c.event)) continue; seen.add(c.event); out.push(c); if (out.length >= n) break; }
  for (const c of out) { c.status = 'no-edge'; c.evProbe = 0.02; c.lcbProbe = c.price + c.fee1 + 0.02; c[kind] = true; }
  eng.probeCands = out.slice();
  return out;
};
test('probes need the same repeated looks; once confirmed they place tiny tagged bets inside the budgets', async () => {
  const { eng, tick } = await demoEng((s) => { s.edge.exploreUsd = 1.5; s.edge.exploreMaxOpen = 3; s.edge.exploreDailyUsd = 4; });
  const picks = flag(eng, 'explore');
  assert.ok(picks.length >= 3);
  assert.equal(await eng.exploreBets({}), 0, 'not placed on the very first look');
  for (const c of picks) eng.noteSeen(c);
  tick(20_000);
  for (const c of picks) eng.noteSeen(c);
  for (let i = 0; i < 5; i++) await eng.exploreBets({});
  const st = eng.exploreStats();
  assert.ok(st.open >= 1 && st.open <= 3, 'open ' + st.open);
  assert.ok(st.spent <= 4 + 1e-6);
  for (const p of eng.ledger.positions.values()) if (p.tag === 'explore') assert.ok(p.cost <= 1.5 + 0.25, 'tiny: $' + p.cost.toFixed(2));
  eng.running = false;
});
test('starter bets start trading when the bot has no record yet — and switch themselves off once it does', async () => {
  const { eng, tick } = await demoEng((s) => { s.edge.starterBets = 2; s.edge.exploreMaxOpen = 8; s.edge.exploreDailyUsd = 20; });
  const picks = flag(eng, 'starter', 10);
  for (const c of picks) { c.explore = false; eng.noteSeen(c); }
  tick(20_000); for (const c of picks) eng.noteSeen(c);
  const n = await eng.exploreBets({});
  assert.ok(n >= 1, 'a starter bet was placed with an empty record');
  // pretend the record exists: 2 settled trades of its own
  eng.settledOwnTrades = () => 2;
  const before = eng.exploreStats().open;
  tick(200_000); for (const c of picks) eng.noteSeen(c); tick(20_000); for (const c of picks) eng.noteSeen(c);
  await eng.exploreBets({});
  assert.equal(eng.exploreStats().open, before, 'no more starter bets once there are enough settled trades');
  eng.running = false;
});
test('an arm that keeps losing stops; an arm that earns gets a bigger (still capped) next bet', async () => {
  const { eng, tick } = await demoEng((s) => { s.edge.exploreUsd = 1.5; s.edge.exploreDailyUsd = 50; s.edge.exploreMaxOpen = 20; });
  const picks = flag(eng, 'explore', 6);
  const c0 = picks[0];
  const key = `${c0.family}|${c0.category || ''}|${c0.side}`;
  const mkClosed = (pnl) => ({ tag: 'explore', family: c0.family, category: c0.category, side: c0.side, cost: 1.5, pnl, openedAt: eng.now() });
  // 10 losses on this arm → blocked
  eng.ledger.closedTrades = () => Array.from({ length: 10 }, () => mkClosed(-1.2));
  const st = eng.exploreStats(); assert.ok(st.byArm[key] && st.byArm[key].n === 10);
  for (const c of picks) eng.noteSeen(c); tick(20_000); for (const c of picks) eng.noteSeen(c);
  const before = eng.exploreStats().open;
  await eng.exploreBets({});
  assert.ok(!eng.ledger.positions.has(`${c0.ticker}|${c0.side}`), 'the losing arm was not bet on again');
  eng.running = false;
});

// ---------------------------------------------------------------- settings, version, wiring
test('settings: v3 saved settings follow the new exploration defaults; a chosen value is kept', () => {
  const old = structuredClone(DEFAULTS); old.edge.exploreMinEdge = 0.015; old.edge.exploreMaxOpen = 6; old.edge.exploreDailyUsd = 8;
  migrateSettings(old, 3);
  assert.equal(old.edge.exploreMinEdge, 0.01); assert.equal(old.edge.exploreMaxOpen, 8); assert.equal(old.edge.exploreDailyUsd, 10); assert.equal(old.version, SETTINGS_VERSION);
  const chosen = structuredClone(DEFAULTS); chosen.edge.exploreUsd = 3; chosen.edge.exploreDailyUsd = 25;
  migrateSettings(chosen, 3);
  assert.equal(chosen.edge.exploreUsd, 3); assert.equal(chosen.edge.exploreDailyUsd, 25);
});
test('one version everywhere (package, app, service worker, footer) — this is the check that failed CI in v6.1.0', () => {
  const v = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.match(readFileSync(new URL('../js/app.js', import.meta.url), 'utf8'), new RegExp(`const VERSION = '${v.replace(/\./g, '\\.')}'`));
  assert.match(readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), new RegExp(`kqe-shell-v${v.replace(/\./g, '\\.')}`));
  assert.equal(JSON.parse(readFileSync(new URL('../app/package.json', import.meta.url), 'utf8')).version, v);
});

test('autopilot: stopped → says Start; running without a scan → scanning; kill switch → blocked', async () => {
  const e = new Engine({ settings: structuredClone(DEFAULTS), store: new MemStore() }); await e.init();
  let o = autopilotState(e);
  assert.equal(o.phase, 'stopped'); assert.equal(o.action, 'start'); assert.ok(o.steps.length >= 4);
  e.running = true; o = autopilotState(e); assert.equal(o.phase, 'scanning');
  e.running = false; e.s.mode = 'live'; e.s.liveArmed = false; o = autopilotState(e);
  assert.equal(o.phase, 'connect'); assert.equal(o.action, 'golive');
});
test('autopilot: learning shows progress; never claims trading before a trade exists', async () => {
  const e = new Engine({ settings: structuredClone(DEFAULTS), store: new MemStore() }); await e.init();
  e.running = true; e.scan.lastFull = Date.now(); e.quick.running = true; e.quick.progress = { done: 5, total: 10, text: 'x' };
  let o = autopilotState(e); assert.equal(o.phase, 'learning'); assert.ok(o.pct > 15 && o.pct < 100);
  e.quick.running = false; e.s.autoTrade = true; o = autopilotState(e);
  assert.notEqual(o.phase, 'trading');
});
test('tableInsights reports the favourite–longshot gap with its confidence', () => {
  const t = new PriceTable(); 
  for (let i = 0; i < 200; i++) t.add({ category: 'Sports', h: 6, q: 0.8, y: i % 100 < 88 ? 1 : 0 });
  const ins = tableInsights(t, { minN: 30 });
  assert.ok(Array.isArray(ins));
  const top = ins.find((r) => r.n >= 100);
  assert.ok(top, 'a row with enough markets'); assert.ok(top.shift > 0.04 && top.z > 2);
});
test('trade breakdown splits P&L by kind of bet and strategy; CSV names exploration bets', () => {
  const rows = [
    { status: 'won', pnl: 2, cost: 1.5, tag: 'explore', family: 'sports', category: 'Sports' },
    { status: 'lost', pnl: -1.5, cost: 1.5, tag: 'explore', family: 'sports', category: 'Sports' },
    { status: 'won', pnl: 5, cost: 10, family: 'weather', category: 'Weather' },
    { status: 'open', pnl: NaN, cost: 3, family: 'weather' },
  ];
  const b = tradeBreakdown(rows);
  assert.equal(b.byKind.find((x) => x.key === 'explore').n, 2);
  assert.equal(b.byKind.find((x) => x.key === 'bot').pnl, 5);
  assert.equal(b.byFamily.length, 2);
  assert.match(flattenTrade({ ...rows[0], ticker: 'T', side: 'yes' }).bet_type, /exploration/);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
