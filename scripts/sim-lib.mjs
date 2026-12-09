// scripts/sim-lib.mjs — the bankroll simulator behind `npm run sizing-sim` and tests/engine4.mjs.
//
// It drives the REAL risk manager (js/risk.js), the REAL Turbo overlay (js/config.js) and the REAL realised-edge feedback
// (js/realism.js) with a stream of synthetic bets. It is a stress test of SIZING, not a forecast of profit: each bet's true win chance is
// set to a share of the edge the model claims — 100% (the model is right), 50%, 25%, or 0% (no edge at all: "what if my model is worthless").
// Bets are independent here, so real losses that cluster (one city's weather) will be rougher than shown.
//
// Three rule sets can be compared on identical bet streams:
//   off     Turbo off — the preset's normal limits
//   v4.1    the old Turbo (kept below, verbatim in behaviour): bigger lots, lower edge bar, wider loss limits, no realised-edge feedback
//   v4.2    the current Turbo: lot floor scaled by evidence + realised-edge feedback + family circuit breaker
// All three get the same Edge-Map style evidence ramp: 40% size while a family is on probation (first 3 days), 75% afterwards.
import { DEFAULTS, applyPreset, effectiveSettings } from '../js/config.js';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { feeDollars } from '../js/fees.js';
import { realismByFamily, breakerTripped, realismMult } from '../js/realism.js';
import { turboEvidence } from '../js/niche.js';
import { mulberry32 } from '../js/util.js';

/** the v4.1 Turbo, kept only so the two can be compared on the same bets */
const LEGACY_GROWTH = {
  safe: { risk: { kellyFraction: 0.20, maxTradePct: 0.08, maxMarketPct: 0.10, maxEventPct: 0.12, maxClusterPct: 0.10, maxCategoryPct: 0.40, maxTotalPct: 0.55, dailyLossPct: 0.12, maxDrawdownPct: 0.30, maxDailyDeployPct: 1.5 }, low: { minOrderUsd: 0.25 }, edge: { minEdge: 0.045 } },
  balanced: { risk: { kellyFraction: 0.25, maxTradePct: 0.10, maxMarketPct: 0.12, maxEventPct: 0.15, maxClusterPct: 0.12, maxCategoryPct: 0.55, maxTotalPct: 0.70, dailyLossPct: 0.14, maxDrawdownPct: 0.35, maxDailyDeployPct: 2.5 }, low: { minOrderUsd: 0.25 }, edge: { minEdge: 0.035 } },
  active: { risk: { kellyFraction: 0.33, maxTradePct: 0.12, maxMarketPct: 0.14, maxEventPct: 0.18, maxClusterPct: 0.14, maxCategoryPct: 0.70, maxTotalPct: 0.90, dailyLossPct: 0.16, maxDrawdownPct: 0.40, maxDailyDeployPct: 4 }, low: { minOrderUsd: 0.25 }, edge: { minEdge: 0.025 } },
};
function legacyEffective(s, equity) {
  const T = 100, hi = T * 1.25;
  const w = equity <= T ? 1 : equity >= hi ? 0 : (hi - equity) / (hi - T);
  if (w <= 0) return s;
  const G = LEGACY_GROWTH[s.style] || LEGACY_GROWTH.balanced;
  const blend = (b, t, pick) => b + w * (pick(b, t) - b);
  const out = { ...s, risk: { ...s.risk }, edge: { ...s.edge } };
  for (const [k, v] of Object.entries(G.risk)) out.risk[k] = blend(s.risk[k], v, Math.max);
  for (const [k, v] of Object.entries(G.low)) out.risk[k] = blend(s.risk[k], v, Math.min);
  for (const [k, v] of Object.entries(G.edge)) out.edge[k] = blend(s.edge[k], v, Math.min);
  return out;
}

export const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : NaN; };
export const percentile = (a, q) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.min(b.length - 1, Math.floor(q * b.length))] : NaN; };

/** one bankroll path. rules: 'off' | 'v4.1' | 'v4.2'. realism: share of the claimed edge that is real (0…1). */
export function runPath({ style = 'balanced', rules = 'v4.2', realism = 0.5, seed = 1, start = 50, days = 30, tweak = null, target = null, rate = 1 }) {
  const rnd = mulberry32(seed);
  const s = structuredClone(DEFAULTS); applyPreset(s, style); if (tweak) tweak(s);
  s.growth = { mode: rules === 'off' ? 'off' : 'auto', threshold: 100, taper: 0.25 };
  const led = new Ledger({ bankroll: start, mode: 'paper' });
  let eq = start, hour = 0;
  const FAMS = ['weather', 'crypto', 'sports'];
  const pause = {}; // family → { until, since }
  let realMap = {};
  const probation = () => hour < 72; // the first 3 days: no family has a track record yet
  // the challenge style sizes probation families by its own setting, as the engine does; the other styles keep the ramp they were measured with
  const nicheMult = () => (style === 'challenge' ? (probation() ? s.niche.probationMult : 0.9) : probation() ? 0.4 : 0.75);
  const evidence = (fam) => (rules === 'v4.2' ? (pause[fam] && pause[fam].until > hour ? 0 : turboEvidence({ status: probation() ? 'probation' : 'developing', k: 0.5 })) : 1);
  const settingsFor = (fam) => (rules === 'v4.1' ? legacyEffective(s, eq) : effectiveSettings(s, eq, evidence(fam)));
  const risk = new RiskManager(() => settingsFor('weather'));
  const open = [];
  let doubledAt = null, id = 0, killed = false, minEq = start, hitAt = null;
  for (hour = 0; hour < days * 24 && !killed; hour++) {
    const day = Math.floor(hour / 24), t = Date.UTC(2026, 0, 1) + hour * 3600_000;
    for (const o of open.filter((x) => x.settleAt <= hour)) { led.settle(o.ticker, o.win ? o.side : (o.side === 'yes' ? 'no' : 'yes'), t + 1); open.splice(open.indexOf(o), 1); }
    const snap0 = led.snapshot(new Map(), t); eq = snap0.equity; minEq = Math.min(minEq, eq);
    if (doubledAt === null && eq >= 2 * start) doubledAt = day + 1;
    if (target && eq >= target) { hitAt = day + 1; break; } // goal reached: stop betting
    const sys = risk.checkSystem(snap0, t);
    if (risk.kill.on) { killed = true; break; }
    if (rules === 'v4.2') { // realised-edge feedback + circuit breaker, exactly as the engine does it
      const since = Object.fromEntries(Object.entries(pause).map(([f, p]) => [f, p.since]));
      realMap = realismByFamily(led.closedTrades(), s.realism, since);
      for (const [fam, rec] of Object.entries(realMap)) {
        if (pause[fam] && pause[fam].until > hour) continue;
        if (breakerTripped(rec, s.realism)) pause[fam] = { until: hour + s.realism.pauseHours, since: rec.lastClosedAt };
      }
    }
    if (!sys.ok) continue;
    for (let k = rate >= 1 || rnd() < rate ? (rnd() < 0.2 ? 2 : rnd() < 0.7 ? 1 : 0) : 0; k > 0; k--) { // rate < 1 = fewer good bets on offer
      const fam = FAMS[id % 3];
      const c = 0.30 + rnd() * 0.55, claimed = 0.06 + rnd() * 0.10, se = 0.04;
      const pHat = Math.min(0.97, c + claimed), lcb = pHat - 1.28 * se;
      const fee1 = feeDollars({ price: c, count: 20 }) / 20;
      const S = settingsFor(fam);
      if (pHat < 0.45 || lcb - c - fee1 < S.edge.minEdge) { id++; continue; }
      const ticker = `T${id++}`, cand = { ticker, event: `E${ticker}`, category: fam, cluster: `C${ticker}`, side: 'yes', price: c, fee1, lcb, pSide: pHat };
      let rho = 1;
      if (rules === 'v4.2') {
        if (pause[fam] && pause[fam].until > hour) continue;
        rho = realismMult(realMap, fam, s.realism) * (pause[fam] && (realMap[fam]?.n ?? 0) < 8 ? 0.5 : 1);
      }
      const snap = led.snapshot(new Map(), t);
      const sz = risk.size(cand, snap, { mult: nicheMult(), feeFn: (n) => feeDollars({ price: c, count: n }), settings: S, realism: rho });
      if (!sz.count) continue;
      const fee = feeDollars({ price: c, count: sz.count });
      led.buy({ ticker, side: 'yes', count: sz.count, price: c, fee, meta: { event: cand.event, category: fam, family: fam, cluster: cand.cluster, p0: pHat }, ts: t });
      const pTrue = Math.min(0.99, Math.max(0.01, c + realism * (pHat - c)));
      open.push({ ticker, side: 'yes', win: rnd() < pTrue, settleAt: hour + 2 + Math.floor(rnd() * 22) });
    }
  }
  // (open bets are valued at cost, so a path cut off by the horizon is not counted as a win or a loss it has not had)
  const final = led.snapshot(new Map(), 0).equity;
  return { hitAt, final, killed: killed || risk.kill.on, doubledAt, maxDD: 1 - minEq / start, trades: led.closed.length };
}

/** many paths on identical seeds → summary stats */
export function summarize(opts, paths = 200) {
  const res = Array.from({ length: paths }, (_, i) => runPath({ ...opts, seed: 1000 + i * 7919 }));
  const ends = res.map((x) => x.final), start = opts.start ?? 50;
  return {
    median: median(ends), p10: percentile(ends, 0.1), p90: percentile(ends, 0.9), mean: ends.reduce((a, b) => a + b, 0) / ends.length,
    pLoss: res.filter((x) => x.final < start - 1e-9).length / res.length, pBigLoss: res.filter((x) => x.final < 0.8 * start).length / res.length,
    pDouble: res.filter((x) => x.doubledAt !== null).length / res.length, pKill: res.filter((x) => x.killed).length / res.length,
    trades: median(res.map((x) => x.trades)), maxDD: median(res.map((x) => x.maxDD)),
    pHit: res.filter((x) => x.hitAt !== null).length / res.length, pHalf: res.filter((x) => x.final <= 0.5 * start).length / res.length,
    hitDay: median(res.filter((x) => x.hitAt !== null).map((x) => x.hitAt)),
  };
}
