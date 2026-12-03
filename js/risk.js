// risk.js — position sizing and portfolio-level circuit breakers.
//   * fractional-Kelly sizing on the *lower-bound* probability
//   * caps per order / market / event (correlated brackets) / category / total exposure
//   * daily loss limit, peak-to-trough drawdown kill switch, open-position cap
// A kill switch, once tripped, stays tripped (persisted by the engine) until the user resets it.

import { kellyStake } from './edge.js';

export class RiskManager {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.kill = { on: false, reason: '', ts: 0 };
    this.dayHalt = { day: '', on: false, reason: '' };
    this.pause = { until: 0, reason: '' }; // temporary cool-off after a losing streak (not a kill switch)
  }

  trip(reason) { if (!this.kill.on) this.kill = { on: true, reason, ts: Date.now() }; }
  reset() { this.kill = { on: false, reason: '', ts: 0 }; this.dayHalt = { day: '', on: false, reason: '' }; this.pause = { until: 0, reason: '' }; }

  /** system-level checks; call every cycle with a ledger snapshot */
  checkSystem(snap) {
    const r = this.getSettings().risk;
    if (snap.peak > 0 && (snap.peak - snap.equity) / snap.peak >= r.maxDrawdownPct) {
      this.trip(`max drawdown ${(r.maxDrawdownPct * 100).toFixed(0)}% reached (equity ${snap.equity.toFixed(2)} vs peak ${snap.peak.toFixed(2)})`);
    }
    const today = new Date().toISOString().slice(0, 10);
    if (this.dayHalt.day !== today) this.dayHalt = { day: today, on: false, reason: '' };
    if (snap.dayStart > 0 && (snap.dayStart - snap.equity) / snap.dayStart >= r.dailyLossPct) {
      this.dayHalt = { day: today, on: true, reason: `daily loss limit ${(r.dailyLossPct * 100).toFixed(0)}% reached` };
    }
    if (this.kill.on) return { ok: false, reason: 'KILL SWITCH: ' + this.kill.reason };
    if (this.dayHalt.on) return { ok: false, reason: this.dayHalt.reason };
    if (this.pause.until > Date.now()) return { ok: false, reason: this.pause.reason };
    return { ok: true };
  }

  /** closed trades (oldest→newest). N losses in a row → stand down for a while: a cold streak is when overconfident models hurt most */
  noteTrades(rows, now = Date.now()) {
    const r = this.getSettings().risk;
    const N = r.streakPause ?? 0;
    if (!N || this.pause.until > now || rows.length < N) return;
    const tail = rows.slice(-N);
    if (tail.every((t) => t.pnl < 0) && tail[tail.length - 1].closedAt > (this._streakSeen || 0)) {
      this._streakSeen = tail[tail.length - 1].closedAt;
      const mins = r.streakPauseMin ?? 60;
      this.pause = { until: now + mins * 60_000, reason: `cooling off ${mins} min after ${N} losing trades in a row` };
    }
  }

  /** drawdown throttle: the deeper the hole, the smaller the bets (1 at the peak → `floor` as we approach the kill line) */
  throttle(snap, settings = null) {
    const r = (settings || this.getSettings()).risk;
    const k = r.ddThrottle ?? 0;
    if (!k || !(snap.peak > 0)) return 1;
    const dd = Math.max(0, (snap.peak - snap.equity) / snap.peak);
    return Math.min(1, Math.max(r.ddThrottleFloor ?? 0.25, 1 - k * (dd / Math.max(r.maxDrawdownPct, 1e-6))));
  }

  /**
   * Size an order for a candidate. cand: { side, price, fee1, lcb, ticker, event, category }.
   * snap: ledger snapshot. Returns { count, stake, reasons }.
   */
  size(cand, snap, { maxCountBook = Infinity, mult = 1, feeFn = null, settings = null, realism = 1 } = {}) {
    const s = settings || this.getSettings(); // `settings` lets the engine size one candidate with its own evidence-scaled Turbo lot
    const r = s.risk;
    const reasons = [];
    const bankroll = Math.max(snap.equity, 0);
    const cost = cand.price + cand.fee1;
    // Realised-edge shrink (realism.js): only `realism` × the claimed edge is believed, and Kelly is computed on THAT. A marginal
    // edge disappears (it no longer covers the fee), a large one stays sizeable — far better than scaling every stake by the same factor.
    const rho = Math.min(1.1, Math.max(0, Number.isFinite(realism) ? realism : 1));
    // (the point-estimate edge is what gets shrunk; the safety margin between it and the lower bound stays as it was)
    const point = Number.isFinite(cand.pSide) && cand.pSide >= cand.lcb ? cand.pSide : cand.lcb;
    const lcbEff = rho < 1 && point > cand.price ? cand.price + rho * (point - cand.price) - (point - cand.lcb) : cand.lcb;
    let stake = kellyStake({ lcb: lcbEff, cost, bankroll, fraction: r.kellyFraction });
    if (stake <= 0) reasons.push(rho < 1 && cand.lcb > cost ? 'Kelly stake ≤ 0 (the edge, discounted to what has actually shown up, no longer covers the fee)' : 'Kelly stake ≤ 0');
    const thr = this.throttle(snap, s);
    stake *= mult * thr; // evidence multiplier (niche.js) × drawdown throttle
    if (mult <= 0) reasons.push('this model has not beaten the market yet — sized to zero');
    const caps = [
      ['per-trade cap', r.maxTradePct * bankroll],
      ['order $ cap', r.maxOrderUsd],
      ['market cap', r.maxMarketPct * bankroll - (snap.exposure.byTicker[cand.ticker] || 0)],
      ['event cap', r.maxEventPct * bankroll - (snap.exposure.byEvent[cand.event] || 0)],
      ...(cand.cluster && r.maxClusterPct ? [['correlated-group cap', r.maxClusterPct * bankroll - ((snap.exposure.byCluster || {})[cand.cluster] || 0)]] : []),
      ['category cap', r.maxCategoryPct * bankroll - (snap.exposure.byCategory[cand.category] || 0)],
      ['total exposure cap', r.maxTotalPct * bankroll - snap.exposure.total],
      ['cash', snap.cash],
    ];
    let capRoom = Infinity;
    for (const [name, room] of caps) {
      capRoom = Math.min(capRoom, room);
      if (room < stake) { if (room < r.minOrderUsd) reasons.push(`${name} exhausted`); stake = Math.min(stake, Math.max(room, 0)); }
    }
    if (snap.openCount >= r.maxOpenPositions && !snap.exposure.byTicker[cand.ticker]) { reasons.push('max open positions'); stake = 0; }
    let maxSpend = stake;
    let feeBlocked = false;
    let count = Math.floor(stake / cost);
    // Small-account Turbo only: when Kelly asks for nearly one whole contract (≥ 45%), buy that one — if every cap still has room for it. Without this a
    // $50 account's Kelly stake rounds down to zero on almost every bet and it never trades. Bounded by the lot caps; the exact-fee check below still applies.
    if (count === 0 && s._lot > 0 && stake >= 0.45 * cost && capRoom >= cost && snap.cash >= cost && stake > 0) { count = 1; maxSpend = cost * 1.03; }
    count = Math.min(count, Math.floor(maxCountBook));
    // Kalshi rounds each order's fee UP to the next cent, so a 1–5 contract order pays proportionally more than the per-contract
    // estimate used to rank it. Re-price with the real fee and shrink the order until the edge and the dollar caps still hold.
    if (feeFn && count > 0) {
      const floorEdge = (s.edge?.minEdge ?? 0) * 0.75;
      while (count > 0) {
        const total = count * cand.price + feeFn(count);
        if (total <= maxSpend + 1e-9 && lcbEff - total / count >= floorEdge) break;
        count--;
      }
      if (count === 0) { feeBlocked = true; reasons.push('fee rounding eats the edge on an order this small'); }
    }
    // Last line of defence: whatever the rounding above did, an order must fit in the cash we have and under the absolute dollar cap.
    const costOf = (n) => (feeFn ? n * cand.price + feeFn(n) : n * cost);
    while (count > 0 && (costOf(count) > snap.cash + 1e-9 || costOf(count) > r.maxOrderUsd + 1e-9)) count--;
    const spend = count > 0 ? costOf(count) : 0;
    if (count === 0 || spend < r.minOrderUsd) { if (!feeBlocked) reasons.push(`order below $${r.minOrderUsd} minimum`); count = 0; }
    return { count, stake: count > 0 ? spend : 0, reasons };
  }
}
