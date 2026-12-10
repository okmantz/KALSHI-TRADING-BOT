// tests/engine25.mjs — v6.8: fee rounding to a centicent, the daily halt on the engine's own clock, stale feeds stay marked stale,
// residual bias in forecast weights, resting orders count against limits, and the opt-in Sprint style.
import assert from 'node:assert/strict';
import { feeDollars } from '../js/fees.js';
import { RiskManager } from '../js/risk.js';
import { Sources } from '../js/sources.js';
import { ForecastTracker } from '../js/models/wxplus.js';
import { Executor } from '../js/executor.js';
import { Ledger } from '../js/portfolio.js';
import { DEFAULTS, PRESETS, applyPreset, detectPreset, effectiveSettings } from '../js/config.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const settings = (style) => { const s = structuredClone(DEFAULTS); applyPreset(s, style); return s; };

test('fees: fee + position cost rounds up to $0.0001, not to a whole cent', () => {
  near(feeDollars({ price: 0.5, count: 1 }), 0.0175);
  near(feeDollars({ price: 0.95, count: 1 }), 0.0034); // 0.003325 rounded up
  near(feeDollars({ price: 0.5, count: 100 }), 1.75);
  near(feeDollars({ price: 0.5, count: 100, role: 'maker', feeType: 'quadratic_with_maker_fees' }), 0.4375);
  assert.equal(feeDollars({ price: 0.5, count: 100, role: 'maker' }), 0);
});

test('daily-loss halt follows the clock it is given and clears on the next day (hard-stop mode)', () => {
  const hs = settings('balanced'); hs.risk.hardStops = true;
  const r = new RiskManager(() => hs);
  const t = Date.UTC(2030, 0, 1, 12);
  assert.equal(r.checkSystem({ equity: 90, peak: 100, dayStart: 100 }, t).ok, false);
  assert.equal(r.checkSystem({ equity: 90, peak: 100, dayStart: 90 }, t + 3600_000).ok, false, 'still the same day');
  assert.equal(r.checkSystem({ equity: 90, peak: 100, dayStart: 90 }, t + 86_400_000).ok, true);
});

test('a forecast grid served from its last good answer stays marked stale', async () => {
  let t = 1e12, down = false;
  const s = new Sources({ now: () => t, fetchImpl: async () => ({ ok: !down, status: down ? 404 : 200, json: async () => ({ v: 1 }), headers: { get: () => null } }) });
  await s.ensembleJson('m1', () => 'https://a.test/g', { health: 'grid', ttlMs: 60_000 });
  assert.ok(!s.health.grid.stale);
  down = true; t += 70_000;
  await s.ensembleJson('m1', () => 'https://a.test/g', { health: 'grid', ttlMs: 60_000 });
  assert.equal(s.health.grid.stale, true);
});

test('skill weights count only the bias that bias correction leaves behind', () => {
  const f = new ForecastTracker();
  const err = (mean) => Array.from({ length: 36 }, (_, i) => mean + (i % 2 ? 1 : -1)); // same scatter, different steady bias
  f.s.skill = new Proxy({}, { get: (_, k) => (String(k).split('|')[1] === 'A' ? err(2) : err(0)) });
  const w = f.skillWeights('x', ['A', 'B'], 12);
  // residual bias of A is 2 * 12/48 = 0.5 degrees → error 36/35 + 0.25 against 36/35
  const mA = 36 / 35 + 0.25, mB = 36 / 35, ref = Math.sqrt(mA * mB), a = 36 / 56;
  assert.ok(Math.abs(w.A - (a * ref / mA + 1 - a)) < 0.002, `A ${w.A}`);
  assert.ok(Math.abs(w.B - (a * ref / mB + 1 - a)) < 0.002, `B ${w.B}`);
});

test('a resting order counts against cash before a second one is placed', async () => {
  const s = settings('balanced'); s.exec.style = 'maker';
  const led = new Ledger({ bankroll: 10 });
  const ex = new Executor({ getClient: () => ({ orderbook: async () => null }), ledger: led, risk: new RiskManager(() => s), getSettings: () => s, getFeeMeta: () => ({}) });
  const cand = (ticker) => ({ ticker, event: 'E' + ticker, side: 'yes', price: 0.4, count: 8, lcb: 0.7, pSide: 0.75, family: 'weather' });
  assert.equal((await ex.submit(cand('A'))).ok, true);
  const r = await ex.submit(cand('B'));
  assert.equal(r.ok, false); assert.match(r.reason, /already waiting/);
});

test('Sprint is opt-in, keeps the Balanced edge bar, and switching away restores the small learning cap', () => {
  assert.equal(DEFAULTS.style, 'balanced');
  assert.equal(PRESETS.sprint.edge.minEdge, PRESETS.balanced.edge.minEdge);
  assert.equal(PRESETS.sprint.edge.minWinProb, PRESETS.balanced.edge.minWinProb);
  const s = settings('sprint');
  assert.equal(detectPreset(s), 'sprint'); assert.equal(s.risk.probationMaxUsd, 5);
  assert.equal(s.edge.requireGate, true);
  const e = effectiveSettings(s, 25, 1);
  near(e.risk.maxTradePct, 0.20);
  assert.ok(e.risk.maxDrawdownPct <= 0.70 + 1e-9);
  assert.ok(effectiveSettings(s, 500, 1).risk.maxTradePct <= 0.05, 'limits shrink once the account is no longer small');
  applyPreset(s, 'balanced');
  assert.equal(s.risk.probationMaxUsd, 2); assert.equal(s.risk.probationMaxOpen, 4);
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log('  ✓', n); } catch (e) { failed++; console.log('  ✗', n, '\n    ', e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
