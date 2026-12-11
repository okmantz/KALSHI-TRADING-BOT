// tests/engine28.mjs — v6.11: the capital governor. A drawdown, a bad day or a cold streak shrink the bets, make the bot pickier and cut its exposure;
// they never turn auto-trade off. The size comes back by itself, grows a little while the account runs hot, and the old hard stops stay available as an option.
import assert from 'node:assert/strict';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, applyPreset, applyPace, migrateSettings, SETTINGS_VERSION } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const settings = (style = 'balanced') => { const s = structuredClone(DEFAULTS); applyPreset(s, style); return s; };
const exposure = (o = {}) => ({ total: 0, byEvent: {}, byCategory: {}, byTicker: {}, byCluster: {}, ...o });
const snapOf = (equity, o = {}) => ({ equity, cash: equity, peak: 1000, peakRecent: 1000, dayStart: 1000, openCount: 0, exposure: exposure(), ...o });
const cand = { ticker: 'T', event: 'E', category: 'Weather', price: 0.3, fee1: 0.02, lcb: 0.7 };
const DAY = 86_400_000;

test('governor: a 16.7% drawdown and a −6% day do NOT stop trading (the old rules did)', () => {
  const s = settings(); const r = new RiskManager(() => s);
  const sys = r.checkSystem(snapOf(940, { peak: 1200, peakRecent: 1200, dayStart: 1000 }), Date.UTC(2030, 0, 1, 12));
  assert.equal(sys.ok, true);
  assert.equal(r.kill.on, false); assert.equal(r.dayHalt.on, false); assert.equal(r.pause.until, 0);
  assert.ok(sys.regime.mult < 1 && sys.regime.mult >= s.risk.govFloor - 1e-9, `mult ${sys.regime.mult}`);
});

test('governor: size shrinks smoothly with drawdown, never below the floor, and the same snapshot is bigger at the high', () => {
  const s = settings(); const r = new RiskManager(() => s);
  const m = (eq) => r.regime(snapOf(eq, { dayStart: eq })).mult; // no day loss: isolate the drawdown part
  assert.equal(m(1000), 1);
  assert.ok(m(950) < 1 && m(900) < m(950) && m(850) < m(900), 'monotonic');
  assert.ok(m(10) >= s.risk.govFloor - 1e-9 && m(10) <= s.risk.govFloor + 1e-9, 'floors at govFloor');
  const big = r.size(cand, snapOf(1000)), small = r.size(cand, snapOf(880, { dayStart: 880 }));
  assert.ok(big.count > 0 && small.count > 0 && small.stake < big.stake, `${small.stake} < ${big.stake}`);
});

test('governor: a bad day uses up its loss budget gradually and cuts to about a third — it never halts', () => {
  const s = settings(); const r = new RiskManager(() => s); // balanced: 5% daily budget
  const m = (loss) => r.regime(snapOf(1000 * (1 - loss), { peakRecent: 1000 * (1 - loss) })).mult; // no drawdown: isolate the day part
  assert.equal(m(0), 1);
  assert.ok(m(0.025) < 1 && m(0.025) > m(0.05));
  near(m(0.05), 0.3); near(m(0.30), 0.3);
  assert.equal(r.checkSystem(snapOf(700, { peakRecent: 700, dayStart: 1000 })).ok, true);
});
function near(a, b) { assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`); }

test('governor: while recovering only bets with a bigger edge are taken, and the exposure room shrinks', () => {
  const s = settings(); const r = new RiskManager(() => s);
  const deep = snapOf(850, { dayStart: 850 }); // 15% below the high: at the floor
  const reg = r.regime(deep);
  assert.ok(reg.edgeBoost >= 1.5 - 1e-9 && reg.expoScale < 0.7 && reg.tier === 'survival', JSON.stringify(reg)); // v6.12: the edge bar rises at most 1.5× (was 2×)
  const marginal = r.size({ ...cand, lcb: 0.35 }, deep); // edge = 0.35 − 0.32 = 3¢ …
  assert.equal(marginal.count, 0); // …below the raised bar
  const strong = r.size(cand, deep);
  assert.ok(strong.count > 0, 'a clear edge is still bet');
  const full = r.size({ ...cand, lcb: 0.7 }, snapOf(1000, { exposure: exposure({ total: 0.46 * 1000, byCategory: { Weather: 0 } }) }));
  const cut = r.size({ ...cand, lcb: 0.7 }, snapOf(850, { dayStart: 850, exposure: exposure({ total: 0.46 * 850 }) }));
  assert.ok(full.count > 0 && cut.count === 0, 'exposure that was fine at the high is over the (smaller) cap in a hole');
});

test('governor: a losing streak shrinks the size and lifts on a win or with time — no pause', () => {
  const s = settings(); s.risk.streakPause = 4; const r = new RiskManager(() => s);
  const now = Date.UTC(2030, 0, 1, 12);
  const loss = (i, ago = 0) => ({ pnl: -1, cost: 5, closedAt: now - ago - (10 - i) * 1000 });
  r.noteTrades([1, 2, 3].map((i) => loss(i)), now);
  assert.equal(r.streak.mult, 1, 'below the streak length nothing changes');
  r.noteTrades([1, 2, 3, 4].map((i) => loss(i)), now);
  near(r.streak.mult, 0.75);
  r.noteTrades([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => loss(i)), now);
  near(r.streak.mult, 0.4); // 0.75 − 0.1×5, floored
  assert.equal(r.pause.until, 0, 'a cold streak never pauses trading');
  assert.ok(r.regime(snapOf(1000)).mult < 1);
  r.noteTrades([...[1, 2, 3, 4].map((i) => loss(i)), { pnl: 3, cost: 5, closedAt: now }], now);
  assert.equal(r.streak.mult, 1, 'one win ends it');
  r.noteTrades([1, 2, 3, 4].map((i) => loss(i, 7 * 3600_000)), now);
  assert.equal(r.streak.mult, 1, 'a streak older than the window no longer counts');
});

test('governor: a profitable run from a calm account at its high sizes up a little — capped, and never while in a hole', () => {
  const s = settings(); const r = new RiskManager(() => s);
  const now = Date.UTC(2030, 0, 1, 12);
  const wins = Array.from({ length: 10 }, (_, i) => ({ pnl: i % 5 === 4 ? -2 : 2, cost: 10, closedAt: now - (10 - i) * 60_000 }));
  r.noteTrades(wins, now);
  const hot = r.regime(snapOf(1000));
  assert.ok(hot.mult > 1 && hot.mult <= s.risk.boomMax + 1e-9 && hot.tier === 'hot', JSON.stringify(hot));
  assert.ok(r.regime(snapOf(900, { dayStart: 900 })).mult < 1, 'in a drawdown the boost is gone');
  assert.ok(r.regime(snapOf(990, { dayStart: 1000 })).mult <= 1.0001, 'a losing day gets no boost');
  const few = new RiskManager(() => s); few.noteTrades(wins.slice(0, 4), now);
  assert.equal(few.regime(snapOf(1000)).mult, 1, 'four good trades are not a run');
  // the caps still bind: a bigger multiplier cannot lift a bet above the per-trade cap
  const z = r.size({ ...cand, lcb: 0.9 }, snapOf(1000));
  assert.ok(z.stake <= s.risk.maxTradePct * 1000 + 0.5);
});

test('hardStops: true brings back the daily halt, the drawdown kill switch and the streak pause', () => {
  const s = settings(); s.risk.hardStops = true; const r = new RiskManager(() => s);
  const snap = { equity: 1000, cash: 1000, peak: 1000, dayStart: 1000, openCount: 0, exposure: exposure() };
  assert.equal(r.checkSystem(snap).ok, true);
  assert.equal(r.checkSystem({ ...snap, equity: 940 }).ok, false);
  const r2 = new RiskManager(() => s);
  assert.equal(r2.checkSystem({ ...snap, peak: 1200, equity: 1000 }).ok, false);
  assert.ok(r2.kill.on && r2.kill.auto === true);
  s.risk.streakPause = 3; const r3 = new RiskManager(() => s);
  r3.noteTrades([1, 2, 3].map((i) => ({ pnl: -1, closedAt: i })), 1_000_000);
  assert.ok(r3.pause.until > 1_000_000);
});

test('last resort: a 90% fall from the recent high still trips the kill switch (marked automatic); 0 turns that off', () => {
  const s = settings(); const r = new RiskManager(() => s);
  assert.equal(r.checkSystem(snapOf(150, { dayStart: 150 })).ok, true, '85% down is still trading');
  assert.equal(r.checkSystem(snapOf(90, { dayStart: 90 })).ok, false);
  assert.ok(r.kill.on && r.kill.auto === true && /last-resort/.test(r.kill.reason));
  s.risk.ruinStopPct = 0; const r2 = new RiskManager(() => s);
  assert.equal(r2.checkSystem(snapOf(50, { dayStart: 50 })).ok, true);
});

test('ledger: drawdown is measured from the recent high, so an old peak does not keep the account in a hole', () => {
  const L = new Ledger({ bankroll: 1000 });
  const now = Date.UTC(2030, 0, 20, 12);
  L.equityHistory = [[now - 10 * DAY, 2000], [now - 2 * DAY, 1000], [now - DAY, 950], [now - 3600_000, 900]];
  L.peak = 2000; L.cash = 880;
  const sn = L.snapshot(new Map(), now);
  assert.equal(sn.peak, 2000, 'the all-time high is still reported');
  assert.equal(sn.peakRecent, 1000, 'the 7-day high ignores the 10-day-old spike');
  L.ddWindowMs = 1 * DAY; L._rhAt = undefined;
  assert.equal(L.snapshot(new Map(), now).peakRecent, 950);
  L.cash -= 500; L.applyFlow(-500, now); // a withdrawal moves the reference with it
  assert.equal(L.snapshot(new Map(), now).peakRecent, 450);
  assert.ok(!('_rhVal' in JSON.parse(JSON.stringify(L))), 'the cache is not saved');
});

test('engine: an automatic stop saved by an older version is cleared at start-up and auto-trade comes back; a kill switch pulled by hand stays', async () => {
  const mk = async (kill, tweak = () => {}) => {
    const t = Date.parse('2026-06-10T12:00:00Z'), world = createDemoWorld({ now: () => t, seed: 'k28' });
    const s = demoSettings(DEFAULTS); s.autoTrade = false; tweak(s);
    const store = new MemStore(); await store.put('kv', 'kill', kill);
    const eng = new Engine({ settings: s, store, fetchImpl: world.fetchImpl, now: () => t, demo: true });
    await eng.init(); return { eng, store };
  };
  const old = await mk({ on: true, reason: 'max drawdown 15% reached (equity 18.00 vs peak 25.00)', ts: 1 });
  assert.equal(old.eng.risk.kill.on, false); assert.equal(old.eng.s.autoTrade, true); assert.equal(await old.store.get('kv', 'kill'), undefined);
  const manual = await mk({ on: true, reason: 'manual', ts: 1 });
  assert.equal(manual.eng.risk.kill.on, true); assert.equal(manual.eng.s.autoTrade, false);
  const hard = await mk({ on: true, reason: 'max drawdown 15% reached', ts: 1, auto: true }, (s) => { s.risk.hardStops = true; });
  assert.equal(hard.eng.risk.kill.on, true, 'with hard stops on the old behaviour is kept');
});

test('engine: a deep paper drawdown and a bad day leave auto-trade ON, the kill switch off, and the size cut', async () => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'dd28' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; s.paperBankroll = 1000; s.learn.quickLearn = false; s.learn.deepScan = false;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  await eng.scanFull(); t += 120_000;
  eng.ledger.recordEquity(1000, t); eng.ledger.day = { key: new Date(t).toISOString().slice(0, 10), start: 1000 };
  eng.ledger.cash -= 400; // equity falls by 40%
  t += 61_000; await eng.housekeeping();
  assert.equal(eng.s.autoTrade, true, 'auto-trade is still on'); assert.equal(eng.risk.kill.on, false);
  const g = eng.govern();
  assert.ok(g.mult < 0.5 && g.dd > 0.3, JSON.stringify(g));
  assert.equal(eng.learningBetsAllowed(), false, 'learning bets sit out while recovering');
  assert.ok(eng.getState().regime.tier !== 'normal');
  await eng.autoTrade(); // must run, not return at a halt
  assert.equal(eng.s.autoTrade, true);
});

test('engine: at normal size on a normal day the learning bets are allowed', async () => {
  const t = Date.parse('2026-06-10T12:00:00Z'), world = createDemoWorld({ now: () => t, seed: 'ok28' });
  const s = demoSettings(DEFAULTS);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init();
  assert.equal(eng.learningBetsAllowed(), true);
});

test('settings: v9 migration lowers the exploration budget share and the model stand-down only when they still hold the old defaults', () => {
  const old = structuredClone(DEFAULTS); applyPace(old, 'calm'); old.edge.exploreDailyPct = 0.15; old.realism.pauseHours = 12; delete old.risk.hardStops; // (Calm: v10 leaves it alone, so the v9 step is visible)
  migrateSettings(old, 8);
  assert.equal(old.edge.exploreDailyPct, 0.06); assert.equal(old.realism.pauseHours, 4); assert.equal(old.risk.hardStops, false); assert.equal(old.version, SETTINGS_VERSION);
  const mine = structuredClone(DEFAULTS); mine.edge.exploreDailyPct = 0.1; mine.realism.pauseHours = 8; mine.risk.hardStops = true;
  migrateSettings(mine, 8);
  assert.equal(mine.edge.exploreDailyPct, 0.1); assert.equal(mine.realism.pauseHours, 8); assert.equal(mine.risk.hardStops, true, 'a choice you made stays');
});

test('every style keeps the governor on by default, and the style presets do not override its dials', () => {
  for (const k of ['safe', 'balanced', 'active', 'sprint', 'challenge']) {
    const s = settings(k);
    assert.equal(s.risk.hardStops, false, k); assert.equal(s.risk.govFloor, 0.2, k); assert.ok(s.risk.boomMax >= 1 && s.risk.boomMax <= 1.5, k);
  }
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log('  ✓', n); } catch (e) { failed++; console.log('  ✗', n, '\n    ', e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
