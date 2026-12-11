// tests/engine29.mjs — v6.12: the governor HEALS and fits the account's size, the small learning bets keep going while recovering, a thin book no longer
// blocks a 1–3 contract bet, the default pace is Busy, and a bot that is on but idle says why (idle watchdog + Doctor).
import assert from 'node:assert/strict';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, effectiveSettings, migrateSettings, detectPace, applyPace, PACES, SETTINGS_VERSION } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { diagnose } from '../js/doctor.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const HOUR = 3600_000, DAY = 24 * HOUR;
const exposure = (o = {}) => ({ total: 0, byEvent: {}, byCategory: {}, byTicker: {}, byCluster: {}, ...o });
const NOW = Date.UTC(2030, 0, 10, 12);
/** a $25 account (small-account Turbo on) that has fallen to `eq` from a 7-day high of 25; the high was set `hi` ago and the last loss closed `lossAgo` ago */
const small = (eq, { hi = 0, lossAgo = 0, dayStart = 25 } = {}) => {
  const s = effectiveSettings(structuredClone(DEFAULTS), eq, 0.4);
  const r = new RiskManager(() => s);
  if (lossAgo !== null) r.lastLossAt = NOW - lossAgo;
  const snap = { equity: eq, equityMid: eq, peak: 25, peakRecent: 25, peakRecentAt: NOW - hi, dayStart, cash: eq, exposure: exposure(), openCount: 0 };
  return { r, s, snap, reg: r.regime(snap, NOW, s) };
};

test('a $25 account that loses one $1.50 bet stays near normal size and keeps its small bets going (the old governor sent it to "survival" for a week)', () => {
  const { reg } = small(23.5, { hi: 2 * HOUR, lossAgo: 5 * 60_000 });
  assert.ok(reg.mult >= 0.6, `mult ${reg.mult} (${reg.tier})`);
  assert.ok(['normal', 'cautious'].includes(reg.tier), reg.tier);
  assert.ok(reg.learnScale > 0.6, `learnScale ${reg.learnScale}`);
  assert.ok(reg.edgeBoost <= 1.3, `edgeBoost ${reg.edgeBoost}`);
});

test('a drawdown heals with time: the same hole counts for less a day later, and a fresh loss counts in full again', () => {
  const fresh = small(21, { hi: 3 * HOUR, lossAgo: 60_000, dayStart: 21.5 }).reg; // (a new UTC day starts the day's loss budget afresh, so the later cases begin at 21)
  const day = small(21, { hi: 30 * HOUR, lossAgo: 27 * HOUR, dayStart: 21 }).reg;
  const week = small(21, { hi: 6.5 * DAY, lossAgo: 6 * DAY, dayStart: 21 }).reg;
  assert.ok(fresh.mult < day.mult && day.mult < week.mult, `${fresh.mult} < ${day.mult} < ${week.mult}`);
  assert.ok(day.heal < 0.4 && day.heal > 0.2, `heal ${day.heal}`);
  assert.ok(Math.abs(week.heal - DEFAULTS.risk.govHealFloor) < 1e-9, 'never forgets more than the floor while the high is still in the window');
  const again = small(21, { hi: 30 * HOUR, lossAgo: 60_000, dayStart: 21 }).reg; // lost again a minute ago
  assert.ok(again.mult < day.mult, 'a new loss resets the healing');
  assert.ok(fresh.ddRaw === day.ddRaw, 'the raw depth is unchanged — only how much of it counts');
});

test('the governor follows the limits that fit the account: the same fall is milder on a small account than on a large one', () => {
  const big = effectiveSettings(structuredClone(DEFAULTS), 5000, 0.4), r = new RiskManager(() => big);
  const snap = (eq) => ({ equity: eq, equityMid: eq, peak: eq / 0.94, peakRecent: eq / 0.94, peakRecentAt: NOW, dayStart: eq / 0.94, cash: eq, exposure: exposure(), openCount: 0 });
  const bigReg = r.regime(snap(5000), NOW, big);
  const sm = small(23.5, { hi: 0, lossAgo: 0 }).reg;
  assert.ok(sm.mult > bigReg.mult, `small ${sm.mult} vs large ${bigReg.mult}`);
});

test('small bets pause only deep in a hole or when the day\'s loss budget is nearly gone — and trading itself never stops', () => {
  const deep = small(8, { hi: HOUR, lossAgo: 60_000, dayStart: 25 });
  assert.equal(deep.reg.learnScale, 0); assert.ok(deep.reg.tier === 'survival', deep.reg.tier);
  assert.equal(deep.r.checkSystem(deep.snap, NOW).ok, true, 'full-edge bets and trading go on');
  const mid = small(22.5, { hi: HOUR, lossAgo: 60_000, dayStart: 22.8 }); // 10% below the high
  assert.ok(mid.reg.learnScale > 0 && mid.reg.learnScale < 1, `${mid.reg.learnScale}`);
  assert.ok(mid.reg.text.includes('small learning bets'), mid.reg.text);
  const hardS = effectiveSettings(structuredClone(DEFAULTS), 1000, 1); hardS.risk.hardStops = true;
  const hr = new RiskManager(() => hardS);
  assert.equal(hr.regime({ equity: 1000, equityMid: 1000, peak: 1000, peakRecent: 1000, dayStart: 1000, cash: 1000, exposure: exposure(), openCount: 0 }, NOW, hardS).learnScale, 1);
});

test('the edge bar rises at most 1.5× while recovering (was 2×), and the size still never goes below the floor', () => {
  const deep = small(6, { hi: HOUR, lossAgo: 60_000 }).reg;
  assert.ok(deep.edgeBoost <= 1.5 + 1e-9, `${deep.edgeBoost}`);
  assert.ok(deep.mult >= DEFAULTS.risk.govFloor - 1e-9);
});

test('ledger: the snapshot says when the recent high was set', () => {
  const L = new Ledger({ bankroll: 100 });
  L.equityHistory = [[NOW - 5 * DAY, 90], [NOW - 3 * DAY, 120], [NOW - DAY, 100]]; L.peak = 120; L.cash = 95;
  const sn = L.snapshot(new Map(), NOW);
  assert.equal(sn.peakRecent, 120); assert.equal(sn.peakRecentAt, NOW - 3 * DAY);
  L.cash = 130; assert.equal(L.snapshot(new Map(), NOW).peakRecentAt, NOW, 'at a new high it is now');
});

test('noteTrades remembers when the last loss closed', () => {
  const r = new RiskManager(() => structuredClone(DEFAULTS));
  r.noteTrades([{ pnl: 1, cost: 5, closedAt: NOW - 3000 }, { pnl: -1, cost: 5, closedAt: NOW - 2000 }, { pnl: 2, cost: 5, closedAt: NOW - 1000 }], NOW);
  assert.equal(r.lastLossAt, NOW - 2000);
  r.noteTrades([{ pnl: 1, cost: 5, closedAt: NOW - 1000 }], NOW);
  assert.equal(r.lastLossAt, 0);
});

test('settings: v10 moves an untouched Steady pace to Busy and raises the old 80% last-resort stop; anything you chose stays', () => {
  const old = structuredClone(DEFAULTS); applyPace(old, 'steady'); old.edge.exploreDailyPct = 0.06; old.risk.ruinStopPct = 0.8; old.edge.exploreMaxOpen = 8; old.edge.exploreDailyUsd = 10;
  migrateSettings(old, 9);
  assert.equal(detectPace(old), 'busy'); assert.equal(old.edge.exploreDailyPct, 0.16); assert.equal(old.risk.ruinStopPct, 0.9); assert.equal(old.version, SETTINGS_VERSION);
  const mine = structuredClone(DEFAULTS); applyPace(mine, 'calm'); mine.risk.ruinStopPct = 0.5;
  migrateSettings(mine, 9);
  assert.equal(detectPace(mine), 'calm', 'a pace you picked stays'); assert.equal(mine.risk.ruinStopPct, 0.5);
  const off = structuredClone(DEFAULTS); applyPace(off, 'steady'); off.edge.exploreDailyPct = 0.06; off.edge.floor = false;
  migrateSettings(off, 9);
  assert.equal(off.edge.floor, false, 'activity bets you switched off stay off');
  assert.equal(detectPace(structuredClone(DEFAULTS)), 'busy');
  for (const [k, p] of Object.entries(PACES)) assert.ok(p.edge.exploreDailyPct > 0 && p.edge.exploreDailyPct <= 0.25, k);
});

const mkEngine = async (mutate = () => {}, t0 = Date.parse('2026-06-10T12:00:00Z')) => {
  const clock = { t: t0 };
  const world = createDemoWorld({ now: () => clock.t, seed: 'e29' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; s.learn.quickLearn = false; s.learn.deepScan = false; s.learn.autoTune = false; s.paperBankroll = 25; mutate(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => clock.t, demo: true });
  await eng.init();
  return { eng, s, clock };
};

test('engine: after a $1.50 loss on a $25 paper account, auto-trade is on and small learning bets are still allowed', async () => {
  const { eng, clock } = await mkEngine();
  eng.running = true; eng.ledger.recordEquity(25, clock.t - 3 * HOUR); eng.ledger.day = { key: new Date(clock.t).toISOString().slice(0, 10), start: 25 };
  eng.ledger.cash = 23.5; eng._syncEquity();
  const g = eng.govern();
  assert.ok(g.tier !== 'survival' && eng.learningBetsAllowed() && eng.learningScale() > 0.5, JSON.stringify(g));
  assert.equal(eng.s.autoTrade, true);
});

test('engine: deep in a hole the small bets pause but auto-trade stays on and the kill switch stays off', async () => {
  const { eng, clock } = await mkEngine();
  eng.running = true; eng.ledger.recordEquity(25, clock.t - HOUR); eng.ledger.day = { key: new Date(clock.t).toISOString().slice(0, 10), start: 25 };
  eng.ledger.cash = 8; eng._syncEquity();
  eng.risk.noteTrades([{ pnl: -3, cost: 5, closedAt: clock.t - 60_000 }], clock.t);
  assert.equal(eng.learningBetsAllowed(), false);
  clock.t += 61_000; await eng.housekeeping();
  assert.equal(eng.s.autoTrade, true); assert.equal(eng.risk.kill.on, false);
});

/** a normalised market with a model that says 80% on a market priced at 70¢ */
const fakeMarket = (askSize) => ({ ticker: 'KXTEST-1', event: 'KXTEST', series: 'KXTEST', title: 'Test', yesSub: '', status: 'active', bid: 0.66, ask: 0.70, askSize, bidSize: askSize, closeMs: Date.parse('2026-06-10T12:00:00Z') + 5 * HOUR, volume24h: 1000, cls: { family: 'weather', category: 'Weather' } });
const stubModel = (eng) => { eng.predict = async (m) => ({ pred: { p: 0.8, se: 0.03, family: 'weather', features: { city: 'NYC' }, tradeable: true }, cls: m.cls }); };

test('a thin book (2+ contracts) no longer keeps a small exploration bet out; one contract still does, and the full-size path still needs the full book', async () => {
  const { eng } = await mkEngine((s) => { s.edge.starterBets = 0; });
  stubModel(eng);
  const [thin] = await eng._evaluate([fakeMarket(3)]);
  assert.ok(thin.reasons.some((r) => /thin book/.test(r)), thin.reasons.join('|'));
  assert.equal(thin.status !== 'ready', true, 'not eligible for a full-size bet');
  assert.equal(thin.explore, true, `explore: ${thin.reasons.join('|')} evProbe ${thin.evProbe}`);
  const [one] = await eng._evaluate([{ ...fakeMarket(1), ticker: 'KXTEST-2' }]);
  assert.equal(one.explore, false, 'a one-contract book is still too thin');
});

test('idle watchdog: on and scanning but nothing bought for 3h → it says why, in the log and the state; a bet clears it', async () => {
  const { eng, clock } = await mkEngine();
  eng.running = true; eng._startedAt = clock.t - 4 * HOUR; eng.scan.lastFull = clock.t;
  assert.equal(eng.idle, null);
  { const e2 = (await mkEngine()).eng; e2.running = true; e2._startedAt = clock.t - 5 * 60_000; e2.scan.lastFull = clock.t; assert.equal(e2.idleCheck(), null, 'a process that has only just started has nothing to report'); }
  { const e3 = (await mkEngine()).eng; e3.running = true; e3._startedAt = clock.t - 30 * 60_000; e3.scan.lastFull = clock.t; e3.ledger.closed.push({ openedAt: clock.t - 6 * HOUR, closedAt: clock.t - 5 * HOUR, pnl: 0, cost: 1 }); const r = e3.idleCheck(); assert.ok(r && r.hours >= 5.9, 'a runner that restarts every hour still sees the saved ledger: ' + JSON.stringify(r)); }
  const d = eng.idleCheck();
  assert.ok(d && d.hours >= 3.9 && d.headline, JSON.stringify(d));
  assert.ok(eng.logs.some((l) => l.level === 'warn' && /No bet placed in/.test(l.text)), 'logged');
  const n = eng.logs.length; clock.t += 10 * 60_000; eng.idleCheck();
  assert.equal(eng.logs.length, n, 'it does not repeat every scan');
  assert.ok(eng.getState().idle, 'part of the state');
  eng.ledger.buy({ ticker: 'X-1', side: 'yes', count: 1, price: 0.5, fee: 0.02, meta: {}, ts: clock.t });
  eng.idleCheck();
  assert.equal(eng.idle, null, 'a bet clears it');
  eng.s.autoTrade = false; eng.ledger.positions.clear(); eng.ledger.closed = [];
  assert.equal(eng.idleCheck(), null, 'nothing to explain while auto-trade is off (the Doctor already says so)');
});

test('doctor: names the quiet reasons — governor pausing small bets, a stood-down family, refused orders', async () => {
  const { eng, clock } = await mkEngine();
  eng.running = true; eng.scan.lastFull = clock.t;
  eng.famPause = { weather: { until: clock.t + 2 * HOUR, reason: 'worse than predicted' } };
  eng.executor.journal.push({ ts: clock.t - 1000, outcome: 'refused', reason: 'edge decayed at execution (0.4¢)', mode: 'paper' }, { ts: clock.t - 500, outcome: 'refused', reason: 'edge decayed at execution (0.9¢)', mode: 'paper' });
  eng.ledger.recordEquity(25, clock.t - HOUR); eng.ledger.cash = 8; eng._syncEquity(); eng.risk.noteTrades([{ pnl: -3, cost: 5, closedAt: clock.t }], clock.t);
  const d = diagnose(eng), txt = d.blockers.map((b) => `${b.level}: ${b.text}`).join('\n');
  assert.ok(/Stood down.*weather/.test(txt), txt);
  assert.ok(/refused in the last 3 hours.*edge decayed at execution/.test(txt), txt);
  assert.ok(/warn: Capital governor/.test(txt) && /clear edge/.test(txt), txt);
});

test('engine: in a moderate dip the exploration budget shrinks with the governor instead of switching off', async () => {
  const { eng, clock } = await mkEngine((s) => { s.paperBankroll = 100; });
  eng.running = true; eng.ledger.recordEquity(100, clock.t - 2 * HOUR); eng.ledger.day = { key: new Date(clock.t).toISOString().slice(0, 10), start: 100 };
  const full = eng.learningScale();
  eng.ledger.cash = 97; eng._syncEquity(); // a 3% dip
  const dip = eng.learningScale();
  assert.ok(full === 1 && dip > 0 && dip < 1, `${full} → ${dip}`);
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log('  ✓', n); } catch (e) { failed++; console.log('  ✗', n, '\n    ', e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
