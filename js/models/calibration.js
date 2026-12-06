// models/calibration.js — data-driven "universal" model for market types without a hand-built model.
// Rules come from the Strategy Lab: price buckets (per category/side/horizon) whose realised win rate beat
// the price *out of sample* after fees. A rule only exists if it survived walk-forward validation.

import { clamp } from '../util.js';

export function predictCalibration(m, cls, ctx) {
  const rules = ctx.calibRules;
  if (!rules?.length || !m.closeMs) return null;
  const hrs = (m.closeMs - ctx.now()) / 3600_000;
  if (hrs <= 0) return null;
  const yesAsk = m.ask, noAsk = m.bid != null ? 1 - m.bid : null;
  for (const r of rules) {
    if (r.category !== cls.category) continue;
    if (hrs < r.h * 0.6 || hrs > r.h * 1.6) continue;
    const px = r.side === 'yes' ? yesAsk : noAsk;
    if (px === null || px === undefined || px < r.lo || px >= r.hi) continue;
    const k = 40;
    const win = (r.n * r.winRate + k * px) / (r.n + k); // shrink toward the price itself
    const pYes = r.side === 'yes' ? win : 1 - win;
    return {
      family: 'calibration', p: clamp(pYes, 0.01, 0.99), se: Math.sqrt((win * (1 - win)) / (r.n + k)) + 0.015, tradeable: true, note: '',
      features: { rule: `${r.category}/${r.side} ${(r.lo * 100).toFixed(0)}-${(r.hi * 100).toFixed(0)}¢ @${r.h}h`, n: r.n, ruleWin: +r.winRate.toFixed(3), oosT: r.oosT },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Market calibration table — the model that needs nothing but Kalshi's own history.
//
// For every settled market we know the price at some hours before it closed and how it ended. Grouped by price band (and, when there is
// enough data, by category and hours-to-close), the share of markets that really ended YES shows where prices are systematically too high
// or too low (the classic favourite–longshot bias, and any category-specific one). The table turns today's price into a corrected
// probability. It starts out saying "the market is right" and moves away from that only as far as the evidence earns (n / (n + K) at every
// level of detail), so a thin sample cannot invent an edge. It needs no weather feed, no price archive and no cross-venue lookup, which is
// why it can score every market on Kalshi and fill a scorecard in minutes.
// ---------------------------------------------------------------------------------------------------------------------------------------
const EDGES = [0, 0.02, 0.05, 0.08, 0.12, 0.17, 0.23, 0.3, 0.38, 0.46, 0.54, 0.62, 0.7, 0.77, 0.83, 0.88, 0.92, 0.95, 0.98, 1.0001];
const HBANDS = [3, 12, Infinity]; // hours to close: ≤3 h, ≤12 h, longer
export const bandLabel = (b) => `${Math.round(EDGES[b] * 100)}–${Math.round(Math.min(1, EDGES[b + 1]) * 100)}¢`;
const bandOf = (q) => { for (let i = 0; i < EDGES.length - 1; i++) if (q >= EDGES[i] && q < EDGES[i + 1]) return i; return EDGES.length - 2; };
const hbOf = (h) => { for (let i = 0; i < HBANDS.length; i++) if (h <= HBANDS[i]) return i; return HBANDS.length - 1; };

export class PriceTable {
  constructor(data = null) { this.cells = data?.cells || {}; this.n = data?.n || 0; this.K = data?.K || 40; this.val = data?.val || null; }
  static from(d) { return new PriceTable(d); }
  /** one settled observation: q = market mid at the time, h = hours before close, y = 1 if it ended YES */
  add({ category, h, q, y }) {
    if (!(q > 0 && q < 1) || (y !== 0 && y !== 1)) return;
    const b = bandOf(q), hb = Number.isFinite(h) ? hbOf(h) : 1, cat = category || 'Other';
    for (const k of [`*|*|${b}`, `*|${hb}|${b}`, `${cat}|*|${b}`, `${cat}|${hb}|${b}`]) {
      const c = this.cells[k] || (this.cells[k] = { n: 0, w: 0, q: 0 });
      c.n++; c.w += y; c.q += q;
    }
    this.n++;
  }
  /** corrected probability for a market priced at q. Returns { p, se, n (observations behind the most specific cell used), shift } */
  predict({ category, h, q }) {
    if (!(q > 0 && q < 1)) return null;
    const b = bandOf(q), hb = Number.isFinite(h) ? hbOf(h) : 1, cat = category || 'Other';
    let d = 0, nLast = 0;
    for (const k of [`*|*|${b}`, `*|${hb}|${b}`, `${cat}|*|${b}`, `${cat}|${hb}|${b}`]) {
      const c = this.cells[k];
      if (!c || !c.n) continue;
      const dc = c.w / c.n - c.q / c.n; // how far this group's real win rate sits from the price it traded at
      d += (c.n / (c.n + this.K)) * (dc - d);
      nLast = c.n;
    }
    const p = Math.min(0.99, Math.max(0.01, q + d));
    return { p, se: Math.sqrt((p * (1 - p)) / (nLast + this.K + 1)) + 0.01, n: nLast, shift: d };
  }
  toJSON() { return { cells: this.cells, n: this.n, K: this.K, val: this.val }; }
}

/**
 * What the table has learned, in words a person can read: for each category and price band with enough settled markets, how often "YES" really
 * happened compared with the price it traded at. shift > 0 → the market under-priced YES (buy YES / avoid NO); shift < 0 → it over-priced YES.
 * `z` says how many standard errors the gap is — the bigger, the less likely it is luck. Sorted by z.
 */
export function tableInsights(table, { minN = 30, limit = 12 } = {}) {
  if (!table?.cells) return [];
  const out = [];
  for (const [k, c] of Object.entries(table.cells)) {
    const [cat, hb, b] = k.split('|');
    if (hb !== '*' || !(c.n >= minN)) continue;
    const win = c.w / c.n, price = c.q / c.n, shift = win - price, se = Math.sqrt(Math.max(win * (1 - win), 0.01) / c.n);
    out.push({ scope: cat === '*' ? 'All markets' : cat, band: bandLabel(+b), n: c.n, win, price, shift, z: shift / se });
  }
  return out.sort((a, b) => Math.abs(b.z) - Math.abs(a.z)).slice(0, limit);
}

/**
 * Live prediction from the table. Tradeable only once the table has beaten the market out of sample (table.val.ok, set by Quick Learn's
 * walk-forward pass and refreshed as live markets settle); before that it still prices every market — so the scorecard keeps filling — but is
 * marked research-only and never places a bet.
 */
export function predictTable(m, cls, ctx) {
  const t = ctx.priceTable;
  if (!t || t.n < 60 || !m.closeMs) return null;
  const q = Number.isFinite(m.bid) && Number.isFinite(m.ask) ? (m.bid + m.ask) / 2 : null;
  if (q === null) return null;
  const h = (m.closeMs - ctx.now()) / 3600_000;
  if (!(h > 0)) return null;
  const r = t.predict({ category: cls.category, h, q });
  if (!r) return null;
  const ok = !!t.val?.ok;
  return { family: 'calibration', p: clamp(r.p, 0.01, 0.99), se: r.se, tradeable: ok, note: ok ? '' : 'market-calibration table — research only until it beats the market out of sample', features: { rule: `market calibration · ${cls.category}`, n: r.n, tableN: t.n, shift: +r.shift.toFixed(4), kind: 'table' } };
}
