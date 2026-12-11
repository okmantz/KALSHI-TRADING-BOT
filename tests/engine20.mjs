// tests/engine20.mjs — v6.4: the activity floor. On real Kalshi a market that merely matches its price costs ~2–3¢ a contract to trade (half spread + fee),
// which no starter bet (≥ -1¢) accepted, so the bot could sit idle for days. The floor places a few small, capped-cost bets a day on liquid favorites.
// Offline: the simulated exchange (js/demo.js) on a virtual clock. Since v6.6 the default allows no expected loss; these tests exercise the opt-in
// allowance (floorMaxCost 0.05). Nothing here says the floor makes money.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, applyPace } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { flattenTrade, tradeBreakdown } from '../js/trades.js';
import { diagnose } from '../js/doctor.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const HOUR = 3600_000;
const DAY0 = Date.parse('2026-06-10T00:00:00Z');

/** a demo-world engine at `startMs`, with normal bets and exploration switched off so only the floor can trade */
const mk = async (mutate, startMs = DAY0) => {
  let t = startMs;
  const w = createDemoWorld({ now: () => t, seed: 'e20' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; applyPace(s, 'steady'); // these tests were written for the 4-a-day pace; the new default (Busy) is covered in engine29
  s.edge.explore = false; s.edge.starterBets = 0; s.edge.minEdge = 0.95; s.learn.autoTune = false; s.models.arbitrage = false; // no market clears a 95¢ edge → nothing is "ready", nothing explores
  s.edge.floorDailyCostUsd = 5; s.edge.floorDailyCostPct = 1;
  s.edge.floorMaxCost = 0.05; // the owner who chooses to pay to stay busy; the shipped default (0) is tested in engine22
  if (mutate) mutate(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init();
  const q = s.learn.quickLearn; s.learn.quickLearn = false; await eng.scanFull(); s.learn.quickLearn = q;
  eng.running = true;
  return { eng, s, setT: (ms) => { t = ms; }, tick: (ms) => { t += ms; }, now: () => t };
};
const activityTrades = (eng) => [...eng.ledger.positions.values(), ...eng.ledger.closedTrades()].filter((x) => x.tag === 'activity');
/** hand-made floor candidates with a known estimated cost per contract (≈ -4¢), confirmed by two looks */
const flagA = (eng, tick, n = 6, costPerContract = 0.04) => {
  const seen = new Set(), out = [];
  for (const c of eng.cands.filter((x) => x.price > 0.3 && x.price < 0.9 && x.tradeable !== false && x.askSize >= 5)) {
    if (seen.has(c.event)) continue; seen.add(c.event); out.push(c); if (out.length >= n) break;
  }
  for (const c of out) { c.status = 'no-edge'; c.pSide = c.price + c.fee1 - costPerContract; c.evPoint = c.pSide - c.price - c.fee1; c.lcbProbe = c.pSide - 0.02; c.activity = true; c.explore = false; c.starter = false; }
  eng.activityCands = out.slice();
  for (const c of out) eng.noteSeen(c);
  tick(20_000);
  for (const c of out) eng.noteSeen(c);
  return out;
};

test('defaults: the floor is on, small, and its cost is capped relative to the account', () => {
  const E = DEFAULTS.edge;
  assert.equal(E.floor, true);
  assert.ok(E.floorPerDay >= 3 && E.floorPerDay <= 10, 'a handful of trades a day (the default pace is Busy since v6.12)');
  assert.ok(E.floorUsd <= 2, 'small bets');
  assert.equal(E.floorMaxCost, 0, 'by default nothing the bot expects to lose');
  // a $25 account may lose at most ~2.5% of its value (≈ 63¢) a day, in expectation, to the floor (and by default the allowance per contract is 0, so the estimate is zero)
  assert.ok(Math.min(E.floorDailyCostUsd, E.floorDailyCostPct * 25) <= 0.625 + 1e-9);
});

test('with no real edge anywhere, the floor still places several small bets across the day on different markets', async () => {
  const { eng, setT, now } = await mk();
  const byHour = [];
  for (let h = 0; h < 24; h++) {
    setT(DAY0 + h * HOUR + 60_000);
    await eng.scanFull(); setT(now() + 20_000); await eng.scanFull();
    byHour.push(activityTrades(eng).length);
  }
  const tr = activityTrades(eng);
  assert.equal(eng.cands.filter((c) => c.status === 'ready').length, 0, 'the scenario has no real edge');
  assert.ok(tr.length >= 3 && tr.length <= 4, `floor trades today: ${tr.length} (${byHour.join(',')})`);
  assert.ok(new Set(tr.map((x) => x.event)).size >= 3, 'different events / markets');
  assert.ok(byHour[6] <= 2, 'spread over the day, not all at once: ' + byHour.join(','));
  assert.ok(byHour[23] > byHour[6], 'later bets arrive later in the day: ' + byHour.join(','));
  for (const x of tr) assert.ok(x.cost <= 1.5 + 0.1, 'small: $' + x.cost.toFixed(2));
  eng.running = false;
});

test('switched off (edge.floor = false), the same quiet market produces no bets', async () => {
  const { eng, setT, now } = await mk((s) => { s.edge.floor = false; });
  for (let h = 0; h < 8; h++) { setT(DAY0 + h * HOUR + 60_000); await eng.scanFull(); setT(now() + 20_000); await eng.scanFull(); }
  assert.equal(activityTrades(eng).length, 0);
  assert.equal(eng.cands.filter((c) => c.activity).length, 0, 'nothing is even flagged');
  eng.running = false;
});

test('markets that fail a real safety rule (spread above the scan limit) are never flagged for the floor', async () => {
  const { eng, setT, now } = await mk((s) => { s.scan.maxSpread = 0.001; });
  assert.equal(eng.cands.filter((c) => c.activity).length, 0);
  for (let h = 0; h < 6; h++) { setT(DAY0 + h * HOUR + 60_000); await eng.scanFull(); setT(now() + 20_000); await eng.scanFull(); }
  assert.equal(activityTrades(eng).length, 0);
  eng.running = false;
});

test('pacing: early in the UTC day only the first bet is due; by mid-afternoon three are', async () => {
  const early = await mk(null, DAY0 + 30 * 60_000);
  flagA(early.eng, early.tick, 8);
  for (let i = 0; i < 4; i++) await early.eng.activityBets({});
  assert.equal(activityTrades(early.eng).length, 1, 'one bet due at 00:30');
  early.eng.running = false;
  const late = await mk(null, DAY0 + 13 * HOUR);
  flagA(late.eng, late.tick, 8);
  for (let i = 0; i < 6; i++) { await late.eng.activityBets({}); late.tick(130_000); for (const c of late.eng.activityCands) late.eng.noteSeen(c); }
  assert.equal(activityTrades(late.eng).length, 3, 'ceil(4 × 13/24) = 3 due at 13:00');
  late.eng.running = false;
});

test('the daily cost cap is a hard limit: a tiny cap stops the floor, a normal one lets it run', async () => {
  const tight = await mk((s) => { s.edge.floorPerDay = 10; s.edge.floorDailyCostUsd = 0.12; s.edge.floorMaxOpen = 10; }, DAY0 + 23 * HOUR);
  flagA(tight.eng, tight.tick, 8, 0.04);
  for (let i = 0; i < 6; i++) { await tight.eng.activityBets({}); tight.tick(130_000); for (const c of tight.eng.activityCands) tight.eng.noteSeen(c); }
  const st = tight.eng.activityStats();
  assert.ok(st.estCost <= 0.12 + 1e-9, 'estimated cost $' + st.estCost.toFixed(3));
  assert.ok(activityTrades(tight.eng).length >= 1 && activityTrades(tight.eng).length <= 2, 'only what fits under $0.12: ' + activityTrades(tight.eng).length);
  tight.eng.running = false;
  const roomy = await mk((s) => { s.edge.floorPerDay = 10; s.edge.floorMaxOpen = 10; }, DAY0 + 23 * HOUR);
  flagA(roomy.eng, roomy.tick, 8, 0.04);
  for (let i = 0; i < 8; i++) { await roomy.eng.activityBets({}); roomy.tick(130_000); for (const c of roomy.eng.activityCands) roomy.eng.noteSeen(c); }
  assert.ok(activityTrades(roomy.eng).length >= 4, 'with room it keeps going: ' + activityTrades(roomy.eng).length);
  roomy.eng.running = false;
});

test('the open-position limit holds (floorMaxOpen)', async () => {
  const { eng, tick } = await mk((s) => { s.edge.floorPerDay = 20; s.edge.floorMaxOpen = 2; }, DAY0 + 23 * HOUR);
  flagA(eng, tick, 8, 0.01);
  for (let i = 0; i < 8; i++) { await eng.activityBets({}); tick(130_000); for (const c of eng.activityCands) eng.noteSeen(c); }
  assert.equal(eng.activityStats().open, 2);
  eng.running = false;
});

test('unconfirmed candidates (one look only) never trade, and a live session that is not armed sends nothing', async () => {
  const a = await mk(null, DAY0 + 23 * HOUR);
  const out = flagA(a.eng, a.tick, 4);
  a.eng.seen.clear(); for (const c of out) a.eng.noteSeen(c); // a single look
  assert.equal(await a.eng.activityBets({}), 0);
  a.eng.running = false;
  const b = await mk((s) => { s.mode = 'live'; s.liveArmed = false; }, DAY0 + 23 * HOUR);
  flagA(b.eng, b.tick, 4);
  const before = b.eng.executor.journal.length;
  assert.equal(await b.eng.activityBets({}), 0);
  assert.equal(b.eng.executor.journal.length, before, 'no order was even attempted');
  b.eng.running = false;
  // armed, but "learn with small real bets" switched off (the owner chose to prove strategies first): still nothing real is sent
  const c = await mk((s) => { s.mode = 'live'; s.liveArmed = true; s.edge.probationLive = false; }, DAY0 + 23 * HOUR);
  flagA(c.eng, c.tick, 4);
  const before2 = c.eng.executor.journal.length;
  assert.equal(await c.eng.activityBets({}), 0);
  assert.equal(c.eng.executor.journal.length, before2, 'prove-first mode: no small real bets of any kind');
  c.eng.running = false;
});

test('a bet whose price ran away before execution is refused (the cost bound is re-checked at the order)', async () => {
  const { eng, tick } = await mk(null, DAY0 + 23 * HOUR);
  const [c] = flagA(eng, tick, 1, 0.04);
  c.pSide = c.price - 0.20; // the model now says it is worth far less than it costs
  const r = await eng.executor.submit({ ...c, count: 2, stake: 1 }, { activity: true, gatePass: true, minEv: -0.06, capUsd: 1.5 });
  assert.equal(r.ok, false); assert.match(r.reason, /edge decayed/);
  eng.running = false;
});

test('activity bets are tagged, capped, labelled in the CSV / breakdown, and the doctor card explains them', async () => {
  const { eng, tick } = await mk(null, DAY0 + 23 * HOUR);
  flagA(eng, tick, 4, 0.03);
  await eng.activityBets({});
  const tr = activityTrades(eng);
  assert.ok(tr.length >= 1);
  assert.match(flattenTrade({ ...tr[0], ticker: 'T', side: 'yes', status: 'open' }).bet_type, /activity/);
  assert.equal(tradeBreakdown([{ status: 'won', pnl: 0.1, cost: 1.4, tag: 'activity', family: 'weather', category: 'Weather' }]).byKind[0].label, 'Small activity bets');
  const j = eng.executor.journal.filter((x) => x.kind === 'activity');
  assert.ok(j.length >= 1 && j.every((x) => x.outcome !== 'refused'), JSON.stringify(j.map((x) => x.reason)));
  const d = diagnose(eng);
  assert.ok(d.trades.total >= 1);
  eng.running = false;
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
