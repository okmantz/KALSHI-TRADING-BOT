// ml.js — small, dependency-free statistics / machine-learning toolkit shared by every model.
// Everything here is pure (no I/O, no clock), deterministic, and unit-tested in tests/engine5.mjs.
//
//   probability scoring     brier, logLoss, ece, brierSkill
//   calibration maps        isotonic (pool-adjacent-violators), Platt (logistic on logit p), identity shrinkage
//   logistic regression     L2-regularised Newton / IRLS (few features, hundreds of rows — runs anywhere)
//   ensembles               logit pooling, stacking weights (non-negative, sum to one) fitted on log loss
//   Bayesian shrinkage      normal-normal partial pooling (empirical Bayes), beta-binomial
//   count / rate models     negative-binomial tail, Poisson tail
//   change detection        Page-Hinkley, CUSUM
//   RNG                     seeded, so Monte-Carlo simulations are reproducible

import { clamp, isNum } from './util.js';

export const EPS = 1e-6;
export const logit = (p) => { p = clamp(p, EPS, 1 - EPS); return Math.log(p / (1 - p)); };
export const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));

// ------------------------------------------------------------------ scoring
export const brierOf = (p, y) => (p - y) ** 2;
export const logLossOf = (p, y) => { p = clamp(p, EPS, 1 - EPS); return -(y ? Math.log(p) : Math.log(1 - p)); };

/** rows: [{p, y}] → mean Brier / log loss */
export function meanBrier(rows) { return rows.length ? rows.reduce((s, r) => s + brierOf(r.p, r.y), 0) / rows.length : NaN; }
export function meanLogLoss(rows) { return rows.length ? rows.reduce((s, r) => s + logLossOf(r.p, r.y), 0) / rows.length : NaN; }
/** 1 − Brier(model)/Brier(reference): > 0 means better than the reference (usually the market price) */
export function brierSkill(model, ref) { return ref > 0 ? 1 - model / ref : NaN; }

/**
 * Expected calibration error with equal-count bins (so thin tails do not dominate). rows: [{p, y}].
 * Returns { ece, mce, bins:[{n, p, y}] } — ece is the sample-weighted mean |avg p − observed rate|.
 */
export function calibrationError(rows, bins = 10) {
  const r = rows.filter((x) => isNum(x.p) && (x.y === 0 || x.y === 1)).sort((a, b) => a.p - b.p);
  if (!r.length) return { ece: NaN, mce: NaN, bins: [] };
  const B = Math.max(1, Math.min(bins, Math.floor(r.length / 5) || 1));
  const out = [];
  let ece = 0, mce = 0;
  for (let b = 0; b < B; b++) {
    const lo = Math.floor((b * r.length) / B), hi = Math.floor(((b + 1) * r.length) / B);
    const seg = r.slice(lo, hi);
    if (!seg.length) continue;
    const p = seg.reduce((s, x) => s + x.p, 0) / seg.length, y = seg.reduce((s, x) => s + x.y, 0) / seg.length;
    out.push({ n: seg.length, p, y });
    ece += (seg.length / r.length) * Math.abs(p - y);
    mce = Math.max(mce, Math.abs(p - y));
  }
  return { ece, mce, bins: out };
}

// ------------------------------------------------------------------ calibration maps
/** pool-adjacent-violators: weighted isotonic regression of y on x (x ascending). Returns blocks [{x0,x1,v,w}] */
export function isotonic(points) {
  const pts = points.filter((q) => isNum(q.x) && isNum(q.y)).map((q) => ({ x: q.x, y: q.y, w: q.w ?? 1 })).sort((a, b) => a.x - b.x);
  const blocks = [];
  for (const q of pts) {
    blocks.push({ x0: q.x, x1: q.x, v: q.y, w: q.w });
    while (blocks.length > 1 && blocks[blocks.length - 2].v > blocks[blocks.length - 1].v) {
      const b = blocks.pop(), a = blocks.pop();
      const w = a.w + b.w;
      blocks.push({ x0: a.x0, x1: b.x1, v: (a.v * a.w + b.v * b.w) / w, w });
    }
  }
  return blocks;
}
/** evaluate a PAV step function with linear interpolation between block centres (monotone, continuous) */
export function isoEval(blocks, x) {
  if (!blocks.length) return x;
  const c = blocks.map((b) => ({ x: (b.x0 + b.x1) / 2, v: b.v }));
  if (x <= c[0].x) return c[0].v;
  if (x >= c[c.length - 1].x) return c[c.length - 1].v;
  let i = 1;
  while (i < c.length && c[i].x < x) i++;
  const a = c[i - 1], b = c[i];
  return b.x === a.x ? b.v : a.v + ((b.v - a.v) * (x - a.x)) / (b.x - a.x);
}

/** logistic regression y ~ sigmoid(Xβ) with ridge penalty λ on all but the intercept. X: array of feature arrays (no intercept column). */
export function logisticFit(X, y, { lambda = 1, iters = 30, w = null } = {}) {
  const n = X.length, d = n ? X[0].length : 0;
  const beta = new Array(d + 1).fill(0);
  if (!n) return beta;
  for (let it = 0; it < iters; it++) {
    const g = new Array(d + 1).fill(0), H = Array.from({ length: d + 1 }, () => new Array(d + 1).fill(0));
    for (let i = 0; i < n; i++) {
      const xi = [1, ...X[i]];
      let z = 0;
      for (let j = 0; j <= d; j++) z += beta[j] * xi[j];
      const p = sigmoid(z), wi = w ? w[i] : 1, r = wi * (p - y[i]), s = wi * p * (1 - p) + 1e-9;
      for (let j = 0; j <= d; j++) { g[j] += r * xi[j]; for (let k = 0; k <= d; k++) H[j][k] += s * xi[j] * xi[k]; }
    }
    for (let j = 1; j <= d; j++) { g[j] += lambda * beta[j]; H[j][j] += lambda; }
    H[0][0] += 1e-9;
    const step = solve(H, g);
    if (!step) break;
    let mx = 0;
    for (let j = 0; j <= d; j++) { beta[j] -= step[j]; mx = Math.max(mx, Math.abs(step[j])); }
    if (mx < 1e-8) break;
  }
  return beta;
}
export const logisticPredict = (beta, x) => sigmoid(beta[0] + x.reduce((s, v, j) => s + beta[j + 1] * v, 0));

/** Gaussian elimination with partial pivoting; returns null if singular */
export function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
  return x;
}

/** Platt scaling: p' = sigmoid(a + b·logit p), ridge-shrunk toward (0, 1) = identity. rows: [{p,y}] */
export function plattFit(rows, { lambda = 2 } = {}) {
  if (rows.length < 5) return { a: 0, b: 1, n: rows.length };
  // regularise toward b = 1 by fitting the residual slope (b − 1) on logit p with an offset
  const X = rows.map((r) => [logit(r.p)]), y = rows.map((r) => r.y);
  const off = X.map((x) => x[0]); // logit p as a fixed offset: z = off + a + c·x  (c = b − 1)
  let a = 0, c = 0;
  for (let it = 0; it < 40; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let i = 0; i < rows.length; i++) {
      const x = X[i][0], p = sigmoid(off[i] + a + c * x), r = p - y[i], s = p * (1 - p) + 1e-9;
      g0 += r; g1 += r * x; h00 += s; h01 += s * x; h11 += s * x * x;
    }
    g1 += lambda * c; h11 += lambda; h00 += 1e-9;
    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-12) break;
    const da = (g0 * h11 - g1 * h01) / det, dc = (h00 * g1 - h01 * g0) / det;
    a -= da; c -= dc;
    if (Math.abs(da) + Math.abs(dc) < 1e-9) break;
  }
  return { a, b: 1 + c, n: rows.length };
}
export const plattApply = (m, p) => sigmoid(m.a + m.b * logit(p));

// ------------------------------------------------------------------ ensembles
/** weighted logit pooling: sigmoid(Σ wᵢ·logit pᵢ / Σ wᵢ) — a geometric-style pool that is not pulled to 0.5 by averaging */
export function logitPool(ps, ws) {
  let sw = 0, z = 0;
  for (let i = 0; i < ps.length; i++) { if (!isNum(ps[i])) continue; const w = ws?.[i] ?? 1; if (!(w > 0)) continue; sw += w; z += w * logit(ps[i]); }
  return sw > 0 ? sigmoid(z / sw) : NaN;
}

/**
 * Stacking: weights w ≥ 0, Σw = 1 minimising the log loss of the logit-pooled forecast. Exponentiated-gradient descent
 * (stays on the simplex), started from `prior` and pulled back toward it by `strength` pseudo-rows so a handful of games cannot
 * hand all the weight to one source. rows: [{ps:[p₁…p_K], y}] (missing sources = null/NaN are skipped per row).
 */
export function stackWeights(rows, K, { prior = null, strength = 20, iters = 300, lr = 0.5 } = {}) {
  const p0 = prior ? prior.map((x) => Math.max(x, 1e-6)) : new Array(K).fill(1 / K);
  const s0 = p0.reduce((a, b) => a + b, 0);
  const w0 = p0.map((x) => x / s0);
  const use = rows.filter((r) => r.ps.some((p) => isNum(p)));
  if (use.length < 8) return { w: w0, n: use.length, fitted: false };
  let w = [...w0];
  const N = use.length;
  for (let it = 0; it < iters; it++) {
    const g = new Array(K).fill(0);
    for (const r of use) {
      let sw = 0, z = 0;
      for (let k = 0; k < K; k++) if (isNum(r.ps[k])) { sw += w[k]; z += w[k] * logit(r.ps[k]); }
      if (!(sw > 0)) continue;
      const pr = sigmoid(z / sw), err = pr - r.y;
      for (let k = 0; k < K; k++) if (isNum(r.ps[k])) g[k] += (err * (logit(r.ps[k]) - z / sw)) / sw;
    }
    // pull toward the prior (KL gradient) with weight strength/N
    for (let k = 0; k < K; k++) g[k] = g[k] / N + (strength / N) * Math.log(w[k] / w0[k]);
    let tot = 0;
    const nw = w.map((x, k) => { const v = x * Math.exp(-lr * g[k]); tot += v; return v; });
    w = nw.map((x) => Math.max(x / tot, 1e-4));
    const t2 = w.reduce((a, b) => a + b, 0); w = w.map((x) => x / t2);
  }
  return { w, n: N, fitted: true };
}

// ------------------------------------------------------------------ Bayesian shrinkage
/**
 * Normal-normal partial pooling (empirical Bayes). obs: [{id, y (mean), n (games), v (per-game variance)}].
 * Estimates the between-group variance τ² by the method of moments, then shrinks each group toward the grand mean by
 * B = (v/n) / (v/n + τ²). Returns { mu, tau2, effects: Map(id → { est, se, shrink }) }.
 */
export function partialPool(obs) {
  const g = obs.filter((o) => o.n > 0 && isNum(o.y));
  if (!g.length) return { mu: 0, tau2: 0, effects: new Map() };
  const se2 = g.map((o) => o.v / o.n);
  const wTot = g.reduce((s, o, i) => s + 1 / (se2[i] + 1e-9), 0);
  let mu = g.reduce((s, o, i) => s + o.y / (se2[i] + 1e-9), 0) / wTot;
  // DerSimonian–Laird: Q is computed ONCE with the fixed-effect weights 1/se². (Re-weighting by 1/(se²+τ²) and iterating drives τ² to 0.)
  const w0 = g.map((o, i) => 1 / (se2[i] + 1e-9)), sw0 = w0.reduce((a, b) => a + b, 0);
  const Q = g.reduce((s, o, i) => s + w0[i] * (o.y - mu) ** 2, 0);
  const c = sw0 - w0.reduce((s, x) => s + x * x, 0) / sw0;
  const tau2 = g.length > 1 ? Math.max(0, (Q - (g.length - 1)) / (c || 1)) : 0;
  { const w = g.map((o, i) => 1 / (se2[i] + tau2 + 1e-9)), sw = w.reduce((a, b) => a + b, 0); mu = g.reduce((s, o, i) => s + w[i] * o.y, 0) / sw; }
  const effects = new Map();
  g.forEach((o, i) => {
    const B = se2[i] / (se2[i] + tau2 + 1e-12);
    effects.set(o.id, { est: mu + (1 - B) * (o.y - mu), se: Math.sqrt((1 - B) * se2[i]), shrink: B, raw: o.y, n: o.n });
  });
  return { mu, tau2, effects };
}

export const betaShrink = (wins, n, prior, strength = 20) => (wins + prior * strength) / (n + strength);

// ------------------------------------------------------------------ count models
export function poissonPmf(k, l) { if (k < 0) return 0; let lp = -l + k * Math.log(Math.max(l, 1e-12)); for (let i = 2; i <= k; i++) lp -= Math.log(i); return Math.exp(lp); }
/** P(X ≥ k) for Poisson(l) */
export function poissonSf(k, l) { if (k <= 0) return 1; let c = 0; for (let i = 0; i < k; i++) c += poissonPmf(i, l); return Math.max(0, 1 - c); }
/** negative-binomial with mean m and dispersion r (variance m + m²/r); r → ∞ is Poisson */
export function nbPmf(k, m, r) {
  if (k < 0) return 0;
  if (!(r > 0) || r > 1e6) return poissonPmf(k, m);
  const pp = r / (r + m);
  let lp = r * Math.log(pp) + k * Math.log(1 - pp + 1e-300);
  // log Γ(k+r) − log Γ(r) − log k!  via product to stay exact for small k
  for (let i = 0; i < k; i++) lp += Math.log((i + r) / (i + 1));
  return Math.exp(lp);
}
export function nbSf(k, m, r) { if (k <= 0) return 1; let c = 0; for (let i = 0; i < k; i++) c += nbPmf(i, m, r); return clamp(1 - c, 0, 1); }

// ------------------------------------------------------------------ change detection
/** Page-Hinkley test for a DOWNWARD shift in a stream of values (here: model skill). Returns { alarm, stat, at } */
export function pageHinkley(xs, { delta = 0.005, lambda = 0.25 } = {}) {
  let m = 0, mean = 0, mn = 0, at = -1, alarm = false;
  xs.forEach((x, i) => {
    mean += (x - mean) / (i + 1);
    m += mean - x - delta; // grows when x falls below its running mean
    if (m < mn) mn = m;
    if (m - mn > lambda && !alarm) { alarm = true; at = i; }
  });
  return { alarm, stat: m - mn, at };
}

// ------------------------------------------------------------------ RNG
export function rng(seed = 1) {
  let a = (seed >>> 0) || 1;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function hashSeed(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
/** standard normal draw from a uniform generator */
export function randn(r) { let u = 0, v = 0; while (u === 0) u = r(); while (v === 0) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
export function poissonDraw(r, l) { if (l <= 0) return 0; if (l > 30) return Math.max(0, Math.round(l + Math.sqrt(l) * randn(r))); const L = Math.exp(-l); let k = 0, p = 1; do { k++; p *= r(); } while (p > L); return k - 1; }

/** weighted median */
export function wMedian(xs, ws) {
  const a = xs.map((x, i) => [x, ws ? ws[i] : 1]).sort((p, q) => p[0] - q[0]);
  const tot = a.reduce((s, p) => s + p[1], 0);
  let c = 0;
  for (const [x, w] of a) { c += w; if (c >= tot / 2) return x; }
  return a.length ? a[a.length - 1][0] : NaN;
}
/** robust scale: 1.4826 × median absolute deviation */
export function madSigma(xs) {
  if (!xs.length) return NaN;
  const m = wMedian(xs), d = xs.map((x) => Math.abs(x - m));
  return 1.4826 * wMedian(d);
}
