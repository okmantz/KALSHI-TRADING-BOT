// winrate.js — the win-rate check: win rate AND profit after Kalshi's fee on REAL settled markets, with ranges that treat the markets of one
// event as linked (so one lucky game cannot look like many wins). Pure: it reads rows, it never touches the network or an account.
//
// Rows are the ones the Deep Scan / Quick Learn store keeps ('hist'): { ticker, event, series, category, h (hours before close), bid, ask,
// result (1 = YES paid, 0 = NO paid), closeTs, approx }. A row whose quote was only ESTIMATED from a trade price (approx) is never used — an
// invented 1¢ or 99¢ quote would fake exactly the strategy this file tests.
//
// Method (v6.8/v6.9 reports): buy one side at the ask, pay the taker fee on a 10-contract order, one bet per market and look.

import { feeDollars } from './fees.js';
import { tickFloorSide } from './tickfloor.js';
import { isNum } from './util.js';

export const ORDER = 10; // contracts per order the fee is computed on
export const BANDS = [[0.95, 1.0001], [0.85, 0.95], [0.75, 0.85], [0.60, 0.75], [0.40, 0.60], [0.25, 0.40], [0.10, 0.25], [0.0, 0.10]];

const feePer = (price) => feeDollars({ price, count: ORDER }) / ORDER;

/** rows that can be traded: a real two-sided quote, a known result */
export const usable = (rows) => (rows || []).filter((r) => r && !r.approx && isNum(r.bid) && isNum(r.ask) && r.bid > 0 && r.ask > r.bid && r.ask < 1.0001 && (r.result === 0 || r.result === 1));

/** both sides of a row as bets: { price, win, event, ... } (YES at the ask, NO at 1 − bid) */
export function sideBets(r) {
  return [
    { side: 'yes', price: r.ask, win: r.result === 1, event: r.event || r.ticker, category: r.category, ticker: r.ticker, h: r.h, closeTs: r.closeTs },
    { side: 'no', price: 1 - r.bid, win: r.result === 0, event: r.event || r.ticker, category: r.category, ticker: r.ticker, h: r.h, closeTs: r.closeTs },
  ].filter((b) => b.price > 0 && b.price < 1);
}

/**
 * Win rate and profit per contract after fees for a list of bets, with a 95% range that clusters by event (markets of one event move together):
 * the standard error of the mean uses each event's SUMMED residual, not each market's.
 */
export function betStats(bets) {
  const n = bets.length;
  if (!n) return { n: 0, won: 0, winRate: null, expC: null, ciC: null, cost: 0, pnl: 0 };
  const x = bets.map((b) => (b.win ? 1 : 0) - b.price - feePer(b.price));
  const mean = x.reduce((a, b) => a + b, 0) / n;
  const by = new Map();
  bets.forEach((b, i) => by.set(b.event, (by.get(b.event) || 0) + (x[i] - mean)));
  const G = by.size;
  let ss = 0; for (const v of by.values()) ss += v * v;
  const se = Math.sqrt((G / Math.max(1, G - 1)) * ss) / n;
  const won = bets.filter((b) => b.win).length;
  return { n, events: G, won, winRate: won / n, expC: 100 * mean, ciC: [100 * (mean - 1.96 * se), 100 * (mean + 1.96 * se)], cost: bets.reduce((a, b) => a + b.price + feePer(b.price), 0), pnl: x.reduce((a, b) => a + b, 0) };
}

/** the report's bars: ≥ 50 bets, win rate ≥ 75% and a profit whose 95% range is above zero */
export const proven = (s, { minN = 50, minWin = 0.75 } = {}) => !!s && s.n >= minN && s.winRate >= minWin && s.ciC && s.ciC[0] > 0;

/** one bet per market and look: the better-priced favourite side of each row */
export function favourites(rows, lo = 0.75) {
  const out = [];
  for (const r of usable(rows)) { const b = sideBets(r).filter((x) => x.price >= lo).sort((a, c) => c.price - a.price)[0]; if (b) out.push(b); }
  return out;
}

/** the tick-floor rule on recorded quotes: the 99¢ side when the other side is bid at 1¢, spread ≤ 10¢ */
export function tickFloorBets(rows) {
  const out = [];
  for (const r of usable(rows)) {
    if (r.ask - r.bid > 0.10 + 1e-9) continue;
    const t = tickFloorSide({ bid: r.bid, ask: r.ask });
    if (t) out.push({ side: t.side, price: t.price, win: t.side === 'yes' ? r.result === 1 : r.result === 0, event: r.event || r.ticker, category: r.category, ticker: r.ticker, h: r.h, closeTs: r.closeTs });
  }
  return out;
}

/** full report from stored rows */
export function winrateReport(rows) {
  const ok = usable(rows);
  const all = ok.flatMap(sideBets);
  const bands = BANDS.map(([lo, hi]) => ({ lo, hi: Math.min(1, hi), ...betStats(all.filter((b) => b.price >= lo && b.price < hi)) }));
  const fav = betStats(favourites(rows));
  const tf = betStats(tickFloorBets(rows));
  const half = (() => { // the same rule on the earlier and later half by date, so one lucky stretch shows
    const t = tickFloorBets(rows).sort((a, b) => (a.closeTs || 0) - (b.closeTs || 0)), m = Math.floor(t.length / 2);
    return [betStats(t.slice(0, m)), betStats(t.slice(m))];
  })();
  const verdict = [];
  verdict.push(proven(fav) ? { tone: 'good', text: 'Favourites at 75¢+ win at least 75% and their profit range is above zero on this data.' } : { tone: 'bad', text: `Favourites at 75¢+ are not proven: ${fav.n} bets, ${fav.winRate !== null ? (fav.winRate * 100).toFixed(1) + '% won, ' : ''}${fav.expC !== null ? fav.expC.toFixed(2) + '¢ a contract after fees' : 'no data'}. Win rate is set by the price paid.` });
  verdict.push(proven(tf, { minN: 50 }) ? { tone: 'good', text: `Tick floor is proven on this data: ${tf.n} bets, ${(tf.winRate * 100).toFixed(2)}% won, ${tf.expC.toFixed(2)}¢ a contract after fees (range ${tf.ciC[0].toFixed(2)}…${tf.ciC[1].toFixed(2)}¢). One loss costs about 99¢ a contract.` } : { tone: 'neutral', text: `Tick floor: ${tf.n} qualifying bets so far${tf.n ? `, ${(tf.winRate * 100).toFixed(2)}% won, ${tf.expC.toFixed(2)}¢ a contract` : ''} — not proven yet.` });
  return { rows: ok.length, bands, favourites: fav, tickFloor: tf, tickFloorHalves: half, verdict };
}

const c = (x, d = 1) => (isNum(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(d)}¢` : '—');
/** plain-text table for the CLI */
export function formatReport(rep) {
  const L = [`Win-rate check on ${rep.rows.toLocaleString('en-US')} settled-market price snapshots (taker fee on a ${ORDER}-contract order; ranges cluster by event)`, ''];
  L.push('Price paid     Bets   Won     Profit per contract after fees (95% range)');
  for (const b of rep.bands) L.push(`${(`${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}¢`).padEnd(10)}  ${String(b.n).padStart(7)}  ${b.winRate === null ? '   —  ' : (b.winRate * 100).toFixed(1).padStart(5) + '%'}   ${c(b.expC)}${b.ciC ? `  (${c(b.ciC[0])} to ${c(b.ciC[1])})` : ''}`);
  L.push('');
  const f = rep.favourites, t = rep.tickFloor;
  L.push(`Favourites 75¢+ (one per market):  ${f.n} bets, ${f.winRate === null ? '—' : (f.winRate * 100).toFixed(1) + '% won'}, ${c(f.expC)}${f.ciC ? ` (${c(f.ciC[0])} to ${c(f.ciC[1])})` : ''}`);
  L.push(`Tick floor (99¢ side, other side bid 1¢):  ${t.n} bets, ${t.winRate === null ? '—' : (t.winRate * 100).toFixed(2) + '% won'}, ${c(t.expC, 2)}${t.ciC ? ` (${c(t.ciC[0], 2)} to ${c(t.ciC[1], 2)})` : ''}`);
  if (t.n >= 20) L.push(`   earlier half ${rep.tickFloorHalves[0].n} bets ${c(rep.tickFloorHalves[0].expC, 2)} · later half ${rep.tickFloorHalves[1].n} bets ${c(rep.tickFloorHalves[1].expC, 2)}`);
  L.push('');
  for (const v of rep.verdict) L.push(`${v.tone === 'good' ? '✓' : v.tone === 'bad' ? '✗' : '·'} ${v.text}`);
  L.push('', 'A rule found in the same data it is measured on starts in Paper. This report reruns on your own data as it grows.');
  return L.join('\n');
}
