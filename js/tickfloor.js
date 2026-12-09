// tickfloor.js — the "tick floor" strategy (v6.9.0 report, built here on top of the v6.9.1 code).
//
// Kalshi's lowest bid is 1¢. When one side of a market is bid at exactly 1¢, the OTHER side can be bought at 99¢. In the recorded real data those
// 1¢ longshots came true far less than 1 time in 100, so the 99¢ side is slightly underpriced: 978 real cases, 2 losses (99.8% won), +0.70¢ a
// contract after fees (95% range +0.41¢ to +0.98¢). It is held to settlement (selling would pay a second fee).
//
// THE CATCH: the profit is about 0.7% on the money in a bet, and ONE loss costs ~99¢ a contract — about the profit of 110 wins. The rule was found
// in the same data it was measured on (the later half by date had 0 losses, the earlier half 2), and the same rule one tick away (a 2¢ floor, buying
// at 98¢) LOST 1.5¢ a contract over 628 bets, so it is applied at the 1¢ floor only. That is why it starts in Paper and needs its own live record.
//
// This file is pure: candidate detection, sizing and the self-stop. The engine (engine.tickFloorBets) does the I/O.

import { feeDollars } from './fees.js';
import { isNum } from './util.js';

export const TICKFLOOR = Object.freeze({
  enabled: true,
  live: false, // real money only when the owner switches it on AND its own record qualifies (strategies.js)
  minHours: 1, maxHours: 36, // markets closing in 1 to 36 hours
  maxSpread: 0.10, // the market's own spread, in dollars
  confirmScans: 2, confirmGapSec: 15, // seen eligible on this many separate scans, at least this far apart
  maxPct: 0.10, maxUsd: 100, // one bet: up to 10% of the balance, at most $100 (the global per-order cap, risk.maxOrderUsd, still applies in Live)
  maxTotalPct: 0.40, // all open tick-floor bets together: at most 40% of the balance
  maxPerEvent: 2, // at most two markets of one event
  assumedWin: 0.998, // 976 of 978 recorded cases won; used only to check that the bet still has an edge after its fee
  minEdge: 0.002, // required expected profit per contract (dollars) at the price actually paid, after the fee
  // self-stop: no new bets for the rest of a day that had a loss, and none at all once ≥2 bets have lost and the loss rate is above 1%
  // (break-even is about 1 loss in 110)
  stopLossesToday: 1, stopLossesTotal: 2, stopLossRate: 0.01,
});

/** the 99¢ side to buy when the other side is bid at the 1¢ floor → { side, price, floorSide } or null. m: normalised market (YES prices in dollars). */
export function tickFloorSide(m) {
  const bid = m?.bid, ask = m?.ask;
  if (!isNum(bid) || !isNum(ask) || !(ask > bid)) return null;
  const cents = (x) => Math.round(x * 100 + 1e-9);
  if (cents(bid) === 1) return { side: 'no', price: 0.99, floorSide: 'yes' }; // YES bid 1¢ → NO costs 99¢
  if (cents(ask) === 99) return { side: 'yes', price: 0.99, floorSide: 'no' }; // YES ask 99¢ means the NO bid is 1¢ → YES costs 99¢
  return null;
}

/** is this market eligible right now? → { ok, side, price } or { ok:false, reason } */
export function tickFloorEligible(m, nowMs, cfg = TICKFLOOR) {
  if (!m || !(m.status === 'active' || m.status === 'open')) return { ok: false, reason: 'not open' };
  if (m.mve || (m.marketType && m.marketType !== 'binary')) return { ok: false, reason: 'not a plain binary market' };
  if (!isNum(m.closeMs)) return { ok: false, reason: 'no close time' };
  const h = (m.closeMs - nowMs) / 3_600_000;
  if (h < cfg.minHours || h > cfg.maxHours) return { ok: false, reason: 'outside the 1–36 hour window' };
  if (isNum(m.bid) && isNum(m.ask) && m.ask - m.bid > cfg.maxSpread + 1e-9) return { ok: false, reason: 'spread too wide' };
  const t = tickFloorSide(m);
  return t ? { ok: true, ...t, hours: h } : { ok: false, reason: 'no 1¢ floor bid' };
}

/** the self-stop, from the tick-floor trades that have settled. rows: closed trades with tag 'tickfloor'. → { ok, reason } */
export function tickFloorStop(rows, nowMs, cfg = TICKFLOOR) {
  const day = (ts) => new Date(ts || 0).toISOString().slice(0, 10), today = day(nowMs);
  const lost = rows.filter((r) => r.pnl < 0);
  if (lost.some((r) => day(r.closedAt) === today) && lost.filter((r) => day(r.closedAt) === today).length >= cfg.stopLossesToday) return { ok: false, reason: 'a tick-floor bet lost today — no new ones until tomorrow' };
  if (lost.length >= cfg.stopLossesTotal && lost.length / Math.max(1, rows.length) > cfg.stopLossRate) return { ok: false, reason: `${lost.length} of ${rows.length} tick-floor bets have lost (above ${(cfg.stopLossRate * 100).toFixed(0)}%) — stopped for good` };
  return { ok: true, reason: '' };
}

/**
 * How many contracts to buy. equity/cash in dollars; openCost = what the open tick-floor positions cost (fees included).
 * → { count, stake, reason }. The fee is the exact Kalshi fee at the quantity bought.
 */
export function tickFloorSize({ price, equity, cash, openCost = 0, feeMeta = {}, cfg = TICKFLOOR }) {
  const perBet = Math.min(cfg.maxPct * Math.max(0, equity), cfg.maxUsd);
  const room = cfg.maxTotalPct * Math.max(0, equity) - openCost;
  const budget = Math.min(perBet, room, cash);
  if (!(budget > 0)) return { count: 0, stake: 0, reason: room <= 0 ? 'total tick-floor exposure at its cap' : 'no cash' };
  const cost = (n) => n * price + feeDollars({ price, count: n, ...feeMeta });
  let n = Math.floor(budget / price);
  while (n > 0 && cost(n) > budget + 1e-9) n--;
  if (n < 1) return { count: 0, stake: 0, reason: `budget $${budget.toFixed(2)} is below one contract` };
  const ev = cfg.assumedWin - cost(n) / n;
  if (ev < cfg.minEdge) return { count: 0, stake: 0, reason: 'fee leaves no edge at this size' };
  return { count: n, stake: cost(n), reason: '' };
}
