// strategies.js — the track record and live gate of the two rule-based strategies (overnight weather, tick floor).
//
// A strategy trades REAL money only when (1) the owner switched "use real money" on for it AND (2) its own settled record clears the bar below.
// Until then, in Live mode it keeps paper-trading on real prices (the same "proving ground" every model family goes through). Paper mode is unchanged.
// The bars are the ones the reports set: overnight weather — P11/P13 (n ≥ 50, win ≥ 75%, expectancy after fees > 0 with its 95% range above 0);
// tick floor — v6.9.0 (≥ 100 settled bets with at most 1 loss).

import { isNum } from './util.js';

/** the record of closed trades (any with a numeric pnl, cost and count). Per-contract figures are in dollars. */
export function strategyRecord(rows) {
  const r = (rows || []).filter((x) => isNum(x.pnl) && isNum(x.cost) && x.count > 0);
  const n = r.length;
  if (!n) return { n: 0, wins: 0, losses: 0, winRate: null, pnl: 0, cost: 0, expC: null, ciC: null, roi: null };
  const wins = r.filter((x) => x.pnl > 0).length, pnl = r.reduce((a, x) => a + x.pnl, 0), cost = r.reduce((a, x) => a + x.cost, 0);
  const per = r.map((x) => x.pnl / x.count), mean = per.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(per.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0, se = sd / Math.sqrt(n);
  return { n, wins, losses: n - wins, winRate: wins / n, pnl, cost, expC: 100 * mean, ciC: [100 * (mean - 1.96 * se), 100 * (mean + 1.96 * se)], roi: cost > 0 ? pnl / cost : null };
}

/** P11/P13 promotion rule for the overnight weather profile */
export function overnightGate(rec, cfg = {}) {
  const minN = cfg.minTrades ?? 50, minWin = cfg.minWinRate ?? 0.75;
  if (rec.n < minN) return { pass: false, reason: `${rec.n} of ${minN} settled paper trades` };
  if (rec.winRate < minWin) return { pass: false, reason: `win rate ${(rec.winRate * 100).toFixed(1)}% is below ${(minWin * 100).toFixed(0)}%` };
  if (!(rec.expC > 0)) return { pass: false, reason: 'expectancy after fees is not above zero' };
  if (!(rec.ciC[0] > 0)) return { pass: false, reason: `expectancy range ${rec.ciC[0].toFixed(1)}¢ … ${rec.ciC[1].toFixed(1)}¢ still includes zero` };
  return { pass: true, reason: `n=${rec.n}, win ${(rec.winRate * 100).toFixed(1)}%, ${rec.expC.toFixed(1)}¢ a contract (range ${rec.ciC[0].toFixed(1)}…${rec.ciC[1].toFixed(1)}¢)` };
}

/** v6.9.0 promotion rule for the tick floor */
export function tickFloorGate(rec, cfg = {}) {
  const minN = cfg.minBets ?? 100, maxLoss = cfg.maxLosses ?? 1;
  if (rec.n < minN) return { pass: false, reason: `${rec.n} of ${minN} settled paper bets` };
  if (rec.losses > maxLoss) return { pass: false, reason: `${rec.losses} losses (at most ${maxLoss} allowed)` };
  if (!(rec.pnl > 0)) return { pass: false, reason: 'no profit after fees yet' };
  return { pass: true, reason: `${rec.n} settled bets, ${rec.losses} lost, $${rec.pnl.toFixed(2)} after fees` };
}

/** rows of one strategy out of any list of closed trades */
export const rowsOf = (closed, tag) => (closed || []).filter((r) => r.tag === tag);
