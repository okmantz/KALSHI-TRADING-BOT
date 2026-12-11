// portfolio.js — position/cash ledger shared by paper and live modes (live mode mirrors fills from the exchange).

import { isNum, maxDrawdown } from './util.js';

let _id = 0;
const uid = (p) => `${p}${Date.now().toString(36)}${(_id++).toString(36)}`;
const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);

/** a position the bot did not open (found on the Kalshi account: placed by hand, or by another program) */
export const isOutside = (r) => r?.tag === 'outside' || r?.why?.headline === 'Found on your Kalshi account';

export class Ledger {
  constructor({ bankroll = 1000, mode = 'paper' } = {}) {
    this.mode = mode;
    this.startBankroll = bankroll;
    this.cash = bankroll;
    this.positions = new Map(); // `${ticker}|${side}` -> position
    this.closed = []; // closed trade records (analytics + gate)
    this.fills = []; // every entry/exit fill
    this.equityHistory = []; // [ts, equity]
    this.peak = bankroll; // all-time high of equity (shown on the dashboard)
    this.ddWindowMs = 7 * 86_400_000; // the risk governor measures drawdown from the highest equity inside this window (snapshot().peakRecent), so one old high cannot hold the account in "drawdown" forever
    this.day = { key: dayKey(Date.now()), start: bankroll };
    this.resting = []; // resting maker orders (paper)
  }

  static from(o) {
    const l = new Ledger({ bankroll: o.startBankroll, mode: o.mode });
    Object.assign(l, o, { positions: new Map(o.positions || []) });
    return l;
  }
  toJSON() { const { _rhAt, _rhVal, _rhTs, ...rest } = this; return { ...rest, positions: [...this.positions.entries()] }; }

  buy({ ticker, side, count, price, fee, meta = {}, ts = Date.now() }) {
    if (!(count > 0)) return null;
    const cost = count * price + fee;
    this.cash -= cost;
    const key = `${ticker}|${side}`;
    const p = this.positions.get(key) || { ticker, side, count: 0, cost: 0, fees: 0, openedAt: ts, ...meta };
    p.count += count; p.cost += cost; p.fees += fee;
    Object.assign(p, { event: meta.event ?? p.event, category: meta.category ?? p.category, family: meta.family ?? p.family, title: meta.title ?? p.title, closeMs: meta.closeMs ?? p.closeMs, p0: p.p0 ?? meta.p0, ev0: p.ev0 ?? meta.ev0, c0: p.c0 ?? meta.c0, q0: p.q0 ?? meta.q0, sub0: p.sub0 ?? meta.sub0, why: p.why ?? meta.why, basket: p.basket ?? meta.basket, cluster: p.cluster ?? meta.cluster, tag: p.tag ?? meta.tag, yesSub: p.yesSub ?? meta.yesSub, mode: this.mode });
    this.positions.set(key, p);
    const f = { id: uid('f'), ts, type: 'buy', ticker, side, count, price, fee, family: p.family, category: p.category };
    this.fills.push(f);
    return f;
  }

  _close(p, count, proceeds, fee, reason, ts) {
    const frac = count / p.count;
    const costPart = p.cost * frac;
    const pnl = proceeds - fee - costPart;
    const rec = { id: uid('c'), entryFee: (p.fees || 0) * frac, ticker: p.ticker, side: p.side, count, cost: costPart, proceeds, fee, pnl, roi: costPart > 0 ? pnl / costPart : 0, reason, openedAt: p.openedAt, closedAt: ts, family: p.family, category: p.category, event: p.event, p0: p.p0, ev0: p.ev0, c0: p.c0, q0: p.q0, sub0: p.sub0, title: p.title, yesSub: p.yesSub, eventTitle: p.eventTitle, mode: this.mode, why: p.why, basket: p.basket, tag: p.tag, closeMs: p.closeMs, avgIn: p.count > 0 ? p.cost / p.count : 0 };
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
      const rec = this._close(p, p.count, payout, 0, win ? 'settle:win' : 'settle:loss', ts);
      rec.result = result;
      out.push(rec);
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

  /** fair value: the middle of the market instead of the bid (the spread is a cost only if the position is sold early; the risk governor reads this one so it does not mistake the spread for a loss) */
  midValue(p, m) {
    if (m && isNum(m.bid) && isNum(m.ask)) { const mid = (m.bid + m.ask) / 2; return p.count * (p.side === 'yes' ? mid : 1 - mid); }
    return this.markValue(p, m);
  }

  snapshot(marketsByTicker = new Map(), now = Date.now()) {
    let mtm = 0, mtmMid = 0;
    const exposure = { total: 0, byEvent: {}, byCategory: {}, byTicker: {}, byCluster: {} };
    for (const p of this.positions.values()) {
      mtm += this.markValue(p, marketsByTicker.get(p.ticker));
      mtmMid += this.midValue(p, marketsByTicker.get(p.ticker));
      exposure.total += p.cost;
      exposure.byEvent[p.event] = (exposure.byEvent[p.event] || 0) + p.cost;
      exposure.byCategory[p.category] = (exposure.byCategory[p.category] || 0) + p.cost;
      exposure.byTicker[p.ticker] = (exposure.byTicker[p.ticker] || 0) + p.cost;
      if (p.cluster) exposure.byCluster[p.cluster] = (exposure.byCluster[p.cluster] || 0) + p.cost;
    }
    const equity = this.cash + mtm;
    const k = dayKey(now);
    if (k !== this.day.key) this.day = { key: k, start: equity };
    this.peak = Math.max(this.peak, equity);
    const rh = this._recentHigh(now), peakRecent = Math.max(equity, rh);
    const peakRecentAt = equity >= rh ? now : this._rhTs || now; // when the recent high was set (the governor lets a drawdown heal with the time since)
    return { equity, equityMid: this.cash + mtmMid, cash: this.cash, mtm, peak: this.peak, peakRecent, peakRecentAt, dayStart: this.day.start, exposure, openCount: this.positions.size };
  }

  /** highest recorded equity inside the drawdown window (cached for a minute: the history is scanned from its newest end only) */
  _recentHigh(now) {
    if (this._rhAt !== undefined && Math.abs(now - this._rhAt) < 60_000 && this._rhVal !== undefined) return this._rhVal;
    const from = now - (this.ddWindowMs || 7 * 86_400_000);
    let hi = 0, at = 0;
    const h = this.equityHistory || [];
    for (let i = h.length - 1; i >= 0 && h[i][0] >= from; i--) if (h[i][1] > hi) { hi = h[i][1]; at = h[i][0]; }
    this._rhAt = now; this._rhVal = hi; this._rhTs = at;
    return hi;
  }

  /**
   * A deposit (+) or withdrawal (−) is not profit or loss. Shift every baseline that equity is compared against by the same amount, so a
   * withdrawal can never look like a drawdown (and trip the persistent kill switch) and a deposit can never look like a gain.
   * Cash itself is NOT touched here: live mode takes it from the exchange balance, which already includes the movement.
   */
  applyFlow(amount, ts = Date.now()) {
    if (!Number.isFinite(amount) || amount === 0) return;
    this.startBankroll += amount;
    this.peak += amount;
    this._rhVal = undefined; // the cached recent high is stale now
    this.day.start += amount;
    this.equityHistory = this.equityHistory.map(([t, e]) => [t, +(e + amount).toFixed(4)]);
    this.flows = [...(this.flows || []), { ts, amount: +amount.toFixed(2) }].slice(-200);
  }

  recordEquity(equity, ts = Date.now()) {
    const last = this.equityHistory[this.equityHistory.length - 1];
    if (!last || ts - last[0] >= 60_000) this.equityHistory.push([ts, +equity.toFixed(4)]);
    if (this.equityHistory.length > 20000) this.equityHistory = this.equityHistory.filter((_, i) => i % 2 === 0);
  }

  /**
   * Closed trades as a person would count them: the legs of one hedged arbitrage basket are ONE trade (only one leg
   * can pay, so judging legs one by one makes a winning basket look like mostly losses). A basket counts once all its legs are closed.
   */
  closedTrades(rows = this.closed) {
    const open = new Set([...this.positions.values()].filter((p) => p.basket).map((p) => p.basket));
    const out = [], bk = new Map();
    for (const r of rows) {
      if (!r.basket) { out.push(r); continue; }
      if (open.has(r.basket)) continue;
      let b = bk.get(r.basket);
      if (!b) { b = { ...r, id: r.basket, legs: 0, count: 0, cost: 0, proceeds: 0, fee: 0, pnl: 0, side: 'basket', entryFee: undefined }; bk.set(r.basket, b); out.push(b); }
      b.legs++; b.count += r.count; b.cost += r.cost; b.proceeds += r.proceeds; b.fee += r.fee; b.pnl += r.pnl;
      b.closedAt = Math.max(b.closedAt, r.closedAt); b.openedAt = Math.min(b.openedAt, r.openedAt);
    }
    for (const b of bk.values()) { b.roi = b.cost > 0 ? b.pnl / b.cost : 0; b.reason = b.pnl > 0 ? 'settle:win' : 'settle:loss'; b.title = `Arbitrage basket · ${b.event}`; b.ticker = `${b.event} · ${b.legs} legs`; }
    return out.sort((a, b) => a.closedAt - b.closedAt);
  }

  /** finished trades the bot (or you, through the app) placed — what the bot learns from and is judged on */
  botTrades() { return this.closedTrades().filter((r) => !isOutside(r)); }

  /** the bot's record. Bets placed outside the app are never counted (they still move the account balance). */
  stats(filter = () => true) {
    const rows = this.botTrades().filter(filter);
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
