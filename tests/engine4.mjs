// tests/engine4.mjs — tests for v4.2: the redesigned Turbo, realised-edge feedback + circuit breaker, the edge-claim cap,
// two-look confirmation, the multi-venue crypto price, and a simulation guard-rail on the sizing rules.
// Synthetic inputs only prove the machinery; they say nothing about real-market performance.
import assert from 'node:assert/strict';
import { DEFAULTS, applyPreset, migrateSettings, loadSettings, saveSettings, runnerConfig, SETTINGS_VERSION } from '../js/config.js';
import { realismByFamily, breakerTripped, realismMult, usableTrades } from '../js/realism.js';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { evaluateMarket } from '../js/edge.js';
import { feeDollars } from '../js/fees.js';
import { Sources } from '../js/sources.js';
import { predictCrypto } from '../js/models/crypto.js';
import { turboEvidence } from '../js/niche.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { mulberry32 } from '../js/util.js';
import { summarize } from '../scripts/sim-lib.mjs';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} got ${a}`);
const settings = (style = 'balanced') => { const s = structuredClone(DEFAULTS); applyPreset(s, style); return s; };

/** a closed, settled trade as the ledger records it */
let tid = 0;
const trade = ({ family = 'weather', p0 = 0.7, price = 0.6, count = 2, win = true, closedAt = 1000 + tid, reason } = {}) => {
  const cost = count * (price + 0.02), proceeds = win ? count : 0;
  return { id: 't' + tid++, family, p0, count, cost, proceeds, pnl: proceeds - cost, closedAt, reason: reason ?? (win ? 'settle:win' : 'settle:loss'), ticker: 'T' + tid, side: 'yes' };
};
/** n trades that win exactly as often as the model said (deterministic, no luck) */
const calibrated = (n, p0 = 0.7, fam = 'weather') => Array.from({ length: n }, (_, i) => trade({ family: fam, p0, win: (i + 0.5) / n < p0 }));

// ---------------------------------------------------------------- realised-edge feedback
test('realism: no trades → the prior; settled-only, un-hedged, with a model probability', () => {
  assert.equal(realismMult({}, 'weather', DEFAULTS.realism), DEFAULTS.realism.prior);
  assert.equal(realismMult({}, 'weather', { enabled: false }), 1);
  const rows = [trade(), trade({ reason: 'exit:overpriced' }), { ...trade(), basket: 'bk-1' }, trade({ family: 'arb' }), { ...trade(), p0: undefined }, { ...trade(), cost: 0 }];
  assert.equal(usableTrades(rows).length, 1);
  assert.deepEqual(realismByFamily([], DEFAULTS.realism), {});
});
test('realism: a model whose trades win as often as it said keeps ρ near 1 and is never stood down', () => {
  const m = realismByFamily(calibrated(40), DEFAULTS.realism).weather;
  assert.equal(m.n, 40); assert.ok(m.rho > 0.85 && m.rho <= DEFAULTS.realism.cap, `rho=${m.rho}`); assert.ok(Math.abs(m.z) < 1.2, `z=${m.z}`);
  assert.equal(breakerTripped(m, DEFAULTS.realism), null);
});
test('realism: an overconfident model (says 80%, wins 40%) gets ρ → small, z very negative, and is stood down once it has enough trades', () => {
  const rows = Array.from({ length: 30 }, (_, i) => trade({ p0: 0.8, price: 0.62, win: i % 5 < 2 }));
  const m = realismByFamily(rows, DEFAULTS.realism).weather;
  assert.ok(m.rho < 0.3, `rho=${m.rho}`); assert.ok(m.z < -3, `z=${m.z}`); assert.ok(m.actual < 0);
  assert.match(breakerTripped(m, DEFAULTS.realism), /standard errors worse/);
  const few = realismByFamily(rows.slice(0, 8), DEFAULTS.realism).weather;
  assert.equal(breakerTripped(few, DEFAULTS.realism), null, 'never stood down on a handful of trades');
});
test('realism: under-delivering while still making money shrinks size but does NOT stand the family down', () => {
  const rows = Array.from({ length: 40 }, (_, i) => trade({ p0: 0.85, price: 0.55, win: i % 20 < 14 })); // says 85%, wins 70% at a 55¢ price → profitable
  const m = realismByFamily(rows, DEFAULTS.realism).weather;
  assert.ok(m.actual > 0 && m.z < -1.75, `actual=${m.actual} z=${m.z}`);
  assert.equal(breakerTripped(m, DEFAULTS.realism), null); assert.ok(m.rho < 1);
});
test('realism: a stood-down family restarts on a clean slate (ignoreBefore) and only the recent window counts', () => {
  const bad = Array.from({ length: 30 }, (_, i) => trade({ p0: 0.8, price: 0.62, win: i % 5 < 2, closedAt: 100 + i }));
  const m = realismByFamily(bad, DEFAULTS.realism, { weather: 200 });
  assert.deepEqual(m, {}, 'everything before the stand-down is ignored');
  const mixed = [...bad, ...calibrated(40).map((t, i) => ({ ...t, closedAt: 500 + i }))];
  const w = realismByFamily(mixed, { ...DEFAULTS.realism, window: 40 }).weather;
  assert.equal(w.n, 40); assert.ok(w.rho > 0.8, 'old bad trades fell out of the window');
});
test('risk.size: realism shrinks the edge BEFORE Kelly — marginal bets vanish, strong ones stay, ρ=1 is unchanged, ρ>1.1 is capped', () => {
  const s = settings(); s.risk.maxTradePct = 0.5; s.risk.maxMarketPct = 0.5; s.risk.maxEventPct = 0.5; s.risk.maxClusterPct = 0.5; s.risk.maxOrderUsd = 1000; s.risk.kellyFraction = 0.5; s.risk.minOrderUsd = 0.1;
  const r = new RiskManager(() => s), snap = new Ledger({ bankroll: 100 }).snapshot(new Map(), 0);
  const mk = (price, point, margin) => ({ ticker: 'T', event: 'E', category: 'W', cluster: 'c', side: 'yes', price, fee1: 0.02, lcb: point - margin, pSide: point });
  const feeFn = (c, n) => feeDollars({ price: c.price, count: n });
  const strong = mk(0.50, 0.80, 0.05), marginal = mk(0.50, 0.58, 0.02);
  const sz = (c, rho) => r.size(c, snap, { realism: rho, feeFn: (n) => feeFn(c, n) });
  assert.equal(sz(strong, 1).count, r.size(strong, snap, { feeFn: (n) => feeFn(strong, n) }).count, 'ρ=1 is the old behaviour');
  assert.ok(sz(strong, 0.5).count > 0 && sz(strong, 0.5).count < sz(strong, 1).count, 'a strong edge is shrunk, not erased');
  assert.ok(sz(marginal, 1).count > 0); assert.equal(sz(marginal, 0.4).count, 0, 'a marginal edge no longer covers the fee at ρ=0.4');
  assert.ok(sz(marginal, 0.4).reasons.some((x) => /Kelly/.test(x)));
  assert.equal(sz(strong, 0).count, 0);
  assert.equal(sz(strong, 5).count, sz(strong, 1.1).count, 'ρ is capped at 1.1');
  for (const rho of [0.2, 0.5, 0.8, 1]) assert.ok(sz(strong, rho).count <= sz(strong, 1.1).count);
});
test('turboEvidence: proven > developing > probation > blocked/stood-down; a strong sub-niche helps, a weak one hurts', () => {
  const e = (status, k) => turboEvidence({ status, k });
  assert.equal(e('proven'), 1); assert.equal(e('blocked'), 0); assert.equal(e('stood-down'), 0);
  assert.ok(e('developing', 0.6) > e('probation') && e('developing', 0.6) < 1); assert.ok(e('developing', 0.9) > e('developing', 0.2));
  assert.ok(turboEvidence({ status: 'developing', k: 0.5 }, { status: 'strong' }) > e('developing', 0.5));
  assert.ok(turboEvidence({ status: 'developing', k: 0.5 }, { status: 'weak' }) < e('developing', 0.5));
  assert.equal(turboEvidence({ status: 'blocked' }, { status: 'strong' }), 0, 'a blocked family stays blocked');
  assert.ok(turboEvidence(undefined) > 0 && turboEvidence(undefined) < 0.5);
});

// ---------------------------------------------------------------- the edge-claim cap
test('edge cap: a model cannot claim more than maxDisagree over the market; a proven one gets more room; sane claims are untouched', () => {
  const s = settings(); s.edge.minWinProb = 0;
  const m = { bid: 0.29, ask: 0.31, askSize: 100, bidSize: 100 };
  const pred = { p: 0.95, se: 0.01 }; // wild claim vs a 30¢ market
  const a = evaluateMarket(m, pred, s, {});
  near(a.post.p, 0.30 + s.edge.maxDisagree, 1e-9); assert.equal(a.post.capped, true);
  const b = evaluateMarket(m, pred, s, {}, 20, { maxDisagree: s.edge.maxDisagreeProven });
  near(b.post.p, 0.30 + s.edge.maxDisagreeProven, 1e-9); assert.ok(b.best.evCons > a.best.evCons);
  const c = evaluateMarket(m, { p: 0.40, se: 0.02 }, s, {});
  assert.ok(!c.post.capped && c.post.p < 0.40 + 1e-9);
  assert.ok(DEFAULTS.edge.maxDisagree < DEFAULTS.edge.maxDisagreeProven);
});

// ---------------------------------------------------------------- multi-venue crypto price
function venueFetch(prices, { calls = [] } = {}) {
  const t = Date.now();
  return async (url) => {
    calls.push(url);
    const body = (o) => ({ ok: true, status: 200, json: async () => o });
    const no = { ok: false, status: 404, json: async () => ({}) };
    if (url.includes('coinbase.com') && 'coinbase' in prices) return prices.coinbase === null ? no : body({ price: String(prices.coinbase), time: new Date(t).toISOString() });
    if (url.includes('kraken.com') && 'kraken' in prices) return prices.kraken === null ? no : body({ result: { XXBTZUSD: { c: [String(prices.kraken), '1'] } } });
    if (url.includes('bitstamp.net') && 'bitstamp' in prices) return prices.bitstamp === null ? no : body({ last: String(prices.bitstamp), timestamp: String(Math.floor(t / 1000)) });
    if (url.includes('gemini.com') && 'gemini' in prices) return prices.gemini === null ? no : body({ last: String(prices.gemini), volume: { timestamp: t } });
    return no;
  };
}
test('spot: the median of several venues, an outlier venue is out-voted, and dispersion is reported', async () => {
  const src = new Sources({ fetchImpl: venueFetch({ coinbase: 100000, kraken: 100040, bitstamp: 99980, gemini: 100020 }) });
  const s = await src.spot('BTC');
  assert.equal(s.n, 4); assert.equal(s.src, 'composite'); near(s.price, 100010, 1e-6); assert.ok(s.dispersion > 0 && s.dispersion < 0.001);
  const bad = new Sources({ fetchImpl: venueFetch({ coinbase: 100000, kraken: 100040, bitstamp: 99980, gemini: 80000 }) });
  const b = await bad.spot('BTC');
  assert.equal(b.n, 3, 'the venue 20% off is dropped'); assert.ok(b.price > 99900 && b.price < 100100); assert.ok(b.dispersion < 0.001);
  const two = new Sources({ fetchImpl: venueFetch({ coinbase: 100000, kraken: 101000 }) });
  assert.ok((await two.spot('BTC')).dispersion > 0.009, 'two venues 1% apart cannot out-vote each other — dispersion exposes it');
});
test('spot: works with one venue, a venue that does not list the coin is not asked again for 10 minutes and never turns the health table red, all-down throws', async () => {
  const calls = [];
  let t = Date.now();
  const src = new Sources({ fetchImpl: venueFetch({ coinbase: 2500, bitstamp: null, gemini: null }, { calls }), now: () => t });
  const a = await src.spot('ETH');
  assert.equal(a.src, 'coinbase'); assert.equal(a.n, 1); assert.equal(a.dispersion, 0); near(a.price, 2500);
  const asked = (h) => calls.filter((u) => u.includes(h)).length;
  assert.equal(asked('bitstamp'), 1); assert.equal(asked('gemini'), 1);
  t += 5_000; await src.spot('ETH'); t += 5_000; await src.spot('ETH');
  assert.equal(asked('bitstamp'), 1, 'not asked again within 10 minutes'); assert.equal(asked('gemini'), 1);
  assert.ok(!('bitstamp' in src.health) && !('gemini' in src.health), 'optional venues stay out of the health table when they fail');
  t += 11 * 60_000; await src.spot('ETH'); assert.equal(asked('bitstamp'), 2, 'asked again after the back-off');
  await assert.rejects(new Sources({ fetchImpl: venueFetch({ coinbase: null }) }).spot('BTC'));
});
test('crypto model: refuses to trade when the venues disagree by more than 0.4%, and widens its uncertainty a little before that', async () => {
  const mk = (dispersion) => ({
    now: () => Date.now(), settings: DEFAULTS, cache: new Map(),
    sources: { spot: async () => ({ price: 100000, ts: Date.now(), src: 'composite', venues: ['coinbase', 'kraken'], dispersion }), closes: async () => Array.from({ length: 300 }, (_, i) => 100000 * (1 + 0.0004 * Math.sin(i))), impliedVol: async () => null },
  });
  const m = { closeMs: Date.now() + 3600_000, ticker: 'KXBTCD-X', title: 'Bitcoin price at 5pm', strikeType: 'greater', floor: 100000, cap: null };
  const cls = { family: 'crypto', coin: 'BTC' };
  const good = await predictCrypto({ ...m }, cls, mk(0.0005)), bad = await predictCrypto({ ...m }, cls, mk(0.01));
  assert.ok(good && bad, 'the model produced a prediction');
  assert.equal(good.tradeable, true); assert.equal(bad.tradeable, false); assert.match(bad.note, /disagree/); assert.ok(bad.se > good.se);
});

// ---------------------------------------------------------------- engine integration
async function newEngine(over = {}) {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'v42' });
  const s = demoSettings(DEFAULTS); applyPreset(s, 'balanced'); s.paperBankroll = 50; Object.assign(s, over);
  const store = new MemStore();
  const eng = new Engine({ settings: s, store, fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  return { eng, store, advance: (ms) => { t += ms; }, t: () => t, world };
}
test('confirmation: a bet needs two separate looks ≥ 10 s apart with a steady price, and any miss resets it', async () => {
  const { eng, advance } = await newEngine();
  const c = { ticker: 'X', side: 'yes', price: 0.5, status: 'ready' };
  eng.noteSeen(c); assert.equal(eng.confirmed(c), false, 'one look is not enough');
  advance(5_000); eng.noteSeen(c); assert.equal(eng.confirmed(c), false, 'a second look 5 s later is the same look');
  advance(7_000); eng.noteSeen(c); assert.equal(eng.confirmed(c), true, 'a second look 12 s after the first');
  advance(20_000); eng.noteSeen({ ...c, price: 0.58 }); assert.equal(eng.confirmed(c), false, 'the price jumped 8¢ — start again');
  advance(20_000); eng.noteSeen({ ...c, price: 0.58 }); assert.equal(eng.confirmed(c), true);
  eng.noteSeen({ ...c, status: 'watch' }); assert.equal(eng.confirmed(c), false, 'no longer tradeable → forgotten');
  eng.noteSeen({ ...c, side: 'no' }); advance(20_000); eng.noteSeen({ ...c, side: 'yes' }); assert.equal(eng.confirmed(c), false, 'the side flipped — start again');
  eng.s.exec.confirmScans = 1; assert.equal(eng.confirmed({ ticker: 'never-seen' }), true, 'can be switched off');
});
test('circuit breaker: an overconfident family is stood down, sized to zero, shown on the Edge Map, persisted, and restarts at half size', async () => {
  const { eng, store, advance } = await newEngine();
  const now = eng.now();
  for (let i = 0; i < 30; i++) eng.ledger.closed.push({ ...trade({ p0: 0.8, price: 0.62, win: i % 5 < 2, closedAt: now - 3600_000 + i * 1000 }), mode: 'paper' });
  eng.refreshLearn();
  assert.ok(eng.famPause.weather && eng.famPause.weather.until > now, 'weather stood down');
  assert.equal(eng.realismFor('weather').paused, true); assert.equal(eng.realismFor('weather').mult, 0);
  assert.equal(eng.niche.weather.status, 'stood-down'); assert.equal(eng.niche.weather.effMult, 0);
  assert.ok(eng.logs.some((l) => l.level === 'warn' && /weather model stood down/.test(l.text)));
  assert.equal(eng.realismFor('crypto').paused, false, 'other families keep trading');
  await new Promise((r) => setTimeout(r, 5));
  assert.ok((await store.get('kv', 'famPause')).weather, 'persisted');
  // a restart picks it up
  const eng2 = new Engine({ settings: eng.s, store, fetchImpl: eng.fetchImpl, now: () => eng.now(), demo: true }); await eng2.init();
  assert.equal(eng2.realismFor('weather').paused, true);
  // after the pause: back in business at half size on a clean slate
  advance(13 * 3600_000); eng.refreshLearn();
  const r = eng.realismFor('weather');
  assert.equal(r.paused, false); near(r.mult, DEFAULTS.realism.prior * 0.5, 1e-9); assert.notEqual(eng.niche.weather.status, 'stood-down');
  assert.equal(eng.realism.weather, undefined, 'the old losing trades no longer count');
  // and with the feature switched off nothing is ever stood down
  const off = await newEngine({ realism: { ...DEFAULTS.realism, enabled: false } });
  for (let i = 0; i < 30; i++) off.eng.ledger.closed.push({ ...trade({ p0: 0.8, price: 0.62, win: false, closedAt: off.eng.now() - 1000 + i }), mode: 'paper' });
  off.eng.refreshLearn(); assert.equal(off.eng.realismFor('weather').paused, false); assert.equal(off.eng.realismFor('weather').mult, 1);
});
test('engine: candidates carry the realism ratio and a Turbo evidence value, and a stood-down family is never "ready"', async () => {
  const { eng, advance } = await newEngine();
  eng.s.autoTrade = false;
  for (let i = 0; i < 6; i++) { advance(60_000); await eng.scanFull(); }
  const c = eng.cands.find((x) => x.family === 'weather');
  assert.ok(c, 'a weather candidate exists'); assert.ok(c.realism > 0 && c.realism <= DEFAULTS.realism.cap); assert.ok(c.turboEv >= 0 && c.turboEv <= 1);
  eng.famPause.weather = { until: eng.now() + 3600_000, since: 0, reason: 'test' };
  await eng.scanFull();
  const w = eng.cands.filter((x) => x.family === 'weather');
  assert.ok(w.length && w.every((x) => x.status !== 'ready' && x.count === 0 && x.reasons.some((r) => /stood down|not beaten/.test(r))), 'stood-down weather is never ready');
});

// ---------------------------------------------------------------- simulation guard-rail (a regression test on SIZING, not a profit claim)
test('sizing simulation: v4.2 Turbo keeps a $50 account near flat when the model has little or no real edge, where v4.1 lost heavily — and still grows when the edge is real', () => {
  const o = { style: 'balanced', start: 50, days: 30 };
  const lowEdge = summarize({ ...o, rules: 'v4.2', realism: 0 }, 60), quarter = summarize({ ...o, rules: 'v4.2', realism: 0.25 }, 60);
  assert.ok(lowEdge.median >= 0.9 * 50, `0% edge median ${lowEdge.median}`); assert.ok(lowEdge.pBigLoss <= 0.03, `0% edge P(lose >20%) ${lowEdge.pBigLoss}`); assert.ok(lowEdge.pKill <= 0.06, `kill ${lowEdge.pKill}`);
  assert.ok(quarter.median >= 0.93 * 50 && quarter.pBigLoss <= 0.03 && quarter.pKill <= 0.06, JSON.stringify(quarter));
  const old = summarize({ ...o, rules: 'v4.1', realism: 0 }, 60);
  assert.ok(old.pBigLoss >= 0.2 && old.median < lowEdge.median, `v4.1 should be the worse one here: old ${JSON.stringify(old)}`);
  const good = summarize({ ...o, rules: 'v4.2', realism: 1 }, 60);
  assert.ok(good.median >= 1.15 * 50 && good.mean > 50, `real edge should still compound: ${JSON.stringify(good)}`);
  const off = summarize({ ...o, rules: 'off', realism: 0.5 }, 20);
  assert.equal(off.trades, 0, 'with Turbo off and Balanced limits a $50 account cannot place a bet at all (the reason Turbo exists)');
});
test('sizing simulation: the three styles stay ordered and none ever risks more than its lot on one bet', () => {
  const res = ['safe', 'balanced', 'active'].map((style) => summarize({ style, rules: 'v4.2', realism: 1, start: 50, days: 20 }, 25));
  assert.ok(res.every((r) => r.pKill <= 0.1 && r.pBigLoss <= 0.1), JSON.stringify(res));
  assert.ok(res[0].maxDD <= res[2].maxDD + 0.03, `safe drawdown ${res[0].maxDD} vs active ${res[2].maxDD}`);
});
test('migration: v4.1 saved recycle=true into every saved settings file — it is switched off for them, but a v2 choice is respected', () => {
  const old = structuredClone(DEFAULTS); old.version = 1; old.exec.recycle = true;
  assert.equal(migrateSettings(old, 1).exec.recycle, false); assert.equal(old.version, SETTINGS_VERSION);
  const chosen = structuredClone(DEFAULTS); chosen.exec.recycle = true;
  assert.equal(migrateSettings(chosen, SETTINGS_VERSION).exec.recycle, true, 'someone who opts in under v2 keeps it');
  assert.equal(migrateSettings(structuredClone(DEFAULTS), undefined).exec.recycle, false, 'a config file with no version counts as v1');
  // through real browser-style storage
  const mem = new Map(); globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
  try {
    mem.set('kqe.settings.v1', JSON.stringify({ version: 1, style: 'active', exec: { recycle: true, maxPerCycle: 5 }, growth: { mode: 'always', threshold: 100, taper: 0.25 } }));
    const s = loadSettings(''); assert.equal(s.exec.recycle, false); assert.equal(s.style, 'active'); assert.equal(s.exec.maxPerCycle, 5); assert.equal(s.growth.mode, 'always'); assert.equal(s.version, SETTINGS_VERSION);
    s.exec.recycle = true; saveSettings(s, ''); assert.equal(loadSettings('').exec.recycle, true, 'saved under v2 → kept');
  } finally { delete globalThis.localStorage; }
  assert.equal(runnerConfig(structuredClone(DEFAULTS)).version, SETTINGS_VERSION);
});
test('defaults: the new safeguards are on, and early selling is opt-in', () => {
  assert.equal(DEFAULTS.realism.enabled, true); assert.equal(DEFAULTS.exec.recycle, false); assert.equal(DEFAULTS.exec.confirmScans, 2);
  assert.ok(DEFAULTS.realism.prior > 0 && DEFAULTS.realism.prior <= 1 && DEFAULTS.realism.cap <= 1.25 && DEFAULTS.realism.breakerZ < 0);
  assert.ok(mulberry32(1)() !== mulberry32(2)());
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 5).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
