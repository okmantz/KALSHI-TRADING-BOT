// tests/engine16.mjs — v6.1: Quick Learn on real-shaped Kalshi data, exploration bets, the order journal, the "doctor", and the full path
//   fresh engine → Quick Learn → trades placed on a (practice) live account.
// Offline: the simulated exchange (demo.js), optionally wrapped so its answers look like Kalshi's real, sparser ones.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS } from '../js/config.js';
import { snapshotAt, tradeSnapshot } from '../js/lab.js';
import { baselineWalkForward, learnHeadline } from '../js/quicklearn.js';
import { PriceTable } from '../js/models/calibration.js';
import { diagnose } from '../js/doctor.js';
import { realShape } from './helpers-realshape.mjs';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const START = Date.parse('2026-06-10T12:00:00Z');
const H = 3600;

const mk = async ({ shape = false, mutate, scan = true } = {}) => {
  let t = START;
  let w = createDemoWorld({ now: () => t, seed: 'e16' });
  if (shape) w = realShape(w);
  const s = demoSettings(DEFAULTS);
  if (mutate) mutate(s);
  const store = new MemStore();
  const eng = new Engine({ settings: s, store, fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init();
  if (scan) { const q = s.learn.quickLearn; s.learn.quickLearn = false; await eng.scanFull(); s.learn.quickLearn = q; }
  return { eng, s, store, w, tick: (ms) => { t += ms; } };
};

// ---------------------------------------------------------------- price snapshots on sparse, real-shaped candles
test('snapshotAt: walks back past empty-book candles to the last real two-sided quote', () => {
  const c = (ts, bid, ask, px) => ({ end_period_ts: ts, yes_bid: { close_dollars: bid }, yes_ask: { close_dollars: ask }, price: { close_dollars: px } });
  const candles = [c(100 * H, '0.40', '0.44', '0.42'), c(101 * H, null, null, '0.43'), c(102 * H, '0.0000', '0.46', '0.45')];
  const s = snapshotAt(candles, 103 * H);
  assert.equal(s.approx, false); assert.ok(Math.abs(s.bid - 0.40) < 1e-9 && Math.abs(s.ask - 0.44) < 1e-9, JSON.stringify(s));
  assert.equal(snapshotAt(candles, 99 * H), null, 'nothing before the first candle');
});
test('snapshotAt: with only trade prices it returns a wide, flagged-approximate quote; never uses the future', () => {
  const candles = [{ end_period_ts: 100 * H, price: { close_dollars: '0.30' } }, { end_period_ts: 110 * H, price: { close_dollars: '0.90' } }];
  const s = snapshotAt(candles, 105 * H);
  assert.equal(s.approx, true); assert.ok(s.ask - s.bid >= 0.039 && s.bid < 0.30 && s.ask > 0.30, JSON.stringify(s));
  assert.equal(snapshotAt([{ end_period_ts: 100 * H, price: { close_dollars: '0.01' } }], 105 * H), null, 'extreme prices are not used as a quote');
  assert.equal(snapshotAt(candles, 150 * H), null, 'a price more than 36 hours old is no longer a quote');
});
test('tradeSnapshot: last trade at or before the moment, ± a wide half-spread', () => {
  const trades = [{ created_time: new Date(100 * 1000).toISOString(), yes_price_dollars: '0.40' }, { created_time: new Date(200 * 1000).toISOString(), yes_price_dollars: '0.80' }];
  const s = tradeSnapshot(trades, 150);
  assert.equal(s.approx, true); assert.ok(Math.abs((s.bid + s.ask) / 2 - 0.40) < 1e-9);
  assert.equal(tradeSnapshot(trades, 50), null);
});

// ---------------------------------------------------------------- the Kalshi-only market-calibration table
test('PriceTable: learns the favorite-longshot pattern, and shrinks to the market price with little data', () => {
  const t = new PriceTable({ K: 40 });
  assert.equal(t.predict({ category: 'Weather', h: 6, q: 0.1 })?.p ?? 0.1, 0.1 ?? 0, 'empty table adds nothing');
  for (let i = 0; i < 400; i++) t.add({ category: 'Weather', h: 6, q: 0.1, y: i % 20 === 0 ? 1 : 0 }); // 5% actually happen when priced 10%
  const r = t.predict({ category: 'Weather', h: 6, q: 0.1 });
  assert.ok(r.p < 0.1 && r.p > 0.04, 'learned that 10% longshots win about 5%: ' + r.p);
  const few = new PriceTable({ K: 40 }); for (let i = 0; i < 3; i++) few.add({ category: 'Weather', h: 6, q: 0.1, y: 0 });
  { const p3 = few.predict({ category: 'Weather', h: 6, q: 0.1 }).p; assert.ok(p3 > 0.06 && p3 < 0.1, 'three observations move it only a little: ' + p3); }
});
test('baselineWalkForward: a market is priced only from markets that closed strictly before it (no look-ahead)', () => {
  const snaps = [];
  for (let i = 0; i < 200; i++) snaps.push({ m: { closeMs: 1000 * (1 + Math.floor(i / 2)) }, cls: { category: 'Weather' }, h: 6, bid: 0.45, ask: 0.55, result: i % 2 });
  const { rows, table } = baselineWalkForward(snaps, { warmup: 60 });
  assert.ok(rows.length > 0 && rows.length <= 140);
  assert.equal(table.n, 200, 'the final table has seen everything');
  // two markets closing at the same instant: neither informs the other
  const a = baselineWalkForward(snaps.slice(0, 60).concat([{ m: { closeMs: 99999 }, cls: { category: 'Weather' }, h: 6, bid: 0.45, ask: 0.55, result: 1 }, { m: { closeMs: 99999 }, cls: { category: 'Weather' }, h: 6, bid: 0.45, ask: 0.55, result: 0 }]), { warmup: 60 });
  assert.equal(a.rows.length, 2); assert.equal(a.rows[0].r.p, a.rows[1].r.p);
});

// ---------------------------------------------------------------- Quick Learn
test('Quick Learn works with NO prior scan and on sparse, null-quote candles shaped like the real API', async () => {
  const { eng } = await mk({ shape: true, scan: false });
  assert.equal(eng.markets.size, 0, 'no scan has happened');
  await eng.runQuickLearn({ force: true });
  const last = eng.quick.last;
  assert.ok(last && !last.error, JSON.stringify(last?.error));
  assert.ok(last.stages.settledMarkets > 0, 'found settled markets exchange-wide: ' + JSON.stringify(last.stages));
  assert.ok(last.stages.rowsAdded > 0, 'scored predictions were added: ' + last.headline);
  assert.ok(eng.preds.filter((r) => r.result === 0 || r.result === 1).length >= 30, 'settled events exist so the 30-event bar can move');
  assert.ok(/Learned from/.test(last.headline), last.headline);
});
test('Quick Learn fills the Kalshi-only calibration scorecard (the strategy that needs no outside feed)', async () => {
  const { eng } = await mk({ shape: true, scan: false });
  await eng.runQuickLearn({ force: true });
  const g = eng.getState().gates.calibration;
  assert.ok(g && g.score.events >= 30, 'calibration scorecard has events: ' + JSON.stringify(g?.score));
  assert.ok(eng.priceTable && eng.priceTable.n > 100, 'the table is trained and kept');
});
test('Quick Learn survives Kalshi price-history failures and says exactly what went wrong', async () => {
  const { eng, w } = await mk({ scan: false });
  const inner = eng.fetchImpl;
  eng.fetchImpl = async (u, i) => (/candlesticks/.test(String(u)) ? { ok: false, status: 500, text: async () => '{"error":"boom"}', json: async () => ({}), headers: new Map() } : inner(u, i));
  eng.client = eng._makeClient();
  await eng.runQuickLearn({ force: true });
  const last = eng.quick.last;
  assert.ok(last, 'it finished');
  assert.ok(Array.isArray(last.problems) && last.problems.length > 0 && last.problems.every((p) => p.text), JSON.stringify(last.problems));
  assert.equal(typeof last.headline, 'string'); assert.ok(last.headline.length > 10);
});
test('learnHeadline: says plainly when Kalshi returned nothing', () => {
  assert.match(learnHeadline({ backfill: {}, settled: 0, stages: { settledMarkets: 0 } }), /no settled markets/i);
  assert.match(learnHeadline({ backfill: { weather: 5 }, settled: 3, stages: {} }), /5 scored predictions/);
});

// ---------------------------------------------------------------- exploration bets + order journal
const primeExplore = (eng, n = 6) => {
  const picks = eng.cands.filter((c) => c.tradeable !== false && c.price > 0 && c.price < 0.97).slice(0, n * 3);
  const seen = new Set(), out = [];
  for (const c of picks) { if (seen.has(c.event)) continue; seen.add(c.event); out.push(c); if (out.length >= n) break; }
  for (const c of out) { c.explore = true; c.status = 'watch'; c.evCons = 0.03; }
  eng.confirmed = () => true;
  return out;
};
test('exploration bets are tiny, tagged, journaled, and stay inside their open-count and daily-dollar budgets', async () => {
  const { eng, s } = await mk({ mutate: (s) => { s.autoTrade = true; s.edge.exploreUsd = 1.5; s.edge.exploreMaxOpen = 3; s.edge.exploreDailyUsd = 4; } });
  eng.running = true;
  const picks = primeExplore(eng, 8);
  assert.ok(picks.length >= 3, 'the simulated market has enough candidates');
  for (let i = 0; i < 6; i++) { await eng.exploreBets({}); }
  const st = eng.exploreStats();
  assert.ok(st.open >= 1, 'it placed exploration bets');
  assert.ok(st.open <= 3, `open cap respected (${st.open})`);
  assert.ok(st.spent <= 4 + 1e-6, `daily budget respected ($${st.spent.toFixed(2)})`);
  const ex = eng.executor.journal.filter((j) => j.kind === 'exploration' && j.outcome === 'filled');
  assert.ok(ex.length >= 1);
  for (const p of eng.ledger.positions.values()) if (p.tag === 'explore') assert.ok(p.cost <= 1.5 + 0.2, 'each exploration bet is small: $' + p.cost.toFixed(2));
  eng.running = false;
});
test('exploration never runs when switched off, when auto-trade is off, or in live mode that is not armed', async () => {
  const off = await mk({ mutate: (s) => { s.autoTrade = true; s.edge.explore = false; } });
  off.eng.running = true; primeExplore(off.eng); assert.equal(await off.eng.exploreBets({}), 0);
  const noauto = await mk({ mutate: (s) => { s.autoTrade = false; } });
  noauto.eng.running = true; primeExplore(noauto.eng); assert.equal(await noauto.eng.exploreBets({}), 0);
  const live = await mk({ mutate: (s) => { s.autoTrade = true; s.mode = 'live'; s.liveArmed = false; } });
  live.eng.running = true; primeExplore(live.eng); assert.equal(await live.eng.exploreBets({}), 0);
  assert.equal(live.eng.executor.journal.length, 0, 'no order attempted');
});
test('a refused order is journaled with its reason, and the journal survives a restart', async () => {
  const { eng, store, s } = await mk({ mutate: (s) => { s.autoTrade = true; } });
  s.mode = 'live'; s.liveArmed = false;
  const c = eng.cands.find((x) => x.price > 0);
  const r = await eng.executor.submit({ ...c, count: 1, stake: 1 }, { manual: true });
  assert.equal(r.ok, false);
  const j = eng.executor.journal.at(-1);
  assert.equal(j.outcome, 'refused'); assert.match(j.reason, /not armed/);
  await new Promise((res) => setTimeout(res, 20));
  const saved = await store.all('orders');
  assert.ok(saved.some((x) => x.outcome === 'refused' && x.ticker === c.ticker), 'written to the store');
  const eng2 = new Engine({ settings: s, store, fetchImpl: eng.client.fetchImpl, now: () => START, demo: true });
  await eng2.init();
  assert.ok(eng2.executor.journal.some((x) => x.outcome === 'refused' && x.ticker === c.ticker), 'reloaded after restart');
});

// ---------------------------------------------------------------- the doctor
test('doctor: tells a new user exactly what to do next, and what is blocking trades', async () => {
  const { eng, s } = await mk({ scan: false });
  let d = diagnose(eng);
  assert.equal(d.stage, 'stopped'); assert.equal(d.next.id, 'start'); assert.ok(d.blockers.some((b) => /stopped/i.test(b.text)));
  eng.running = true; s.autoTrade = false; await eng.scanFull();
  d = diagnose(eng);
  assert.ok(d.blockers.some((b) => /Auto-trade is off/.test(b.text) && b.action === 'autotrade'));
  s.autoTrade = true; s.mode = 'live'; s.liveArmed = false;
  d = diagnose(eng);
  assert.ok(d.blockers.some((b) => /not armed/.test(b.text) && b.action === 'golive'));
  assert.equal(d.stage, 'blocked');
  s.autoTrade = true; s.mode = 'paper'; eng.risk.trip('test'); d = diagnose(eng);
  assert.equal(d.stage, 'blocked'); assert.ok(d.blockers.some((b) => /kill switch/.test(b.text)));
  eng.risk.reset(); assert.ok(!diagnose(eng).blockers.some((b) => /kill switch|halted|paused/.test(b.text)), 'cleared state shows no risk blocker');
  eng.running = false;
});

// ---------------------------------------------------------------- end to end
test('END TO END: fresh engine → Quick Learn → armed practice account → real orders are placed and recorded', async () => {
  const { eng, s, tick } = await mk({ scan: false, mutate: (s) => { s.autoTrade = true; s.mode = 'live'; s.edge.requireGate = false; } });
  await eng.runQuickLearn({ force: true });
  const settled = eng.preds.filter((r) => r.result === 0 || r.result === 1).length;
  assert.ok(settled >= 30, 'learned from history first: ' + settled);
  eng.useDemoAccount();
  await eng.armLive();
  assert.equal(s.liveArmed, true);
  eng.running = true;
  for (let i = 0; i < 4; i++) { await eng.scanFull(); await eng.autoTrade(); tick(60_000); }
  const stage = diagnose(eng).stage;
  eng.running = false;
  const orders = eng.executor.journal.filter((j) => j.mode === 'live' && j.outcome === 'filled');
  assert.ok(orders.length > 0, 'orders were sent and filled on the practice account: ' + JSON.stringify(eng.executor.journal.slice(-3)));
  assert.ok(eng.ledger.positions.size + eng.ledger.closed.length > 0, 'and they show up as trades');
  const rows = eng.trades();
  assert.ok(rows.length > 0 && rows.every((r) => r.title && r.ticker), 'every trade has what, which market, bet size and status');
  assert.equal(stage, 'trading');
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
