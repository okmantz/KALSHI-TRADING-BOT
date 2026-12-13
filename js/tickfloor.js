// tickfloor.js — the "tick floor" strategy (v6.10).
//
// What it is: on Kalshi the lowest price a side can be bid is 1¢. When the best bid for one side of a market sits on that floor, the other side
// can be bought at 99¢. History says those 1¢ sides are overpriced: they come true far less often than 1 time in 100. Buying the 99¢ side
// and holding it to settlement therefore wins almost every time, and after Kalshi's taker fee it still makes a small profit per contract.
//
// The evidence (research on 31,020 real settled-market prices, Oct 2021 to Nov 2026, with fees.js's centicent rounding): 978 cases, 99.8 %
//   won, +0.73¢ a contract after fees (95 % range +0.44¢ to +1.01¢), 2 losses; split by date, the earlier half made +0.52¢ (range −0.04¢
//   to +1.09¢, both losses) and the later half won 489 of 489 (+0.93¢). The same rule at a 2¢ or 3¢ floor LOST money (−1.5¢ and −0.5¢). A separate
//   walk-forward test (rules re-learned each month only from markets already settled) also found the 95–99¢ prices profitable: 725 bets,
//   99.3 % won, +0.80¢ ±0.70¢. The rule was FOUND in this same data, so it still has to prove itself on new markets: it starts in Paper.
// The catch, stated plainly: profit is under 1¢ on a 99¢ stake (about 0.7 % a day-long hold), and ONE loss costs 99¢ a contract, about the
// profit of 110 wins. So sizing is capped, every event is limited to a couple of markets, and the strategy stops itself if it starts losing
// more often than it can afford (break-even is roughly 1 loss in 110).
//
// This file is pure: it finds candidates, sizes them, keeps score, and replays the rule on Deep Scan history. It never places an order;
// the engine sends its candidates through the normal executor, in Paper unless the owner switches real money on (tickFloor.live).

import { feeDollars } from './fees.js';
import { isNum } from './util.js';

export const TF_FAMILY = 'tickfloor';

export const TF_DEFAULTS = {
  on: true, // look for and paper-trade tick-floor bets
  live: false, // real money only when the owner switches this on AND live trading is armed
  floor: 0.01, // the exchange's minimum tick: the other side's bid must sit exactly here
  minHours: 1, maxHours: 36, // time left before the market closes (the research was mostly at about 24 hours)
  maxSpread: 0.10, // the market's own bid–ask spread, as in the research
  pWin: 0.997, // the win chance used to judge an order (a little under the 99.8 % measured)
  minEdge: 0.003, // expected profit per contract after the fee, at pWin, before an order is sent (fee rounding makes 1–2 contract orders poor)
  betPct: 0.10, // per bet, share of equity (half of a cautious Kelly at the lower end of the measured win rate)
  maxBetUsd: 100,
  maxTotalPct: 0.40, // all open tick-floor bets together, share of equity
  perEvent: 2, // most markets of one event (brackets of one city-day are related)
  perScan: 3, // new orders per scan
  stopLossRate: 0.01, // stop once 2+ losses AND more than this share of settled bets lost
  dayStop: true, // no new tick-floor bets for the rest of a UTC day that saw a loss
};

/** settings merged with defaults (the settings object may predate v6.9) */
export function tfSettings(s) { return { ...TF_DEFAULTS, ...(s?.tickFloor || {}) }; }

const near = (a, b) => isNum(a) && Math.abs(a - b) < 1e-9;

/**
 * Candidates from normalized markets (kalshi.normalizeMarket). A market qualifies when one side's best bid is exactly the floor, the
 * other side can be bought at 1 − floor, the spread is a real one no wider than maxSpread, and it closes within [minHours, maxHours].
 * Returns one candidate per market, best first (more depth, then sooner close).
 */
export function findTickFloor(markets, { now = Date.now(), cfg = TF_DEFAULTS, getFeeMeta = () => ({}), classifyFn = null } = {}) {
  const c = { ...TF_DEFAULTS, ...cfg }, out = [];
  const price = +(1 - c.floor).toFixed(4);
  for (const m of markets || []) {
    if (!m || !m.ticker || !(m.status === 'active' || m.status === 'open' || m.status === undefined)) continue;
    if (m.marketType && m.marketType !== 'binary') continue;
    if (m.mve) continue; // combo (multi-leg) markets settle on several things at once; the research did not cover them
    if (!isNum(m.bid) || !isNum(m.ask) || !(m.ask > m.bid) || m.ask - m.bid > c.maxSpread + 1e-9) continue;
    const hours = (m.closeMs - now) / 3600_000;
    if (!(hours >= c.minHours && hours <= c.maxHours)) continue;
    let side = null, depth = NaN;
    if (near(m.bid, c.floor)) { side = 'no'; depth = m.bidSize; } // YES bid on the floor → buy NO at 99¢ (it fills against that bid)
    else if (near(m.ask, 1 - c.floor)) { side = 'yes'; depth = m.askSize; } // NO bid on the floor → buy YES at 99¢
    if (!side) continue;
    const meta = getFeeMeta(m.series) || {};
    const fee1 = feeDollars({ price, count: 100, role: 'taker', ...meta }) / 100;
    const cls = m.cls || (classifyFn ? classifyFn(m) : null);
    out.push({
      ticker: m.ticker, event: m.event || m.ticker, series: m.series, title: m.title || '', yesSub: m.yesSub || '', closeMs: m.closeMs,
      side, price, fee1, pSide: c.pWin, lcb: c.pWin, evPoint: c.pWin - price - fee1, evCons: c.pWin - price - fee1,
      askSize: side === 'yes' ? depth : m.askSize, bidSize: side === 'no' ? depth : m.bidSize, depth: isNum(depth) ? depth : NaN,
      family: TF_FAMILY, category: cls?.category || 'Other', cluster: `${TF_FAMILY}|${m.event || m.ticker}`, hours,
      note: `The other side is bid at the 1¢ floor. In Kalshi's settled history those 1¢ longshots came true far less than 1 time in 100, so the 99¢ side is bought and held to settlement. Small profit per contract; a rare loss costs 99¢ a contract.`,
    });
  }
  return out.sort((a, b) => (b.depth || 0) - (a.depth || 0) || a.closeMs - b.closeMs);
}

/**
 * How many contracts: the bet budget (betPct of equity, maxBetUsd, the room left under maxTotalPct, cash), then the visible depth, then the
 * smallest count whose fee keeps the expected profit at least minEdge a contract. → { count, cost, fee, evPer } or { count: 0, why }.
 */
export function sizeTickFloor(cand, { equity, cash, openTf = 0, cfg = TF_DEFAULTS, feeMeta = {}, maxOrderUsd = Infinity } = {}) {
  const c = { ...TF_DEFAULTS, ...cfg };
  if (!(equity > 0)) return { count: 0, why: 'no equity' };
  const room = Math.min(c.betPct * equity, c.maxBetUsd, maxOrderUsd, Math.max(0, c.maxTotalPct * equity - openTf), isNum(cash) ? cash : Infinity);
  const unit = cand.price + cand.fee1;
  let count = Math.floor(room / unit);
  if (isNum(cand.depth) && cand.depth >= 0) count = Math.min(count, Math.floor(cand.depth));
  if (!(count > 0)) return { count: 0, why: room < unit ? 'bet budget below one contract' : 'no depth at the floor' };
  const feeOf = (n) => feeDollars({ price: cand.price, count: n, role: 'taker', ...feeMeta });
  while (count > 0 && count * cand.price + feeOf(count) > room + 1e-9) count--;
  if (!(count > 0)) return { count: 0, why: 'bet budget below one contract' };
  const fee = feeOf(count), evPer = c.pWin - cand.price - fee / count;
  if (evPer < c.minEdge - 1e-12) return { count: 0, why: `too small for the fee (${(evPer * 100).toFixed(2)}¢ a contract at ${count})` };
  return { count, cost: count * cand.price + fee, fee, evPer };
}

/**
 * The strategy's own record from settled trades (ledger.closedTrades()): count, losses, profit, and whether it has stopped itself.
 * A trade counts as a tick-floor trade when its family is 'tickfloor'.
 */
export function tfRecord(closed, { cfg = TF_DEFAULTS, now = Date.now() } = {}) {
  const c = { ...TF_DEFAULTS, ...cfg };
  const tr = (closed || []).filter((t) => t.family === TF_FAMILY);
  const n = tr.length, losses = tr.filter((t) => t.pnl < 0).length, pnl = tr.reduce((s, t) => s + (t.pnl || 0), 0);
  const today = new Date(now).toISOString().slice(0, 10);
  const lostToday = tr.some((t) => t.pnl < 0 && new Date(t.closedAt || t.ts || 0).toISOString().slice(0, 10) === today);
  const lossRate = n ? losses / n : 0;
  const stopped = losses >= 2 && lossRate > c.stopLossRate;
  return { n, losses, wins: n - losses, pnl, lossRate, stopped, pausedToday: !!(c.dayStop && lostToday),
    why: stopped ? `stopped itself: ${losses} of ${n} settled bets lost (more than ${(c.stopLossRate * 100).toFixed(0)}%)` : c.dayStop && lostToday ? 'paused for the rest of the day after a loss' : '' };
}

// ---------------------------------------------------------------- the same rule on Deep Scan history (Research tab / CLI)

const toNum = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));

/** every historical row where the rule would have bought, with its result after fees (count = contracts per order, for the fee) */
export function tickFloorBets(rows, { maxSpread = 0.10, floor = 0.01, count = 10, minH = 0, maxH = Infinity } = {}) {
  const seen = new Set(), out = [];
  const price = +(1 - floor).toFixed(4), fee = feeDollars({ price, count, role: 'taker' }) / count;
  for (const r0 of rows || []) {
    const bid = toNum(r0.bid), ask = toNum(r0.ask), result = toNum(r0.result), h = toNum(r0.h);
    if (!(result === 0 || result === 1) || !r0.ticker) continue;
    if (!(bid > 0 && ask < 1 && ask > bid && ask - bid <= maxSpread + 1e-9)) continue;
    if (isNum(h) && (h < minH || h > maxH)) continue;
    const k = `${r0.ticker}|${h}`;
    if (seen.has(k)) continue;
    seen.add(k);
    let side = null;
    if (near(bid, floor)) side = 'no'; else if (near(ask, 1 - floor)) side = 'yes';
    if (!side) continue;
    const win = side === 'yes' ? result === 1 : result === 0;
    const ct = toNum(r0.closeTs);
    out.push({ ticker: r0.ticker, event: r0.event || r0.ticker, category: r0.category || 'Other', h, side, win, price, fee, pnl: (win ? 1 : 0) - price - fee, close: ct > 0 ? (ct < 1e11 ? ct * 1000 : ct) : NaN });
  }
  return out;
}

function stats(bets) {
  const n = bets.length;
  if (!n) return { n: 0 };
  const mean = bets.reduce((s, b) => s + b.pnl, 0) / n;
  const g = new Map();
  for (const b of bets) { const e = g.get(b.event) || { s: 0, k: 0 }; e.s += b.pnl; e.k++; g.set(b.event, e); }
  let v = 0;
  for (const e of g.values()) v += (e.s - e.k * mean) ** 2;
  const G = g.size, se = G > 1 ? Math.sqrt(v * (G / (G - 1))) / n : NaN;
  const losses = bets.filter((b) => !b.win).length;
  return { n, events: G, losses, win: (n - losses) / n, evPer: mean, ci: [mean - 1.96 * (se || 0), mean + 1.96 * (se || 0)] };
}

/** the rule replayed on history: overall, the earlier and later half by close date (a split chosen before looking), by category */
export function tickFloorReport(rows, opts = {}) {
  const bets = tickFloorBets(rows, opts);
  const dated = bets.filter((b) => isNum(b.close)).sort((a, b) => a.close - b.close);
  const cut = dated.length >= 20 ? dated[Math.floor(dated.length / 2)].close : null;
  const byCategory = {};
  for (const cat of new Set(bets.map((b) => b.category))) byCategory[cat] = stats(bets.filter((b) => b.category === cat));
  return { all: stats(bets), earlier: cut ? stats(dated.filter((b) => b.close < cut)) : { n: 0 }, later: cut ? stats(dated.filter((b) => b.close >= cut)) : { n: 0 }, byCategory };
}

const pct = (x, d = 1) => (isNum(x) ? `${(x * 100).toFixed(d)}%` : '—');
const cents = (x) => (isNum(x) ? `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(2)}¢` : '—');

/** one plain-English line on the rule, from the owner's own history */
export function tickFloorVerdict(rep) {
  const a = rep?.all;
  if (!a || a.n < 30) return { tone: 'info', text: `Tick-floor check: ${a?.n || 0} qualifying markets in your history so far; it needs at least 30 before it says anything.` };
  const proven = a.ci[0] > 0, laterOk = rep.later.n >= 15 && rep.later.evPer > 0;
  return { tone: proven && laterOk ? 'good' : 'warn',
    text: `Tick-floor check (buy the 99¢ side when the other side is bid at 1¢, hold to the end): ${a.n} bets, won ${pct(a.win, 2)}, ${cents(a.evPer)} a contract after fees (95% range ${cents(a.ci[0])} to ${cents(a.ci[1])}), ${a.losses} loss${a.losses === 1 ? '' : 'es'}. ${proven && laterOk ? 'Profit range above zero and the later half also profitable: the edge is real on your data, but small, and one loss costs about 110 wins.' : 'Not proven on your data yet: keep it in Paper.'}` };
}
