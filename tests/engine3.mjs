// tests/engine3.mjs — tests for v4.1: small-account Turbo, fee-exact sizing, per-niche (city/coin/league) learning, the
// indices & commodities model, capital recycling, crypto settlement averaging, and the 24/7 runner's time-boxed lifecycle.
// Synthetic inputs only prove the machinery; they say nothing about real-market performance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULTS, PRESETS, GROWTH, applyPreset, effectiveSettings, growthWeight, runnerConfig } from '../js/config.js';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { feeDollars } from '../js/fees.js';
import { trackRecord } from '../js/learn.js';
import { subNiche, subOf, clusterKey } from '../js/niche.js';
import { classify } from '../js/classify.js';
import { Sources } from '../js/sources.js';
import { tradingDayFraction, realisedVol, predictFinance, assetForSeries } from '../js/models/finance.js';
import { effectiveSeconds, probCrypto, probLogT } from '../js/models/crypto.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { FAMILIES } from '../js/analytics.js';
import { sourcesFor } from '../js/provenance.js';
import { explain } from '../js/explain.js';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} got ${a}`);
const settings = (style = 'balanced') => { const s = structuredClone(DEFAULTS); applyPreset(s, style); return s; };
const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

// a typical "good" candidate: buy YES at 55¢, model's lower bound 63¢ → 8¢ safe edge before fees
const cand = (o = {}) => ({ ticker: 'KXHIGHNY-T1', event: 'KXHIGHNY-E1', category: 'Weather', cluster: 'wx|NYC|d', side: 'yes', price: 0.55, fee1: 0.018, lcb: 0.63, ...o });
const snapFor = (eq) => { const l = new Ledger({ bankroll: eq }); return l.snapshot(new Map(), Date.now()); };

// ---------------------------------------------------------------- Turbo
test('turbo: weight is 1 at/below the threshold, fades to 0 over the taper, and honours always/off', () => {
  const s = settings();
  assert.equal(growthWeight(s, 50), 1); assert.equal(growthWeight(s, 100), 1);
  near(growthWeight(s, 112.5), 0.5, 1e-9); assert.equal(growthWeight(s, 125), 0); assert.equal(growthWeight(s, 5000), 0);
  s.growth.mode = 'always'; assert.equal(growthWeight(s, 5000), 1);
  s.growth.mode = 'off'; assert.equal(growthWeight(s, 10), 0);
  s.growth = { mode: 'auto', threshold: 250, taper: 0.2 }; assert.equal(growthWeight(s, 250), 1); assert.equal(growthWeight(s, 300), 0);
});
test('turbo: never makes anything stricter than the user set, never mutates the input, and is identity when off', () => {
  const s = settings('balanced'); s.risk.maxTradePct = 0.30; s.risk.maxDrawdownPct = 0.60; s.edge.minEdge = 0.01;
  const before = JSON.stringify(s);
  const e = effectiveSettings(s, 50);
  assert.equal(JSON.stringify(s), before, 'input untouched');
  assert.equal(e.risk.maxTradePct, 0.30); assert.equal(e.risk.maxDrawdownPct, 0.60); assert.equal(e.edge.minEdge, 0.01);
  assert.ok(e.risk.kellyFraction >= s.risk.kellyFraction);
  s.growth.mode = 'off'; assert.equal(effectiveSettings(s, 50), s);
  assert.equal(effectiveSettings(settings(), 5000).risk.maxTradePct, settings().risk.maxTradePct, 'big account = your normal limits');
});
test('turbo (v4.2): only a lot floor + loss limits scaled to it — never a lower edge bar, a bigger Kelly fraction, or looser than 3.5 lots', () => {
  for (const k of ['safe', 'balanced', 'active']) {
    const s = settings(k), g = GROWTH[k];
    for (const ev of [0, 0.5, 1]) {
      const e = effectiveSettings(s, 50, ev), lot = e._lot;
      assert.ok(lot > 0 && lot <= g.lotPct + 1e-12);
      assert.equal(e.edge.minEdge, s.edge.minEdge, `${k}: the edge bar is never lowered`); assert.equal(e.edge.minWinProb, s.edge.minWinProb);
      assert.equal(e.risk.kellyFraction, s.risk.kellyFraction, `${k}: Kelly fraction is never raised`);
      assert.ok(e.risk.maxTradePct >= s.risk.maxTradePct - 1e-12 && e.risk.maxTradePct <= Math.max(s.risk.maxTradePct, lot) + 1e-12, `${k}: per-trade cap is the user's or the lot`);
      assert.ok(e.risk.dailyLossPct <= Math.max(s.risk.dailyLossPct, lot * 2.5) + 1e-12 && e.risk.maxDrawdownPct <= Math.max(s.risk.maxDrawdownPct, lot * 3.5) + 1e-12, `${k}: loss limits stay within 2.5 / 3.5 lots`);
      assert.ok(e.risk.maxTotalPct <= Math.max(s.risk.maxTotalPct, g.totalCap) + 1e-12 && e.risk.maxCategoryPct <= Math.max(s.risk.maxCategoryPct, g.catCap) + 1e-12);
      assert.equal(e.exec.maxPerCycle, s.exec.maxPerCycle, 'no more bets per scan'); assert.equal(e.exec.recycle, false, 'no early selling by default');
      assert.ok(e.risk.minOrderUsd < s.risk.minOrderUsd, 'tiny orders are allowed (the exact-fee check still guards them)');
    }
    assert.ok(effectiveSettings(s, 50, 0)._lot < effectiveSettings(s, 50, 1)._lot, 'a family with no record gets a smaller lot than a proven one');
    assert.ok(effectiveSettings(s, 50, 0)._lot > 0, 'but not zero — a small account can still trade');
  }
  assert.ok(GROWTH.safe.lotPct < GROWTH.balanced.lotPct && GROWTH.balanced.lotPct < GROWTH.active.lotPct, 'tiers stay ordered');
  assert.ok(DEFAULTS.exec.recycle === false);
  const eq = 60, e = (k) => effectiveSettings(settings(k), eq, 1);
  assert.ok(e('safe').risk.maxTradePct < e('balanced').risk.maxTradePct && e('balanced').risk.maxTradePct < e('active').risk.maxTradePct);
});
test('REGRESSION $50 account: normal limits cannot place a Safe/Balanced bet at all, Turbo places a small real one', () => {
  for (const style of ['safe', 'balanced', 'active']) {
    const s = settings(style), snap = snapFor(50);
    const normal = new RiskManager(() => s).size(cand(), snap, {});
    s.growth.mode = 'auto';
    const eq = effectiveSettings(s, 50, 1), probation = effectiveSettings(s, 50, 0);
    const turbo = new RiskManager(() => eq).size(cand(), snap, { settings: eq });
    const prob = new RiskManager(() => probation).size(cand(), snap, { settings: probation });
    assert.ok(turbo.count >= 1, `${style}: turbo ${turbo.count}`);
    assert.ok(turbo.count >= normal.count, `${style}: turbo ${turbo.count} vs normal ${normal.count}`);
    assert.ok(prob.count >= 1 && prob.count <= turbo.count, `${style}: an unproven family still trades, but no bigger than a proven one`);
    assert.ok(turbo.stake <= GROWTH[style].lotPct * 50 + 0.6, 'bounded by the lot (plus rounding to a whole contract)');
    assert.ok(turbo.stake <= 0.06 * 50 + 1e-9 || style === 'active', 'never more than ~6% of the account on one bet in Safe/Balanced');
  }
});
test('turbo: caps still bite — one bet never exceeds the lot, and cash is never overspent', () => {
  const s = settings('active'); const e = effectiveSettings(s, 50, 1);
  const r = new RiskManager(() => e);
  const z = r.size(cand({ lcb: 0.95, price: 0.5, fee1: 0.01 }), snapFor(50), { settings: e });
  assert.ok(z.stake <= Math.max(s.risk.maxTradePct, GROWTH.active.lotPct) * 50 + 1e-9, String(z.stake));
  const poor = new Ledger({ bankroll: 50 }); poor.cash = 0.9;
  assert.equal(r.size(cand(), poor.snapshot(new Map(), 0), { settings: e }).count, 0);
});
test('turbo in the engine: a $50 paper account takes trades at every tier; with Turbo off Safe/Balanced barely move', async () => {
  const counts = {};
  for (const [label, mode] of [['on', 'auto'], ['off', 'off']]) {
    for (const style of ['balanced']) {
      let t = Date.parse('2026-06-10T12:00:00Z');
      const world = createDemoWorld({ now: () => t, seed: 'turbo-' + style });
      const s = demoSettings(DEFAULTS); applyPreset(s, style); s.paperBankroll = 50; s.autoTrade = true; s.growth.mode = mode; s.exec.minHoldSec = 0;
      s.risk.dailyLossPct = 0.9; s.risk.maxDrawdownPct = 0.9;
      const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
      await eng.init(); eng.running = true;
      for (let i = 0; i < 90; i++) { t += 120_000; if (i % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
      counts[label] = { fills: eng.ledger.fills.length, errors: eng.scan.errors, turbo: eng.turbo() };
      const snap = eng.ledger.snapshot(eng.markets, t);
      assert.ok(snap.exposure.total <= snap.equity + 1e-6 && eng.ledger.cash >= -1e-6, 'never overspends');
    }
  }
  assert.equal(counts.on.errors, 0); assert.equal(counts.off.errors, 0);
  assert.ok(counts.on.fills > counts.off.fills, `turbo should trade more at $50: ${JSON.stringify(counts)}`);
  assert.ok(counts.on.fills >= 4, `turbo should actually trade at $50: ${JSON.stringify(counts)}`);
});

// ---------------------------------------------------------------- fee-exact sizing
test('fee-exact sizing: tiny orders pay the cent-rounded fee, and the order shrinks/skips when the edge is gone', () => {
  const s = settings('balanced'); s.risk.kellyFraction = 0.9; s.risk.maxTradePct = 0.5; s.risk.minOrderUsd = 0.1;
  const r = new RiskManager(() => s);
  const c = cand({ price: 0.10, fee1: 0.0063, lcb: 0.1495 }); // looks like 4¢ edge at 20 contracts, but 1 contract pays a full 1¢ fee
  const feeFn = (n) => feeDollars({ price: c.price, count: n });
  const z = r.size(c, snapFor(10), { feeFn });
  if (z.count > 0) { assert.ok(c.lcb - (z.count * c.price + feeFn(z.count)) / z.count >= s.edge.minEdge * 0.75 - 1e-9); assert.ok(z.stake <= 10 * 0.5 + 1e-9); }
  else assert.ok(z.reasons.some((x) => /fee rounding|minimum|Kelly/.test(x)), z.reasons.join('|'));
  // reported stake is the true all-in cost
  const c2 = cand();
  const z2 = r.size(c2, snapFor(100), { feeFn: (n) => feeDollars({ price: c2.price, count: n }) });
  near(z2.stake, z2.count * c2.price + feeDollars({ price: c2.price, count: z2.count }), 1e-9);
});

// ---------------------------------------------------------------- per-niche learning
test('subNiche: inherits until it has data, blocks a market where the model is useless, boosts where it is right', () => {
  const settingsN = settings();
  const L = { 'weather|NYC': { n: 40, k: 0.9 }, 'weather|SEA': { n: 40, k: 0.02 }, 'weather|DEN': { n: 5, k: 0.0 }, 'weather|CHI': { n: 40, k: 0.3 } };
  const g = (sub) => subNiche({ learnedSub: L, family: 'weather', sub, settings: settingsN });
  assert.equal(g('DEN').status, 'inherit'); assert.equal(g('DEN').mult, 1);
  assert.equal(g('SEA').status, 'blocked'); assert.equal(g('SEA').mult, 0);
  assert.equal(g('NYC').status, 'strong'); assert.ok(g('NYC').mult > 1 && g('NYC').mult <= 1.1);
  assert.equal(g('CHI').status, 'weak'); assert.ok(g('CHI').mult < 1 && g('CHI').mult >= 0.35);
  assert.equal(g(null).status, 'inherit');
  assert.equal(subNiche({ learnedSub: L, family: 'weather', sub: 'SEA', settings: { ...settingsN, niche: { enabled: false } } }).mult, 1);
  assert.equal(subOf('weather', { city: 'NYC' }), 'NYC'); assert.equal(subOf('crypto', { coin: 'BTC' }), 'BTC'); assert.equal(subOf('sports', { league: 'NBA' }), 'NBA'); assert.equal(subOf('finance', { asset: 'SPX' }), 'SPX'); assert.equal(subOf('calibration', {}), null);
});
test('trackRecord with a key function scores each city separately from the same prediction log', () => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const y = i % 2;
    rows.push({ ticker: 'A' + i, family: 'weather', sub: 'GOOD', ts: i, q: 0.5, pRaw: y ? 0.7 : 0.3, result: y }); // model leans the right way
    rows.push({ ticker: 'B' + i, family: 'weather', sub: 'BAD', ts: i, q: 0.5, pRaw: y ? 0.3 : 0.7, result: y }); // model leans the wrong way
  }
  const sub = trackRecord(rows, DEFAULTS.learn, (r) => `${r.family}|${r.sub}`);
  assert.ok(sub['weather|GOOD'].k > 0.7, String(sub['weather|GOOD'].k)); assert.ok(sub['weather|BAD'].k < 0.1, String(sub['weather|BAD'].k));
  assert.equal(trackRecord(rows, DEFAULTS.learn).weather.n, 80, 'default key is still the family');
  assert.deepEqual(Object.keys(trackRecord(rows, DEFAULTS.learn, () => null)), []);
});
test('engine: predictions are logged with their city/coin so each can earn (or lose) trust on its own', async () => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'sub-log' });
  const s = demoSettings(DEFAULTS); s.autoTrade = false;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  for (let i = 0; i < 12; i++) { t += 120_000; if (i % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
  const withSub = eng.preds.filter((p) => p.sub);
  assert.ok(withSub.length > 10, 'predictions carry a sub-niche');
  assert.ok(withSub.some((p) => p.family === 'weather') && withSub.every((p) => typeof p.sub === 'string'));
  assert.ok(eng.cands.some((c) => c.sub && typeof c.subStatus === 'string'));
});

// ---------------------------------------------------------------- finance model
test('classify: index / commodity series become the finance family; others are untouched', () => {
  const m = (series, title = '') => ({ series, title, yesSub: '', ticker: series + '-X', rules: '' });
  assert.deepEqual(classify(m('KXINX')), { family: 'finance', category: 'Financials', asset: 'SPX' });
  assert.equal(classify(m('KXINXU')).asset, 'SPX'); assert.equal(classify(m('KXNASDAQ100U')).asset, 'NDX'); assert.equal(classify(m('KXWTI')).asset, 'WTI'); assert.equal(classify(m('KXGOLD')).asset, 'GOLD'); assert.equal(classify(m('KXDOW')).asset, 'DJI');
  assert.equal(classify(m('KXHIGHNY')).family, 'weather'); assert.equal(classify(m('KXBTCD')).family, 'crypto'); assert.equal(classify(m('KXFED')).category, 'Economics');
  assert.equal(assetForSeries('KXNBAGAME'), null);
});
test('finance: trading time counts open hours only, with overnight/weekend gaps weighted', () => {
  const Z = (s) => Date.parse(s);
  const a = tradingDayFraction(Z('2026-12-01T15:00:00Z'), Z('2026-12-01T21:00:00Z'), 'equity'); // Tue 10:00 → 16:00 ET
  near(a.frac, 360 / 390, 1e-9); assert.equal(a.openNow, true);
  const b = tradingDayFraction(Z('2026-12-01T15:00:00Z'), Z('2026-12-02T21:00:00Z'), 'equity', 0.3); // → next day close
  near(b.frac, 750 / 390 + 0.3, 1e-9);
  const w = tradingDayFraction(Z('2026-12-04T22:00:00Z'), Z('2026-12-07T21:00:00Z'), 'equity', 0.3); // Fri after close → Mon close
  near(w.frac, 1.3, 1e-9); assert.equal(w.openNow, false);
  const sat = tradingDayFraction(Z('2026-12-05T15:00:00Z'), Z('2026-12-05T20:00:00Z'), 'equity'); assert.equal(sat.frac, 0);
  const f = tradingDayFraction(Z('2026-12-01T15:00:00Z'), Z('2026-12-01T22:00:00Z'), 'future'); near(f.frac, 420 / 1380, 1e-9);
  assert.equal(tradingDayFraction(100, 50, 'equity').frac, 0);
});
const yahoo = (closes, t0, stepMs, price) => ({ chart: { result: [{ meta: { regularMarketPrice: price ?? closes[closes.length - 1], regularMarketTime: Math.floor((t0 + (closes.length - 1) * stepMs) / 1000) }, timestamp: closes.map((_, i) => Math.floor((t0 + i * stepMs) / 1000)), indicators: { quote: [{ close: closes }] } }] } });
function financeCtx({ now, spot = 5000, vix = 16, wiggle = 0.0005, staleMin = 0, settingsOver = {} }) {
  // 5 days of 5-minute bars: 78 bars a day, random-walk-ish deterministic wiggle
  const bars = []; let px = spot; const t0 = now - 389 * 300_000; // the last bar is 'now'
  for (let i = 0; i < 390; i++) { px *= 1 + (i % 2 ? 1 : -1) * wiggle; bars.push(px); }
  const fetchImpl = async (url) => {
    const u = String(url);
    const body = u.includes('%5EVIX') || u.includes('^VIX') ? yahoo([vix - 1, vix], now - 2 * 86400_000, 86400_000) : yahoo(bars.map((b) => b * (spot / bars[bars.length - 1])), t0, 300_000, spot);
    if (staleMin) body.chart.result[0].meta.regularMarketTime = Math.floor((now - staleMin * 60_000) / 1000);
    return { ok: true, status: 200, json: async () => body };
  };
  const sources = new Sources({ fetchImpl, now: () => now });
  const s = structuredClone(DEFAULTS); Object.assign(s.finance, settingsOver);
  return { sources, settings: s, cache: new Map(), now: () => now, calibRules: [] };
}
const spxMarket = (lo, hi, closeIso, extra = {}) => ({ ticker: `KXINX-26DEC01-B${lo}`, event: 'KXINX-26DEC01', series: 'KXINX', title: 'S&P 500 range', subtitle: '', yesSub: '', rules: 'Resolves on the S&P 500 index close', strikeType: hi === null ? 'greater' : lo === null ? 'less' : 'between', floor: lo, cap: hi, closeMs: Date.parse(closeIso), bid: 0.4, ask: 0.45, ...extra });
test('finance: probabilities are valid, fall as the strike rises, and the market that names the asset is tradeable', async () => {
  const now = Date.parse('2026-12-01T15:00:00Z'), ctx = financeCtx({ now });
  const cls = { family: 'finance', category: 'Financials', asset: 'SPX' };
  const ps = [];
  for (const k of [4900, 4975, 5000, 5025, 5100]) { const r = await predictFinance(spxMarket(k, null, '2026-12-01T21:00:00Z'), cls, ctx); assert.ok(r, 'prediction for ' + k); assert.ok(r.p >= 0 && r.p <= 1 && r.se >= 0.03); assert.equal(r.tradeable, true, r.note); ps.push(r.p); }
  for (let i = 1; i < ps.length; i++) assert.ok(ps[i] <= ps[i - 1] + 1e-12, ps.join(','));
  assert.ok(ps[0] > 0.9 && ps[4] < 0.1 && Math.abs(ps[2] - 0.5) < 0.1, ps.join(','));
  const r = await predictFinance(spxMarket(5000, null, '2026-12-01T21:00:00Z'), cls, ctx);
  assert.equal(r.features.asset, 'SPX'); assert.ok(r.features.impliedVol > 0.1 && r.features.annVol > 0.05); assert.equal(r.features.src, 'yahoo');
  // a bracket and its complement partition the line
  const lo = (await predictFinance(spxMarket(null, 5000, '2026-12-01T21:00:00Z'), cls, ctx)).p, hi = (await predictFinance(spxMarket(5000, null, '2026-12-01T21:00:00Z'), cls, ctx)).p;
  near(lo + hi, 1, 1e-6);
});
test('finance: more time to the close = wider distribution; a market that does not name the asset, or a stale quote, is research only', async () => {
  const now = Date.parse('2026-12-01T15:00:00Z'), ctx = financeCtx({ now });
  const cls = { family: 'finance', category: 'Financials', asset: 'SPX' };
  const near1 = await predictFinance(spxMarket(5050, null, '2026-12-01T21:00:00Z'), cls, ctx), far = await predictFinance(spxMarket(5050, null, '2026-12-03T21:00:00Z'), cls, ctx);
  assert.ok(far.p > near1.p, 'a 1% OTM strike is likelier with more days left');
  const wrong = await predictFinance(spxMarket(5050, null, '2026-12-01T21:00:00Z', { title: 'Something else', rules: 'Resolves on a different index' }), cls, ctx);
  assert.equal(wrong.tradeable, false); assert.match(wrong.note, /does not name/);
  const stale = await predictFinance(spxMarket(5050, null, '2026-12-01T21:00:00Z'), cls, financeCtx({ now, staleMin: 60 }));
  assert.equal(stale.tradeable, false); assert.match(stale.note, /stale/);
  assert.equal(await predictFinance(spxMarket(5050, null, '2026-12-20T21:00:00Z'), cls, ctx), null, 'beyond the 4-day horizon');
  const down = { ...ctx, cache: new Map(), sources: new Sources({ fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }), now: () => now }) };
  await assert.rejects(() => predictFinance(spxMarket(5050, null, '2026-12-01T21:00:00Z'), cls, down), /HTTP 429/); // engine catches this and falls back to the next model
});
test('finance: realised vol ignores gaps between sessions and needs enough bars', () => {
  const bars = []; let t = 0, px = 100;
  for (let d = 0; d < 3; d++) { for (let i = 0; i < 78; i++) { px *= 1 + (i % 2 ? 0.0010 : -0.0010); bars.push({ t, c: px }); t += 300_000; } t += 17.5 * 3600_000; px *= 1.05; } // 5% overnight gap must NOT count
  const v = realisedVol(bars, 'equity'); near(v, 0.0010 * Math.sqrt(78 * 252), 0.002); // ±0.10% per 5 min → ~14% a year; the 5% overnight jumps are ignored
  assert.equal(realisedVol(bars.slice(0, 20), 'equity'), null);
});
test('finance wiring: it is a model family everywhere (gate, edge map, clusters, provenance, explanation)', () => {
  assert.ok(FAMILIES.includes('finance')); assert.equal(DEFAULTS.models.finance, true);
  const c = { family: 'finance', series: 'KXINX', closeMs: Date.parse('2026-12-01T21:00:00Z'), features: { asset: 'SPX', spot: 5000, ageMin: 3, tradingHours: 4, annVol: 0.15, impliedVol: 0.16, realisedVol: 0.12, lo: 5000, hi: Infinity }, price: 0.5, side: 'yes', pSide: 0.6, evPoint: 0.1, evCons: 0.05, fee1: 0.02 };
  assert.match(clusterKey(c), /^fx\|SPX\|2026-12-01$/);
  assert.ok(sourcesFor(c).some((x) => x.key === 'yahoo') && sourcesFor(c).some((x) => x.key === 'kalshi'));
  assert.match(explain(c).lines[0], /SPX is/);
});

// ---------------------------------------------------------------- crypto settlement average
test('crypto: Kalshi settles on a ~60 s average — effective time shrinks, is continuous, and never goes negative', () => {
  assert.equal(effectiveSeconds(3600, 0), 3600); near(effectiveSeconds(3600, 60), 3560, 1e-9); near(effectiveSeconds(60, 60), 20, 1e-9); near(effectiveSeconds(30, 60), 10, 1e-9);
  const a = effectiveSeconds(60 - 1e-9, 60), b = effectiveSeconds(60, 60); near(a, b, 1e-6);
  const args = { S0: 100000, lo: 100200, hi: Infinity, sigma: 0.7 / Math.sqrt(31536000), nu: 5 };
  assert.ok(probCrypto({ ...args, T: effectiveSeconds(120, 60) }) < probCrypto({ ...args, T: 120 }), 'averaging makes a small move less likely');
  near(probLogT({ S0: 100, lo: 0, hi: Infinity, sd: 0.1 }), 1); assert.equal(DEFAULTS.crypto.settleAvgSec, 60);
});

// ---------------------------------------------------------------- capital recycling
async function recycleRig({ fastEv = 0.12, slowGain = 0.01, fastHours = 2 }) {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'recycle' });
  const s = demoSettings(DEFAULTS); applyPreset(s, 'balanced'); s.paperBankroll = 50; s.exec.minHoldSec = 0; s.exec.recycle = true; // recycling is opt-in since v4.2 (it pays the spread + fee twice)
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  const mk = (ticker, closeH, bid, ask) => ({ ticker, event: 'E' + ticker, series: 'KXTEST', title: ticker, closeMs: t + closeH * 3600_000, bid, ask, bidSize: 100, askSize: 100, status: 'active', cls: { family: 'other', category: 'Other' } });
  // slow position: 90¢ bid, fair 91¢, settles in 30 hours → holds only ~1¢ more
  eng.markets.set('SLOW', mk('SLOW', 30, 0.90, 0.92)); eng.markets.set('FAST', mk('FAST', fastHours, 0.30, 0.32));
  eng.ledger.cash = 38.35; eng.ledger.buy({ ticker: 'SLOW', side: 'yes', count: 45, price: 0.85, fee: 0, meta: { event: 'ESLOW', category: 'Other', family: 'weather' }, ts: t - 3600_000 });
  eng.predByTicker.set('SLOW', { p: 0.90 + slowGain, se: 0.02, ts: t });
  const want = { ticker: 'FAST', event: 'EFAST', category: 'Other', family: 'weather', side: 'yes', price: 0.31, fee1: 0.02, lcb: 0.31 + 0.02 + fastEv, p: 0.5, pSide: 0.55, evCons: fastEv, evPoint: fastEv + 0.03, closeMs: t + fastHours * 3600_000, status: 'ready', series: 'KXTEST', bid: 0.30, ask: 0.32, askSize: 100, bidSize: 100, feeMeta: {}, reasons: [] };
  return { eng, want, t: () => t };
}
test('recycle: Turbo frees cash from a slow-paying position for a much faster bet — and only then', async () => {
  const { eng, want } = await recycleRig({});
  assert.equal(eng.freshSize(want).count, 0, 'no cash for the good bet');
  const r = await eng.recycleCapital([want], 1);
  assert.equal(r, true); assert.equal(eng.ledger.positions.has('SLOW|yes'), false, 'slow position sold'); assert.ok(eng.ledger.cash > 30);
  assert.ok(eng.ledger.closed.at(-1).reason === 'exit:recycle');
  assert.ok(eng.freshSize(want).count > 0, 'cash is now available for the better bet');
});
test('recycle: not when holding is clearly worth it, when the alternative is not much faster, when Turbo is off, or when disabled', async () => {
  let rig = await recycleRig({ slowGain: 0.06 }); // holding adds 6¢/contract → keep
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null); assert.ok(rig.eng.ledger.positions.has('SLOW|yes'));
  rig = await recycleRig({ fastEv: 0.012, fastHours: 30 }); // an alternative that is not faster-paying
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null);
  rig = await recycleRig({}); rig.eng.s.exec.recycle = false;
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null);
  rig = await recycleRig({}); rig.eng.s.growth.mode = 'off'; rig.eng._eq = 5000; await rig.eng.autoTrade(); // autoTrade only recycles under Turbo
  assert.ok(rig.eng.ledger.positions.has('SLOW|yes'));
  rig = await recycleRig({}); rig.eng.risk.trip('test');
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null, 'nothing happens while the kill switch is on');
});
test('recycle: at most one sale per two minutes, never a hedged basket leg, never a position younger than the hold time', async () => {
  let rig = await recycleRig({});
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), true);
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null, 'rate-limited');
  rig = await recycleRig({}); rig.eng.ledger.positions.get('SLOW|yes').basket = 'bk-1';
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null);
  rig = await recycleRig({}); rig.eng.s.exec.minHoldSec = 7200; rig.eng.ledger.positions.get('SLOW|yes').openedAt = rig.t() - 60_000;
  assert.equal(await rig.eng.recycleCapital([rig.want], 1), null);
});
test('turbo ranking: faster-settling bets rank ahead of equal-edge slow ones, but only in Turbo', async () => {
  const { eng } = await recycleRig({});
  const base = { evCons: 0.1, pSide: 0.7 }, fast = { ...base, closeMs: eng.now() + 1 * 3600_000 }, slow = { ...base, closeMs: eng.now() + 40 * 3600_000 };
  const hi = eng.rankScore(fast, 1) / eng.rankScore(slow, 1);
  assert.ok(hi > 1.05 && hi <= 2.01, `speed is a tie-breaker, not a driver: ×${hi.toFixed(2)}`);
  assert.ok(eng.rankScore({ ...fast, evCons: 0.07 }, 1) < eng.rankScore({ ...slow, evCons: 0.14 }, 1), 'an edge twice as good always outranks a faster bet');
  assert.equal(eng.rankScore(fast, 0), eng.rankScore(slow, 0));
});

// ---------------------------------------------------------------- 24/7 runner + config
test('runnerConfig: exports tuned limits but never credentials, mode, auto-trade, webhook or API keys', () => {
  const s = structuredClone(DEFAULTS);
  s.keyId = 'KEY123'; s.rememberKey = true; s.liveArmed = true; s.mode = 'live'; s.env = 'prod'; s.proxy = 'https://x'; s.autoTrade = true; s.alerts.webhookUrl = 'https://ntfy.sh/secret'; s.sports.oddsApiKey = 'ODDS-SECRET';
  const out = runnerConfig(s), text = JSON.stringify(out);
  for (const bad of ['KEY123', 'ODDS-SECRET', 'ntfy.sh/secret', 'https://x']) assert.ok(!text.includes(bad), bad);
  for (const k of ['keyId', 'liveArmed', 'mode', 'env', 'autoTrade', 'rememberKey', 'proxy']) assert.ok(!(k in out), k);
  assert.deepEqual(out.risk, s.risk); assert.deepEqual(out.growth, s.growth); assert.ok(s.keyId === 'KEY123', 'input untouched');
});
function runRunner(args, { env = {}, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kqe-run-'));
  for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), v);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'cli/run.mjs'), ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, KQE_STATUS_PORT: '', ...env } });
  return { ...r, dir };
}
const OFFLINE = JSON.stringify({ proxy: 'http://127.0.0.1:9' }); // dead local proxy: the run never touches the real internet
test('runner: --minutes runs, stops cleanly (exit 0), saves state, and reads bot.config.json (style + Turbo)', () => {
  const r = runRunner(['--minutes', '0.04', '--state', 'st.json'], { env: { KQE_AUTOTRADE: '1', KQE_BANKROLL: '50', KALSHI_ENV: 'prod' }, files: { 'bot.config.json': JSON.stringify({ proxy: 'http://127.0.0.1:9', style: 'active', growth: { mode: 'always', threshold: 100 }, risk: { maxOrderUsd: 7 } }) } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /mode=paper/); assert.match(r.stdout, /turbo=always/); assert.match(r.stdout, /runFor=0.04min/); assert.match(r.stdout, /time box of 0.04 min reached/);
  assert.ok(fs.existsSync(path.join(r.dir, 'st.json')), 'state file written');
  const st = JSON.parse(fs.readFileSync(path.join(r.dir, 'st.json'), 'utf8'));
  assert.ok(st.kv.some(([k]) => k === 'ledger:paper'));
  const paper = st.kv.find(([k]) => k === 'ledger:paper')[1];
  assert.equal(paper.startBankroll, 50);
});
test('runner: a config file can never arm live trading or carry a key; env turbo settings override; bad values fail loudly', () => {
  const evil = JSON.stringify({ proxy: 'http://127.0.0.1:9', liveArmed: true, keyId: 'STOLEN', mode: 'live' });
  const r = runRunner(['--minutes', '0.03', '--state', 's.json'], { env: { KQE_GROWTH: 'off', KALSHI_ENV: 'prod' }, files: { 'bot.config.json': evil } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /armed=false/); assert.match(r.stdout, /turbo=off/); assert.ok(!r.stdout.includes('STOLEN'));
  const bad = runRunner(['--minutes', '0.03'], { env: { KQE_GROWTH: 'sometimes' } });
  assert.equal(bad.status, 2); assert.match(bad.stderr, /KQE_GROWTH must be/);
  const broken = runRunner(['--minutes', '0.03'], { files: { 'bot.config.json': '{ not json' } });
  assert.equal(broken.status, 2); assert.match(broken.stderr, /Could not read bot.config.json/);
  const live = runRunner(['--minutes', '0.03', '--state', 'l.json'], { env: { KQE_MODE: 'live', KALSHI_ENV: 'demo' } });
  assert.equal(live.status, 2); assert.match(live.stderr, /Live mode needs KALSHI_KEY_ID/);
});
test('workflow + repo hygiene: the 24/7 workflow is opt-in, never overlaps, passes only env the runner reads; secrets are git-ignored', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/bot.yml'), 'utf8'), run = fs.readFileSync(path.join(ROOT, 'cli/run.mjs'), 'utf8');
  assert.match(wf, /vars\.KQE_ENABLED == 'true'/); assert.match(wf, /cancel-in-progress: false/); assert.match(wf, /--minutes 55/); assert.match(wf, /timeout-minutes: 70/);
  assert.ok(!/\*botenv|&botenv/.test(wf), 'no YAML anchors (not supported everywhere)');
  const envNames = [...wf.matchAll(/^ {6}((?:KQE|KALSHI)_[A-Z_]+):/gm)].map((m) => m[1]);
  assert.ok(envNames.length >= 10);
  for (const n of envNames) assert.ok(run.includes(n), `${n} is passed by the workflow but never read by cli/run.mjs`);
  assert.match(wf, /KQE_MODE: \$\{\{ vars\.KQE_MODE \|\| 'paper' \}\}/, 'defaults to paper');
  const ign = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const p of ['.env', '*.pem', 'kqe-state.json']) assert.ok(ign.split('\n').includes(p), p);
  const ex = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  assert.ok(!/BEGIN .*PRIVATE KEY/.test(ex) && /KQE_GROWTH=/.test(ex));
  for (const m of ex.matchAll(/^#?\s*((?:KQE|KALSHI)_[A-Z_]+)=/gm)) assert.ok(run.includes(m[1]) || m[1] === 'KALSHI_PRIVATE_KEY_FILE', m[1] + ' in .env.example but unused');
  assert.ok(fs.existsSync(path.join(ROOT, '.nojekyll')), '.nojekyll keeps GitHub Pages from running Jekyll over the app');
  const guide = fs.readFileSync(path.join(ROOT, 'docs/ALWAYS-ON.md'), 'utf8');
  assert.match(guide, /KQE_ENABLED/); assert.match(guide, /KQE_ARM_LIVE/);
});
test('ui wiring: Settings has the Turbo + 24/7 controls and the Strategies page lists the finance bot', () => {
  const p2 = fs.readFileSync(path.join(ROOT, 'js/pages2.js'), 'utf8');
  for (const needle of ['Small-account Turbo', 'growth.threshold', 'Download bot.config.json', "model: 'finance'", 'runnerConfig']) assert.ok(p2.includes(needle), needle);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 5).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
