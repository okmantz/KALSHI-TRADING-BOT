// tests/engine27.mjs — v6.10: the tick-floor strategy (js/tickfloor.js and its engine wiring).
//   • findTickFloor: only a side bid exactly at the 1¢ floor, a real spread no wider than the limit, inside the time window, never combo markets
//   • sizeTickFloor: bet budget, depth, the total cap, and Kalshi's whole-cent fee rounding (tiny orders are refused, not sent)
//   • tfRecord: pauses for the day after a loss, stops for good once losses run above what the strategy can afford
//   • the same rule replayed on history (cli/tickfloor.mjs): counts, halves, verdict
//   • end to end on the practice exchange: only tick-floor bets, at 99¢, ≤ 2 per event, one per market ever, journal kind "tick floor"
//   • Live mode with tickFloor.live off: nothing reaches the real executor; the paper proving ground gets the bets
//   • the executor refuses a tick-floor order when the floor has moved, and never sells a tick-floor position early
// Offline: synthetic rows and the built-in simulated exchange only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findTickFloor, sizeTickFloor, tfRecord, tickFloorBets, tickFloorReport, tickFloorVerdict, TF_DEFAULTS } from '../js/tickfloor.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS } from '../js/config.js';
import { Executor } from '../js/executor.js';
import { Ledger } from '../js/portfolio.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const NOW = Date.parse('2026-06-10T12:00:00Z'), H = 3600_000;
const mk = (o) => ({ ticker: 'T', event: 'E', series: 'KXHIGHNY', status: 'active', marketType: 'binary', bid: 0.01, ask: 0.03, bidSize: 500, askSize: 400, closeMs: NOW + 20 * H, ...o });

test('findTickFloor: YES bid on the floor → buy NO at 99¢; NO bid on the floor → buy YES at 99¢; everything else is skipped', () => {
  const ms = [
    mk({ ticker: 'A' }), // YES bid 1¢ → NO at 99¢, depth = YES bid size
    mk({ ticker: 'B', bid: 0.96, ask: 0.99 }), // NO bid 1¢ → YES at 99¢, depth = YES ask size
    mk({ ticker: 'C', bid: 0.02 }), // 2¢ is not the floor
    mk({ ticker: 'D', bid: 0.012, ask: 0.03 }), // sub-penny tick: not the 1¢ floor
    mk({ ticker: 'E1', ask: 0.15 }), // spread 14¢ > 10¢
    mk({ ticker: 'F', closeMs: NOW + 0.5 * H }), // closes too soon
    mk({ ticker: 'G', closeMs: NOW + 40 * H }), // too far out
    mk({ ticker: 'M', mve: true }), // combo market
    mk({ ticker: 'S', marketType: 'scalar' }),
    mk({ ticker: 'X', status: 'finalized' }),
  ];
  const c = findTickFloor(ms, { now: NOW });
  assert.deepEqual(c.map((x) => x.ticker).sort(), ['A', 'B']);
  const a = c.find((x) => x.ticker === 'A'), b = c.find((x) => x.ticker === 'B');
  assert.equal(a.side, 'no'); assert.equal(a.price, 0.99); assert.equal(a.depth, 500);
  assert.equal(b.side, 'yes'); assert.equal(b.price, 0.99); assert.equal(b.depth, 400);
  assert.equal(a.family, 'tickfloor');
  assert.ok(a.fee1 > 0 && a.fee1 < 0.002, 'fee at 99¢ is under 0.2¢ a contract on a 100-lot: ' + a.fee1);
  assert.ok(Math.abs(a.evPoint - (TF_DEFAULTS.pWin - 0.99 - a.fee1)) < 1e-12);
});

test('sizeTickFloor: budget, depth, total cap, and whole-cent fee rounding', () => {
  const [c] = findTickFloor([mk({})], { now: NOW });
  const big = sizeTickFloor(c, { equity: 1000, cash: 1000 });
  assert.equal(big.count, 100, '10% of $1,000, capped at maxBetUsd $100 → 100 contracts');
  assert.ok(big.cost <= 100 + 1e-9 && big.evPer >= TF_DEFAULTS.minEdge);
  assert.equal(sizeTickFloor({ ...c, depth: 30 }, { equity: 1000, cash: 1000 }).count, 30, 'never more than the bid on the floor');
  assert.equal(sizeTickFloor(c, { equity: 1000, cash: 1000, openTf: 390 }).count, 10, 'only the room left under 40% of equity');
  const small = sizeTickFloor(c, { equity: 25, cash: 25 });
  assert.equal(small.count, 2, 'with $25, 10% buys 2 contracts; fees round to a hundredth of a cent, so the edge survives');
  assert.ok(small.evPer >= TF_DEFAULTS.minEdge);
  const tiny = sizeTickFloor(c, { equity: 5, cash: 5 });
  assert.equal(tiny.count, 0, 'with $5, 10% is less than one contract: no order');
  assert.match(tiny.why, /below one contract/);
  assert.equal(sizeTickFloor(c, { equity: 25, cash: 25, cfg: { minEdge: 0.02 } }).count, 0, 'a minimum edge above what the fee leaves: no order');
  assert.equal(sizeTickFloor(c, { equity: 0, cash: 0 }).count, 0);
});

test('tfRecord: one loss in 60 is affordable; 2+ losses above 1% stops it; a loss today pauses the rest of the day', () => {
  const day = (d) => Date.parse(`2026-06-${d}T15:00:00Z`);
  const wins = (n, d = '01') => Array.from({ length: n }, () => ({ family: 'tickfloor', pnl: 0.009, closedAt: day(d) }));
  const loss = (d = '01') => ({ family: 'tickfloor', pnl: -0.99, closedAt: day(d) });
  let r = tfRecord([...wins(59), loss()], { now: day('10') });
  assert.equal(r.stopped, false); assert.equal(r.pausedToday, false); assert.equal(r.losses, 1);
  r = tfRecord([...wins(98), loss(), loss()], { now: day('10') });
  assert.equal(r.stopped, true, '2 of 100 = 2% > 1%');
  r = tfRecord([...wins(300), loss(), loss()], { now: day('10') });
  assert.equal(r.stopped, false, '2 of 302 is under 1%');
  r = tfRecord([...wins(30), loss('10')], { now: day('10') + 3600_000 });
  assert.equal(r.pausedToday, true);
  assert.equal(tfRecord([{ family: 'weather', pnl: -1, closedAt: day('10') }], { now: day('10') }).n, 0, 'other strategies do not count');
});

/** synthetic history: `n` markets whose YES bid sat at 1¢ (YES actually won with probability pYes), plus non-floor noise */
function floorRows({ n = 400, pYes = 0.002, seed = 3 } = {}) {
  let s = seed; const u = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({ ticker: `F${i}`, event: `EF${i}`, category: 'Climate and Weather', h: 24, bid: 0.01, ask: 0.03, result: u() < pYes ? 1 : 0, closeTs: Date.UTC(2025, 0, 1) + i * 86_400_000 });
    rows.push({ ticker: `N${i}`, event: `EN${i}`, category: 'Sports', h: 24, bid: 0.40, ask: 0.42, result: u() < 0.41 ? 1 : 0, closeTs: Date.UTC(2025, 0, 1) + i * 86_400_000 });
  }
  return rows;
}

test('the rule on history: only floor rows count, halves are split by date, the verdict is honest both ways', () => {
  const rows = floorRows();
  const bets = tickFloorBets(rows);
  assert.equal(bets.length, 400);
  assert.ok(bets.every((b) => b.side === 'no' && b.price === 0.99));
  const rep = tickFloorReport(rows);
  assert.equal(rep.earlier.n + rep.later.n, 400);
  assert.ok(rep.all.win > 0.99 && rep.all.evPer > 0);
  assert.equal(tickFloorVerdict(rep).tone, 'good');
  const bad = tickFloorReport(floorRows({ pYes: 0.03, seed: 5 })); // longshots that come true 3% of the time: the rule loses
  assert.ok(bad.all.evPer < 0);
  assert.equal(tickFloorVerdict(bad).tone, 'warn');
  assert.equal(tickFloorVerdict(tickFloorReport(floorRows({ n: 10 }))).tone, 'info', 'too little data says so');
});

test('cli/tickfloor.mjs --csv prints the report and its verdict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kq27-')), f = path.join(dir, 'h.csv');
  const rows = floorRows();
  const k = ['ticker', 'event', 'series', 'category', 'h', 'bid', 'ask', 'result', 'closeTs'];
  fs.writeFileSync(f, [k.join(','), ...rows.map((r) => k.map((x) => r[x] ?? 'SYN').join(','))].join('\n'));
  const out = execFileSync(process.execPath, ['cli/tickfloor.mjs', '--csv', f], { encoding: 'utf8', timeout: 120_000 });
  assert.match(out, /Tick floor on \d+ rows/);
  assert.match(out, /Tick-floor check/);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function runDemo({ mode = 'paper', live = false, scans = 30, seed = 'e27' } = {}) {
  let t = NOW;
  const world = createDemoWorld({ now: () => t, seed });
  const s = demoSettings(DEFAULTS);
  s.growth = { mode: 'off', threshold: 100, taper: 0.25 }; s.autoTrade = true; s.learn.quickLearn = false;
  for (const m of Object.keys(s.models)) s.models[m] = m === 'tickFloor';
  s.tickFloor.minHours = 0; // the practice exchange's markets close within minutes; real ones use 1–36 hours
  s.tickFloor.live = live;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  if (mode === 'live') { eng.s.mode = 'live'; eng.s.liveArmed = true; }
  for (let i = 0; i < scans; i++) { t += 120_000; if (i % 3 === 0) await eng.scanFull(); else await eng.scanHot(); if (mode === 'live') await eng.tickFloorBets(); }
  eng.running = false;
  return eng;
}

test('end to end on the practice exchange: only tick-floor bets, at 99¢, ≤ 2 per event, never the same market twice', async () => {
  const eng = await runDemo();
  const closed = eng.ledger.closedTrades(), open = [...eng.ledger.positions.values()], all = [...closed, ...open];
  assert.ok(all.length > 5, 'it found and took tick-floor bets: ' + all.length);
  for (const p of all) assert.equal(p.family, 'tickfloor');
  for (const p of open) assert.ok(Math.abs(p.cost / p.count - 0.99) < 0.005, 'bought at 99¢ plus the fee');
  const per = {}; for (const p of open) per[p.event] = (per[p.event] || 0) + 1;
  assert.ok(Object.values(per).every((n) => n <= 2));
  const tickers = all.map((p) => p.ticker);
  assert.equal(new Set(tickers).size, tickers.length, 'one bet per market, ever');
  const j = eng.executor.journal.filter((x) => x.kind === 'tick floor');
  assert.ok(j.length > 0 && j.every((x) => x.mode === 'paper'));
  const st = eng.getState().tickFloor;
  assert.ok(st && st.status && st.status.account === 'paper');
  const eq = eng.ledger.snapshot(eng.markets, eng.now()).equity;
  assert.ok(Number.isFinite(eq) && eq > 0);
});

test('Live mode with real money for tick-floor switched off: nothing goes to the real account, the paper proving ground trades instead', async () => {
  const eng = await runDemo({ mode: 'live', live: false, scans: 12, seed: 'e27-live' });
  assert.equal(eng.executor.journal.filter((x) => x.kind === 'tick floor').length, 0, 'the real executor saw no tick-floor order');
  assert.equal([...eng.ledgers.live.positions.values()].filter((p) => p.family === 'tickfloor').length, 0);
  const paper = [...eng.ledgers.paper.positions.values(), ...eng.ledgers.paper.closed].filter((p) => p.family === 'tickfloor');
  assert.ok(paper.length > 0, 'the proving ground took tick-floor bets');
  assert.equal(eng.tfStatus.account, 'paper');
});

function stubExecutor({ book, mode = 'paper', style = 'taker' }) {
  const s = structuredClone(DEFAULTS); s.mode = mode; s.exec.style = style;
  const ledger = new Ledger({ bankroll: 1000, mode: 'paper' });
  const markets = new Map([['TF1', { ticker: 'TF1', series: 'KXHIGHNY', bid: 0.01, ask: 0.03, closeMs: NOW + 20 * H }]]);
  const ex = new Executor({
    getClient: () => ({ orderbook: async () => book }), ledger, risk: { checkSystem: () => ({ ok: true }), kill: { on: false } },
    getSettings: () => s, getMarkets: () => markets, getFeeMeta: () => ({}), now: () => NOW, log: () => {},
  });
  return { ex, ledger, markets, s };
}
const cand = () => ({ ...findTickFloor([mk({ ticker: 'TF1', event: 'EV1' })], { now: NOW })[0], count: 20, stake: 20 });

test('executor: a tick-floor order fills only at 99¢ (refused if the floor moved), uses taker even in maker style, and is tagged', async () => {
  const onFloor = { yesBids: [[0.01, 500]], noBids: [[0.97, 400]] };
  const moved = { yesBids: [[0.02, 500]], noBids: [[0.97, 400]] };
  let { ex, ledger } = stubExecutor({ book: moved });
  let r = await ex.submit(cand(), { tick: true, gatePass: true, minEv: 0.003, capUsd: 20 });
  assert.equal(r.ok, false); assert.match(r.reason, /floor moved/);
  ({ ex, ledger } = stubExecutor({ book: onFloor, style: 'maker' }));
  r = await ex.submit(cand(), { tick: true, gatePass: true, minEv: 0.003, capUsd: 20 });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(!r.resting, 'taker, not a resting maker order'); assert.equal(r.count, 20);
  const p = ledger.positions.get('TF1|no');
  assert.equal(p.family, 'tickfloor'); assert.equal(p.tag, 'tickfloor');
  assert.equal(ex.journal.at(-1).kind, 'tick floor');
});

test('executor: a tick-floor position is never sold early, even when a model thinks it is overpriced', async () => {
  const onFloor = { yesBids: [[0.01, 500]], noBids: [[0.97, 400]] };
  const { ex, ledger, markets } = stubExecutor({ book: onFloor });
  await ex.submit(cand(), { tick: true, gatePass: true, minEv: 0.003, capUsd: 20 });
  ledger.positions.get('TF1|no').openedAt = NOW - 3600_000;
  markets.set('TF1', { ticker: 'TF1', series: 'KXHIGHNY', bid: 0.01, ask: 0.02, closeMs: NOW + 20 * H });
  await ex.manageExits(markets, new Map([['TF1', { p: 0.30, ts: NOW, tradeable: true }]])); // a model saying YES is 30% would sell any other NO here
  assert.ok(ledger.positions.has('TF1|no'), 'still held');
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log(`  ✓ ${n}`); } catch (e) { failed++; console.log(`  ✗ ${n}\n    ${e?.stack || e}`); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
