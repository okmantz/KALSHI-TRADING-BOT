// tests/engine19.mjs — v6.3: every strategy ("bot") on the My strategies page is run end to end on its own, in Paper mode with auto-trade on:
// scan → price → size → place → settle bookkeeping. Each must finish without a scan error, without a model error in the funnel, and keep the books consistent.
// Strategies the simulated exchange has markets for must also price at least one market and be able to place a trade.
// Also: the in-app Self-test, the Backtest / Strategy Lab replay, and the Edge Map code paths run on the simulated exchange and pass.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS } from '../js/config.js';
import { runSelfTest } from '../js/selftest.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const START = Date.parse('2026-06-10T12:00:00Z');

/** model switch → the engine family names that strategy files its markets under, and whether the simulated exchange lists markets for it */
const STRATEGIES = {
  weather: { fams: ['weather'], sim: true },
  rain: { fams: ['rain'], sim: false },
  snow: { fams: ['snow'], sim: true },
  crypto: { fams: ['crypto'], sim: true },
  finance: { fams: ['finance'], sim: false },
  sports: { fams: ['sports'], sim: true },
  politics: { fams: ['politics', 'elections'], sim: true },
  elections: { fams: ['elections'], sim: false },
  economics: { fams: ['economics'], sim: false },
  culture: { fams: ['culture'], sim: false },
  techsci: { fams: ['techsci'], sim: false },
  world: { fams: ['world'], sim: false },
  calibration: { fams: ['calibration', 'other'], sim: false },
  arbitrage: { fams: [], sim: false, arb: true }, // structural baskets: no prediction, so it is judged by the baskets it finds and holds
  tickFloor: { fams: [], sim: false, tick: true }, // no prediction; buys the 99¢ side of markets bid at the 1¢ floor, only on markets that are there
};

test('the strategy list in this test is exactly the strategy switches in the settings (a new strategy cannot be added without being run here)', () => {
  assert.deepEqual(Object.keys(STRATEGIES).sort(), Object.keys(DEFAULTS.models).sort());
});

for (const [key, spec] of Object.entries(STRATEGIES)) {
  test(`strategy "${key}" runs end to end alone: no errors, books consistent${spec.sim ? ', prices markets' : ''}`, async () => {
    let t = START;
    const world = createDemoWorld({ now: () => t, seed: 'e19-' + key });
    const s = demoSettings(DEFAULTS);
    s.growth = { mode: 'off', threshold: 100, taper: 0.25 };
    s.risk.dailyLossPct = 0.9; s.risk.maxDrawdownPct = 0.9; s.autoTrade = true; s.learn.quickLearn = false;
    s.weather.ensembleModels = ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps'];
    for (const m of Object.keys(s.models)) s.models[m] = m === key;
    const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
    await eng.init(); eng.running = true;
    for (let i = 0; i < 6; i++) { t += 120_000; if (i % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
    eng.running = false;
    assert.equal(eng.scan.errors, 0, `scan errors: ${JSON.stringify(eng.getState().scan)}`);
    for (const [fam, f] of Object.entries(eng.funnel || {})) assert.equal(f.errors, 0, `model errors in ${fam}: ${f.lastError}`);
    const eq = eng.ledger.snapshot(eng.markets, eng.now()).equity;
    assert.ok(Number.isFinite(eq) && eq > 0, 'equity is a positive number: ' + eq);
    for (const p of eng.ledger.positions.values()) assert.ok(p.count > 0 && p.cost >= 0, 'position bookkeeping: ' + JSON.stringify(p));
    if (spec.sim) {
      const priced = eng.cands.filter((c) => spec.fams.includes(c.family));
      assert.ok(priced.length > 0, `${key} priced markets: families seen = ${[...new Set(eng.cands.map((c) => c.family))]}`);
      for (const c of priced) assert.ok(Number.isFinite(c.p) && c.p >= 0 && c.p <= 1 && Number.isFinite(c.evCons) && c.price > 0 && c.price < 1, 'sane candidate ' + JSON.stringify({ t: c.ticker, p: c.p, ev: c.evCons, px: c.price }));
    } else if (spec.arb) {
      assert.ok(eng.arbs.length > 0 || eng.ledger.positions.size + eng.ledger.closed.length > 0, 'the simulated exchange contains mispriced baskets, arbitrage found some');
      for (const p of [...eng.ledger.positions.values()]) assert.ok(p.cost > 0 && p.count > 0);
    } else if (spec.tick) {
      // only tick-floor bets, each at 99¢ on a market whose other side was bid at the floor, never more than two per event
      const all = [...eng.ledger.positions.values(), ...eng.ledger.closed];
      for (const p of all) assert.equal(p.family, 'tickfloor', 'only tick-floor bets: ' + JSON.stringify(p));
      for (const p of eng.ledger.positions.values()) assert.ok(Math.abs(p.cost / p.count - 0.99) < 0.005, 'bought at 99¢ plus the fee: ' + JSON.stringify(p));
      const per = {}; for (const p of eng.ledger.positions.values()) per[p.event] = (per[p.event] || 0) + 1;
      assert.ok(Object.values(per).every((n) => n <= 2), 'at most two markets per event');
    } else {
      // a strategy with no markets in the simulation must stay quiet — never invent a trade
      assert.equal(eng.ledger.positions.size + eng.ledger.closed.length, 0, `${key} has nothing to trade here but traded`);
    }
  });
}

test('with every strategy on and auto-trade enabled, practice orders are placed and filled', async () => {
  // all strategies on, auto-trade, 48 simulated minutes
  let t = START;
  const world = createDemoWorld({ now: () => t, seed: 'e19-all' });
  const s = demoSettings(DEFAULTS);
  s.growth = { mode: 'off', threshold: 100, taper: 0.25 }; s.risk.dailyLossPct = 0.9; s.risk.maxDrawdownPct = 0.9; s.autoTrade = true; s.learn.quickLearn = false;
  s.weather.ensembleModels = ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps'];
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  for (let i = 0; i < 24; i++) { t += 120_000; if (i % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
  eng.running = false;
  assert.equal(eng.scan.errors, 0);
  const traded = new Set([...eng.ledger.positions.values(), ...eng.ledger.closed].map((p) => p.family));
  assert.ok(traded.size >= 1, 'at least one strategy placed a trade: ' + [...traded]);
  assert.ok(eng.executor.journal.some((j) => j.outcome === 'filled'), 'orders were filled');
});

test('Self-test (the in-app button) passes on every check', async () => {
  const r = await runSelfTest({ minutes: 90 });
  const bad = r.results.filter((c) => !c.ok);
  assert.equal(bad.length, 0, 'failed checks: ' + JSON.stringify(bad.map((c) => `${c.group}: ${c.name} — ${c.detail}`)));
  assert.ok(r.results.length >= 25, 'ran the full set: ' + r.results.length);
  assert.equal(r.failed, 0);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
