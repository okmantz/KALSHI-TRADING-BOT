// models/lean.js — the "lean proxy" behind the validated overnight weather profile (REPORT-V3, patch P11/P12).
//
// Four deterministic forecast systems (GFS, ECMWF IFS, ICON, GEM) from Open-Meteo's forecast API are used as the members of a mixture:
//   daily HIGH   P(X >= T) = mean over systems of 1 - Φ((T + 0.5 - (x + bias)) / σ), frozen calibration CAL_A (bias -0.88 °F, σ 1.4)
//   daily RAIN   P(rain)   = mean over systems of 1 - exp(-x / τ), x = the system's local-day precipitation in inches, τ = 0.01 in
// The report's held-out test (Nov 1 – Dec 7 2026, n=118) was run with exactly this construction, so it is kept as a SEPARATE model instead of
// being folded into the engine's nine-system weather model: the validated claim only holds for this one. The rain kernel's τ sits at the floor
// of the grid it was fitted on, so the rain model is close to a step function on the forecast — crude, and disclosed in the report.
//
// Everything here is pure (no network): the data comes in as arrays of per-system values.

import { normCdf, clamp, isNum } from '../util.js';
import { strikeToIntRange } from '../classify.js';
import { posterior } from '../edge.js';
import { feeDollars } from '../fees.js';

export const LEAN_MODELS = ['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless', 'gem_seamless'];
export const CAL_HI = Object.freeze({ bias: -0.88, sigma: 1.4 }); // CAL_A, frozen (carried from the V1/V2 backtests, never refitted)
export const RAIN_TAU = 0.01; // inches

/** the exact profile the held-out test used (config.recommended.v3.json → weather_profile) */
export const HIWIN = Object.freeze({ minEdge: 0.04, zConf: 1.28, priorStrength: 30, cap: 0.30, minWinProb: 0.75, feeCount: 20, minAsk: 0.02, maxAsk: 0.99 });

/** P(daily extreme ≥ T) as a mixture over the member systems */
export function mixSf(members, T, sigma, bias) {
  let s = 0;
  for (const x of members) s += 1 - normCdf((T + 0.5 - (x + bias)) / sigma);
  return s / members.length;
}

/** P(settlement integer °F falls in the market's strike range), from the member values. null when the strike cannot be read. */
export function leanHighProb(m, members, cal = CAL_HI, sigmaMult = 1, shift = 0) {
  const r = strikeToIntRange(m);
  if (!r || !members?.length) return null;
  const xs = shift ? members.map((x) => x + shift) : members;
  const sigma = cal.sigma * sigmaMult;
  const hi = r[1] === Infinity ? 0 : mixSf(xs, r[1], sigma, cal.bias); // P(X > hi)
  const lo = r[0] === -Infinity ? 1 : mixSf(xs, r[0] - 1, sigma, cal.bias); // P(X >= lo)
  return lo - hi;
}

/** probability + a standard error from parameter uncertainty (σ × 0.75 / 1.4, members shifted ±0.8 °F): the report's construction */
export function leanHigh(m, members, cal = CAL_HI) {
  const p = leanHighProb(m, members, cal);
  if (p === null) return null;
  const vs = [p];
  for (const sg of [0.75, 1.4]) for (const sh of [-0.8, 0.8]) vs.push(leanHighProb(m, members, cal, sg, sh));
  const se = Math.max(0.02, (Math.max(...vs) - Math.min(...vs)) / 3);
  return { p: clamp(p, 0.005, 0.995), se };
}

export const pRain = (members, tau = RAIN_TAU) => members.reduce((a, x) => a + 1 - Math.exp(-Math.max(x, 0) / tau), 0) / members.length;

export function leanRain(members) {
  if (!members?.length) return null;
  const p = pRain(members, RAIN_TAU);
  const vs = [p, pRain(members, RAIN_TAU * 0.6), pRain(members, RAIN_TAU * 1.6), pRain(members.map((x) => x * 0.7), RAIN_TAU), pRain(members.map((x) => x * 1.4 + 0.01), RAIN_TAU)];
  const se = Math.max(0.02, (Math.max(...vs) - Math.min(...vs)) / 3);
  return { p: clamp(p, 0.005, 0.995), se };
}

/**
 * The "hiwin" decision for one market, exactly as the backtest and the paper runner apply it.
 * m: normalised market (m.bid / m.ask are YES prices in dollars); pred: { p, se } from leanHigh / leanRain.
 * → { side, price, post, lcb, pSide, fee1, ev } or null. `ev` is the conservative edge after the fee at 20 contracts.
 */
export function hiwinDecision(m, pred, cfg = HIWIN, feeMeta = {}) {
  const bid = m.bid, ask = m.ask;
  if (!isNum(bid) || !isNum(ask)) return null;
  if (bid < 0.01 || ask > 0.99 || ask <= bid) return null;
  const mid = (bid + ask) / 2;
  const post = posterior(pred.p, pred.se, mid, cfg.priorStrength);
  let p = post.p;
  if (Math.abs(p - mid) > cfg.cap) p = mid + Math.sign(p - mid) * cfg.cap;
  const se = Math.sqrt((p * (1 - p)) / (cfg.priorStrength + post.n1 + 1));
  for (const side of ['yes', 'no']) {
    const pSide = side === 'yes' ? p : 1 - p;
    if (pSide < cfg.minWinProb) continue;
    const price = side === 'yes' ? ask : 1 - bid;
    if (price < cfg.minAsk || price > cfg.maxAsk) continue;
    const lcb = pSide - cfg.zConf * se;
    const fee1 = feeDollars({ price, count: cfg.feeCount, ...feeMeta }) / cfg.feeCount;
    const ev = lcb - price - fee1;
    if (ev < cfg.minEdge) continue;
    return { side, price: +price.toFixed(4), post: p, se, lcb, pSide, fee1, ev };
  }
  return null;
}
