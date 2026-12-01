// realism.js — "did the bets we actually placed earn what the model said they would?"
//
// learn.js scores every logged prediction against the market price. That tells us whether a model carries information, but it
// cannot see the winner's curse: the bets a bot chooses to place are the ones where the model disagrees MOST with the market,
// which is exactly where a model's mistakes concentrate. This module scores the trades themselves.
//
// For each settled, un-hedged trade we know the model's win chance at entry (p0), the all-in cost per contract (avgIn), and the
// real profit or loss. If the model were exactly right, a trade's expected profit is  count·p0 − cost  and its variance is
// count²·p0·(1−p0) (a contract pays $1 or $0). From the sums over a family's recent trades we get two numbers:
//   ρ  "realisation ratio" = actual profit ÷ predicted profit, shrunk toward a prior until there is real evidence.
//        Every bet in that family is sized by ρ (1 = the edge is as real as claimed, 0.5 = half of it, 0 = none).
//   z  how many standard errors the actual results sit below (negative) or above the prediction. A family that is both LOSING MONEY
//        and significantly worse than predicted is overconfident — it is stood down for a while instead of bleeding at full size.
//        (A family that merely under-delivers but still makes money is not stood down: it is just sized by ρ.)
// No fabricated data: with fewer than a handful of trades the prior is used and nothing is stood down.

import { clamp, isNum } from './util.js';

/** settled, un-hedged trades that carry the model's win chance at entry (early exits are excluded — they are priced by the bid, not the model) */
export function usableTrades(rows) {
  return rows.filter((r) => r && !r.basket && String(r.reason || '').startsWith('settle') && r.count > 0 && r.cost > 0
    && isNum(r.p0) && r.p0 > 0 && r.p0 < 1 && r.family && r.family !== 'arb' && isNum(r.pnl));
}

/**
 * rows: closed trades (any mix of paper / live). cfg: settings.realism. ignoreBefore: { family: ts } — trades closed at or before
 * that time are ignored (a family restarts on a clean slate after it has been stood down).
 * Returns { [family]: { n, rho, mult, z, actual, expected, status } } for every family that has at least one usable trade.
 */
export function realismByFamily(rows, cfg = {}, ignoreBefore = {}) {
  const prior = cfg.prior ?? 0.9, priorN = cfg.priorN ?? 30, expRoi = cfg.expRoi ?? 0.1, cap = cfg.cap ?? 1.1, floor = cfg.floor ?? 0;
  const by = new Map();
  for (const r of usableTrades(rows)) {
    if (r.closedAt <= (ignoreBefore[r.family] ?? 0)) continue;
    if (!by.has(r.family)) by.set(r.family, []);
    by.get(r.family).push(r);
  }
  const out = {};
  for (const [fam, list] of by) {
    list.sort((a, b) => a.closedAt - b.closedAt);
    const recent = list.slice(-(cfg.window ?? 40));
    let actual = 0, expected = 0, variance = 0, cost = 0;
    for (const t of recent) {
      actual += t.pnl;
      expected += t.count * t.p0 - t.cost;
      variance += t.count * t.count * t.p0 * (1 - t.p0);
      cost += t.cost;
    }
    const n = recent.length;
    const K = priorN * expRoi * (cost / n); // the prior is worth `priorN` typical trades of expected profit
    const rhoRaw = (K * prior + actual) / (K + Math.max(expected, 0));
    const z = variance > 0 ? (actual - expected) / Math.sqrt(variance) : 0;
    const rho = clamp(rhoRaw, floor, cap);
    out[fam] = { family: fam, n, rho, mult: rho, z, actual, expected, lastClosedAt: recent[recent.length - 1].closedAt, status: z <= -1 ? 'watch' : 'ok' };
  }
  return out;
}

/** should this family be stood down right now? (significantly worse than predicted, or no real edge after plenty of trades) */
export function breakerTripped(rec, cfg = {}) {
  if (!rec) return null;
  const minN = cfg.breakerMin ?? 12, zLimit = cfg.breakerZ ?? -1.75;
  if (rec.n >= minN && rec.z <= zLimit && rec.actual < 0) return `its ${rec.n} settled trades earned $${rec.actual.toFixed(2)} against a predicted $${rec.expected.toFixed(2)} (${rec.z.toFixed(1)} standard errors worse than the model claimed)`;
  if (rec.n >= 2 * minN && rec.rho <= 0.1 && rec.actual < 0) return `after ${rec.n} settled trades only ${(rec.rho * 100).toFixed(0)}% of the predicted edge has shown up and the family is losing money`;
  return null;
}

/** the sizing multiplier for a family: the prior until it has trades, then its own realisation ratio */
export function realismMult(map, family, cfg = {}) {
  if (cfg.enabled === false) return 1;
  return map?.[family]?.mult ?? (cfg.prior ?? 0.9);
}
