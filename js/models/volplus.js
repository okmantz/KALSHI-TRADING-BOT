// models/volplus.js — independently scored volatility forecasting + horizon-aware tails, shared by the crypto and finance models.
//
// A single volatility estimate is the biggest source of error in a price-threshold model. Instead the bot runs several independent
// forecasters (fast EWMA, slow EWMA, GARCH-style mean-reverting, options-implied) and keeps a running scorecard of how each one's
// forecast compared with the volatility that was ACTUALLY realised over the following hours:
//     error_i = log( realised σ / forecast σ_i )         bias_i = EWMA(error_i)         mse_i = EWMA((error_i − bias_i)²)
// The combined forecast is the inverse-MSE-weighted geometric mean of the BIAS-CORRECTED forecasts, so a forecaster that has been
// running hot (implied vol usually carries a risk premium) is scaled down, and one that has been noisy loses weight. With no
// history every forecaster is equal-weighted and uncorrected — the book never invents information.
//
// Tails: 5-minute returns are fat-tailed, but returns summed over hours are much closer to normal. The Student-t degrees of freedom
// are therefore estimated from the excess kurtosis of recent returns AND the horizon (kurtosis of an n-step sum ≈ 3 + (k−3)/n),
// instead of using one fixed ν for a 15-minute and a 24-hour market alike.

import { clamp, isNum } from '../util.js';

const H = 4 * 3_600_000; // scoring horizon

export class VolBook {
  constructor(state = null, { horizonMs = H, alpha = 0.06 } = {}) {
    this.s = state && state.v === 1 ? state : { v: 1, recs: {}, perf: {} };
    this.horizonMs = horizonMs; this.alpha = alpha;
  }
  toJSON() { return this.s; }

  record(key, t, f) {
    const a = (this.s.recs[key] ||= []);
    if (a.length && t - a[a.length - 1].t < 20 * 60_000) return;
    a.push({ t, f: Object.fromEntries(Object.entries(f).filter(([, v]) => isNum(v) && v > 0)) });
    if (a.length > 400) a.splice(0, a.length - 400);
  }

  /** score every record old enough to have a realised outcome. realizedFn(t0, t1) → realised σ in the same unit as the forecasts (or NaN) */
  evaluate(key, now, realizedFn) {
    const a = this.s.recs[key];
    if (!a) return 0;
    const P = (this.s.perf[key] ||= {});
    let k = 0;
    for (const r of a) {
      if (r.done || now - r.t < this.horizonMs) continue;
      const real = realizedFn(r.t, r.t + this.horizonMs);
      if (!isNum(real) || real <= 0) { if (now - r.t > 30 * 3_600_000) r.done = true; continue; }
      r.done = true; k++;
      for (const [name, f] of Object.entries(r.f)) {
        const e = Math.log(real / f), q = (P[name] ||= { n: 0, bias: 0, mse: 0.05 });
        q.n++;
        const al = Math.max(this.alpha, 1 / q.n);
        q.bias += al * (e - q.bias);
        q.mse += al * ((e - q.bias) ** 2 - q.mse);
      }
    }
    for (let i = a.length - 1; i >= 0; i--) if (a[i].done && now - a[i].t > 3 * 86_400_000) a.splice(i, 1);
    return k;
  }

  /** combine independent forecasts f = { name: σ } → { val, parts:[{name, f, adj, w, n}], learned } */
  combine(key, f) {
    const P = this.s.perf[key] || {};
    const parts = [];
    let sw = 0, sl = 0, learned = false;
    for (const [name, v] of Object.entries(f)) {
      if (!isNum(v) || v <= 0) continue;
      const q = P[name], n = q?.n ?? 0, shrink = n / (n + 20);
      const adj = v * Math.exp((q?.bias ?? 0) * shrink);
      const w = 1 / ((q?.mse ?? 0.05) + 0.01);
      if (n >= 8) learned = true;
      parts.push({ name, f: v, adj, w, n });
      sw += w; sl += w * Math.log(adj);
    }
    if (!parts.length) return { val: NaN, parts, learned: false };
    parts.forEach((p) => { p.w /= sw; });
    return { val: Math.exp(sl / sw), parts, learned };
  }
  table(key) { return Object.entries(this.s.perf[key] || {}).map(([name, q]) => ({ name, n: q.n, bias: q.bias, rmse: Math.sqrt(Math.max(0, q.mse)) })); }
}

/** simple GARCH(1,1)-style forecast: variance mean-reverts from the latest EWMA estimate toward the longer-run level over `steps` */
export function garchForecast(shortVar, longVar, steps, { persistence = 0.97 } = {}) {
  if (!(shortVar > 0) || !(longVar > 0)) return NaN;
  const avg = (() => { const p = persistence; if (steps <= 1) return shortVar; const w = (1 - Math.pow(p, steps)) / (steps * (1 - p)); return longVar + (shortVar - longVar) * w; })();
  return Math.sqrt(Math.max(avg, 1e-18));
}

/** realised σ per √(time unit) over [t0, t1] from bars [{t, c}] (time unit = seconds if `perSecond`, else per bar) */
export function realisedBetween(bars, t0, t1, { perSecond = true, maxGapMs = 20 * 60_000 } = {}) {
  let ss = 0, n = 0, dt = 0;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].t <= t0 || bars[i].t > t1 || bars[i - 1].t < t0 - 1) continue;
    const gap = bars[i].t - bars[i - 1].t;
    if (gap > maxGapMs) continue;
    const r = Math.log(bars[i].c / bars[i - 1].c);
    if (!Number.isFinite(r)) continue;
    ss += r * r; n++; dt += gap / 1000;
  }
  if (n < 8) return NaN;
  return perSecond ? Math.sqrt(ss / dt) : Math.sqrt(ss / n);
}

/** excess-kurtosis-based Student-t dof for a horizon of `steps` return intervals (see header) */
export function tailDof(returns, steps = 1) {
  const r = returns.filter(Number.isFinite);
  if (r.length < 120) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  let s2 = 0, s4 = 0;
  for (const x of r) { const d = x - m; s2 += d * d; s4 += d ** 4; }
  s2 /= r.length; s4 /= r.length;
  const k = s4 / (s2 * s2 + 1e-30);
  const kh = 3 + Math.max(0, k - 3) / Math.max(1, steps); // kurtosis of the n-step sum
  const ex = kh - 3;
  if (ex < 0.15) return 30;
  return clamp(4 + 6 / ex, 4.2, 30);
}
