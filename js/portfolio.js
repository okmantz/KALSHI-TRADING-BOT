// portfolio.js — position/cash ledger shared by paper and live modes (live mode mirrors fills from the exchange).

import { isNum, maxDrawdown } from './util.js';

let _id = 0;
const uid = (p) => `${p}${Date.now().toString(36)}${(_id++).toString(36)}`;
const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);

export class Ledger {
  constructor({ bankroll = 1000, mode = 'paper' } = {}) {
    this.mode = mode;
    this.startBankroll = bankroll;
    this.cash = bankroll;
    this.positions = new Map(); // `${ticker}|${side}` -> position
    this.closed = []; // closed trade records (analytics + gate)
    this.fills = []; // every entry/exit fill
    this.equityHistory = []; // [ts, equity]
    this.peak = bankroll;
    this.day = { key: dayKey(Date.now()), start: bankroll };
    this.resting = []; // resting maker orders (paper)
  }

  static from(o) {
    const l = new Ledger({ bankroll: o.startBankroll, mode: o.mode });
    Object.assign(l, o, { positions: new Map(o.positions || []) });
    return l;
  }
  toJSON() { return { ...this, positions: [...this.positions.entries()] }; }

  buy({ ticker, side, count, price, fee, meta = {}, ts = Date.now() }) {
    if (!(count > 0)) return null;
    const cost = count * price + fee;
    this.cash -= cost;
    const key = `${ticker}|${side}`;
    const p = this.positions.get(key) || { ticker, side, count: 0, cost: 0, fees: 0, openedAt: ts, ...meta };
    p.count += count; p.cost += cost; p.fees += fee;
    Object.assign(p, { event: meta.event ?? p.event, category: meta.category ?? p.category, family: meta.family ?? p.family, title: meta.title ?? p.title, closeMs: meta.closeMs ?? p.closeMs, p0: p.p0 ?? meta.p0, ev0: p.ev0 ?? meta.ev0, mode: this.mode });
    this.positions.set(key, p);
    const f = { id: uid('f'), ts, type: 'buy', ticker, side, count, price, fee, family: p.family, category: p.category };
    this.fills.push(f);
    return f;
  }

  _close(p, count, proceeds, fee, reason, ts) {
    const frac = count / p.count;
    const costPart = p.cost * frac;
    const pnl = proceeds - fee - costPart;
    const rec = { id: uid('c'), ticker: p.ticker, side: p.side, count, cost: costPart, proceeds, fee, pnl, roi: costPart > 0 ? pnl / costPart : 0, reason, openedAt: p.openedAt, closedAt: ts, family: p.family, category: p.category, event: p.event, p0: p.p0, ev0: p.ev0, title: p.title, mode: this.mode };
    this.closed.push(rec);
    p.count -= count; p.cost -= costPart; p.fees *= 1 - frac;
    if (p.count <= 1e-9) this.positions.delete(`${p.ticker}|${p.side}`);
    return rec;
  }

  sell({ ticker, side, count, price, fee, reason = 'exit', ts = Date.now() }) {
    const p = this.positions.get(`${ticker}|${side}`);
    if (!p) return null;
    count = Math.min(count, p.count);
    const proceeds = count * price;
    this.cash += proceeds - fee;
    this.fills.push({ id: uid('f'), ts, type: 'sell', ticker, side, count, price, fee, family: p.family, category: p.category });
    return this._close(p, count, proceeds, fee, reason, ts);
  }

  /** result: 'yes' | 'no' */
  settle(ticker, result, ts = Date.now()) {
    const out = [];
    for (const side of ['yes', 'no']) {
      const p = this.positions.get(`${ticker}|${side}`);
      if (!p) continue;
      const win = side === result;
      const payout = win ? p.count : 0;
      this.cash += payout;
      out.push(this._close(p, p.count, payout, 0, win ? 'settle:win' : 'settle:loss', ts));
    }
    return out;
  }

  /** conservative mark: exit at the bid for our side */
  markValue(p, m) {
    if (m) {
      const px = p.side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
      if (isNum(px)) return p.count * px;
    }
    return p.cost; // unknown → carry at cost
  }

  snapshot(marketsByTicker = new Map(), now = Date.now()) {
    let mtm = 0;
    const exposure = { total: 0, byEvent: {}, byCategory: {}, byTicker: {} };
    for (const p of this.positions.values()) {
      mtm += this.markValue(p, marketsByTicker.get(p.ticker));
      exposure.total += p.cost;
      exposure.byEvent[p.event] = (exposure.byEvent[p.event] || 0) + p.cost;
      exposure.byCategory[p.category] = (exposure.byCategory[p.category] || 0) + p.cost;
      exposure.byTicker[p.ticker] = (exposure.byTicker[p.ticker] || 0) + p.cost;
    }
    const equity = this.cash + mtm;
    const k = dayKey(now);
    if (k !== this.day.key) this.day = { key: k, start: equity };
    this.peak = Math.max(this.peak, equity);
    return { equity, cash: this.cash, mtm, peak: this.peak, dayStart: this.day.start, exposure, openCount: this.positions.size };
  }

  recordEquity(equity, ts = Date.now()) {
    const last = this.equityHistory[this.equityHistory.length - 1];
    if (!last || ts - last[0] >= 60_000) this.equityHistory.push([ts, +equity.toFixed(4)]);
    if (this.equityHistory.length > 20000) this.equityHistory = this.equityHistory.filter((_, i) => i % 2 === 0);
  }

  stats(filter = () => true) {
    const rows = this.closed.filter(filter);
    const n = rows.length;
    const pnl = rows.reduce((s, r) => s + r.pnl, 0);
    const cost = rows.reduce((s, r) => s + r.cost, 0);
    const wins = rows.filter((r) => r.pnl > 0);
    const losses = rows.filter((r) => r.pnl <= 0);
    const gp = wins.reduce((s, r) => s + r.pnl, 0), gl = -losses.reduce((s, r) => s + r.pnl, 0);
    return {
      n, pnl, cost, roi: cost ? pnl / cost : 0, winRate: n ? wins.length / n : 0,
      expectancy: n ? pnl / n : 0, profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
      avgWin: wins.length ? gp / wins.length : 0, avgLoss: losses.length ? -gl / losses.length : 0,
      maxDD: maxDrawdown(this.equityHistory.map((e) => e[1])),
    };
  }
}
