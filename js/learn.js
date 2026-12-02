// learn.js — the engine's memory of how each model has actually done.
//
// For every resolved prediction we know the model's raw probability p, the market's mid-price q at the time, and the
// outcome y (0/1). If the model carries real information beyond the market, then (y - q) rises with (p - q).
// The slope k of that relationship (through the origin) says how much of the model's disagreement with the market
// deserves to be believed:  k = 1 → fully trust it,  k = 0 → it adds nothing,  k < 0 → it is worse than useless.
// Early on there is little data, so k starts at `priorK` and the track record takes over as results accumulate.
// The engine then uses  p_used = q + k·(p − q) , so a model that has been over-confident automatically loses its say
// and stops placing bets — rather than continuing to lose with full conviction.

import { isNum, clamp } from './util.js';

/**
 * preds: logged predictions [{ticker, family, p (posterior), pRaw (model), q (market mid), result 0|1}]
 * Returns { [key]: { k, n, rawK, brierModel, brierMarket, hit } } for every key (default: the model family) with resolved rows.
 * keyFn lets the engine score finer groups too (family|city, family|coin…) — see niche.js subNiche().
 */
export function trackRecord(preds, learnCfg = {}, keyFn = (r) => r.family) {
  const priorK = learnCfg.priorK ?? 0.7, priorN = learnCfg.priorN ?? 30, minN = learnCfg.minResolved ?? 15;
  const by = new Map();
  for (const r of preds) {
    if (!(r.result === 0 || r.result === 1) || !isNum(r.q) || !isNum(r.pRaw)) continue;
    // one row per ticker (the latest), so a market logged many times cannot dominate
    const key = keyFn(r);
    if (!key) continue;
    const f = by.get(key) || new Map();
    const prev = f.get(r.ticker);
    if (!prev || r.ts > prev.ts) f.set(r.ticker, r);
    by.set(key, f);
  }
  const out = {};
  for (const [fam, rows] of by) {
    let sxy = 0, sxx = 0, bm = 0, bk = 0, n = 0, hit = 0, side = 0;
    for (const r of rows.values()) {
      const pm = isNum(r.pCal) ? r.pCal : r.pRaw; // score the probability the engine actually used (after calibration)
      const x = pm - r.q, y = r.result - r.q;
      sxy += x * y; sxx += x * x; n++;
      bm += (pm - r.result) ** 2; bk += (r.q - r.result) ** 2;
      // did the model lean the right way?
      if (Math.abs(x) > 0.03) { side++; if ((x > 0) === (r.result === 1)) hit++; }
    }
    const lambda = priorN * 0.01; // 0.01 ≈ typical squared disagreement (10 points)
    const rawK = sxx > 0 ? sxy / sxx : NaN;
    const k = n < minN ? priorK : clamp((sxy + lambda * priorK) / (sxx + lambda), 0, 1);
    out[fam] = { k, n, rawK, brierModel: bm / n, brierMarket: bk / n, hit: side ? hit / side : NaN, lean: side };
  }
  return out;
}

/** apply a family's learned trust to a raw model probability */
export function trust(p, q, rec, learnCfg = {}) {
  if (!learnCfg.enabled || !isNum(q)) return p;
  const k = rec ? rec.k : (learnCfg.priorK ?? 0.7);
  return clamp(q + k * (p - q), 0.001, 0.999);
}
