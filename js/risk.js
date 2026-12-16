// risk.js — position sizing and portfolio-level risk management.
//   * fractional-Kelly sizing on the *lower-bound* probability
//   * caps per order / market / event (correlated brackets) / category / total exposure / open positions
//   * THE CAPITAL GOVERNOR (v6.11): drawdown, a bad day and a cold streak SHRINK the bets, make the bot pickier and cut its exposure — they never
//     switch trading off. The size comes back by itself as the account recovers, and grows a little (up to `boomMax`) while it is running hot.
//   * v6.12: the governor HEALS. A drawdown counts for less and less the longer it is since the last loss or the high (half-life `govHealHours`), it is
//     measured against the limits that fit the account's size (a $25 account's one-lot loss is normal variance, not a crisis), and the small learning bets
//     keep running at a reduced scale until the account is truly in the hole — so a dip never freezes the bot.
//   * `risk.hardStops: true` restores the old behaviour (daily-loss halt, drawdown kill switch that turns auto-trade off, cool-off pause).
// A kill switch can still be tripped by hand, and — as a last resort in governor mode — by `ruinStopPct` (an 80% fall from the 7-day high).

import { kellyStake } from './edge.js';

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const hard = (r) => r.hardStops === true;
const DAY_FLOOR = 0.3; // size multiplier once the day's loss budget is used up
const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;

export class RiskManager {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.kill = { on: false, reason: '', ts: 0, auto: false };
    this.dayHalt = { day: '', on: false, reason: '' }; // hardStops mode only
    this.pause = { until: 0, reason: '' }; // hardStops mode only: temporary cool-off after a losing streak
    this.streak = { n: 0, mult: 1 }; // governor: consecutive recent losers and the size multiplier they cost
    this.boomScore = 0; // governor: 0…1, how well the last dozen bets did (drives the small size-up while running hot)
    this.lastLossAt = 0; // governor: when the most recent losing trade closed (a drawdown heals with the time since)
    this.reg = null; // the governor's latest reading (shown on the dashboard)
  }

  /** `auto` marks a stop the engine tripped by itself (as opposed to the owner's own kill switch) so a restart can clear it */
  trip(reason, auto = false) { if (!this.kill.on) this.kill = { on: true, reason, ts: Date.now(), auto }; }
  reset() {
    this.kill = { on: false, reason: '', ts: 0, auto: false };
    this.dayHalt = { day: '', on: false, reason: '' };
    this.pause = { until: 0, reason: '' };
    this.streak = { n: 0, mult: 1 };
  }

  /** system-level checks; call every cycle with a ledger snapshot */
  checkSystem(snap, now = Date.now()) {
    const r = this.getSettings().risk;
    const today = new Date(now).toISOString().slice(0, 10);
    if (this.dayHalt.day !== today) this.dayHalt = { day: today, on: false, reason: '' };
    if (hard(r)) {
      if (snap.peak > 0 && (snap.peak - snap.equity) / snap.peak >= r.maxDrawdownPct) {
        this.trip(`max drawdown ${(r.maxDrawdownPct * 100).toFixed(0)}% reached (equity ${snap.equity.toFixed(2)} vs peak ${snap.peak.toFixed(2)})`, true);
      }
      if (snap.dayStart > 0 && (snap.dayStart - snap.equity) / snap.dayStart >= r.dailyLossPct) {
        this.dayHalt = { day: today, on: true, reason: `daily loss limit ${(r.dailyLossPct * 100).toFixed(0)}% reached` };
      }
      this.reg = this.regime(snap, now);
      if (this.kill.on) return { ok: false, reason: 'KILL SWITCH: ' + this.kill.reason };
      if (this.dayHalt.on) return { ok: false, reason: this.dayHalt.reason };
      if (this.pause.until > now) return { ok: false, reason: this.pause.reason };
      return { ok: true };
    }
    // governor mode: nothing here stops trading except a kill switch the owner pulled, or the last-resort ruin stop
    const ref = snap.peakRecent > 0 ? snap.peakRecent : snap.peak;
    const ruin = r.ruinStopPct ?? 0.8;
    if (ruin > 0 && ref > 0 && (ref - snap.equity) / ref >= ruin) {
      this.trip(`last-resort stop: equity ${snap.equity.toFixed(2)} is ${pct(ruin)} or more below its recent high of ${ref.toFixed(2)}`, true);
    }
    this.dayHalt = { day: today, on: false, reason: '' };
    this.pause = { until: 0, reason: '' };
    this.reg = this.regime(snap, now);
    if (this.kill.on) return { ok: false, reason: 'KILL SWITCH: ' + this.kill.reason };
    return { ok: true, regime: this.reg };
  }

  /**
   * Closed trades (oldest→newest). Hard-stop mode: N losses in a row → stand down for a while. Governor mode: the recent streak and the last
   * dozen bets are remembered, and the next bets are sized by them (a cold streak costs size, never trading time; a hot run earns a little back).
   */
  noteTrades(rows, now = Date.now()) {
    const r = this.getSettings().risk;
    const N = r.streakPause ?? 0;
    if (hard(r)) {
      if (!N || this.pause.until > now || rows.length < N) return;
      const tail = rows.slice(-N);
      if (tail.every((t) => t.pnl < 0) && tail[tail.length - 1].closedAt > (this._streakSeen || 0)) {
        this._streakSeen = tail[tail.length - 1].closedAt;
        const mins = r.streakPauseMin ?? 60;
        this.pause = { until: now + mins * 60_000, reason: `cooling off ${mins} min after ${N} losing trades in a row` };
      }
      return;
    }
    const win = (r.streakWindowMin ?? 360) * 60_000;
    this.lastLossAt = 0;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].pnl < 0) { this.lastLossAt = rows[i].closedAt ?? 0; break; }
    let n = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const t = rows[i];
      if (now - (t.closedAt ?? now) > win) break; // an old cold streak does not count: the size recovers with time as well as with wins
      if (t.pnl < 0) n++; else break;
    }
    this.streak = { n, mult: N && n >= N ? clamp(0.75 - 0.1 * (n - N), 0.4, 0.75) : 1 };
    const recent = rows.filter((t) => now - (t.closedAt ?? now) <= 48 * 3600_000).slice(-12);
    let score = 0;
    if (recent.length >= 6) {
      const pnl = recent.reduce((a, t) => a + (t.pnl || 0), 0), cost = recent.reduce((a, t) => a + (t.cost || 0), 0);
      const wins = recent.filter((t) => t.pnl > 0).length / recent.length, roi = cost > 0 ? pnl / cost : 0;
      if (wins >= 0.55 && roi > 0.03) score = clamp(roi / 0.15, 0, 1);
    }
    this.boomScore = score;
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
   * The capital governor's reading of the account right now:
   *   mult       what every bet is multiplied by (≈0.2 in the deepest hole … 1 normal … up to boomMax while running hot)
   *   edgeBoost  how many times the usual minimum edge a bet needs (1 normally; the pickier the deeper the hole)
   *   expoScale  share of the usual total/category exposure caps that may be used (the rest stays in cash as a reserve)
   * It is built from four things that each shrink the size smoothly — drawdown from the 7-day high, how much of today's loss budget is used,
   * a streak of recent losers — and one that grows it a little: a hot run from a calm, at-the-high account.
   */
  regime(snap, now = Date.now(), settings = null) {
    const r = (settings || this.getSettings()).risk;
    if (hard(r)) {
      const m = this.throttle(snap, settings);
      return { mult: m, edgeBoost: 1, expoScale: 1, tier: m < 0.999 ? 'throttled' : 'normal', dd: 0, dayLoss: 0, learnScale: m >= 0.9 ? 1 : 0, streak: 0, parts: { drawdown: m }, text: m < 0.999 ? `Bets sized at ${pct(m)} (drawdown throttle).` : 'Normal size.' };
    }
    const equity = Math.max(snap.equityMid ?? snap.equity ?? 0, 0); // at the middle of the market: the spread on open bets is not a loss the governor should react to
    // v6.12: the limits that fit THIS account. Small-account Turbo widens them (a $25 account's one-lot loss is ~8% and is ordinary variance), and the governor
    // now follows them; before, it used the style's own 15% / 5% and one $1.50 loss put a $25 account into "survival" for a week.
    const ddCap = Math.max(r.maxDrawdownPct ?? 0.15, 1e-6), dayCap = Math.max(r.dailyLossPct ?? 0.05, 1e-6);
    const ref = snap.peakRecent > 0 ? snap.peakRecent : snap.peak;
    const ddRaw = ref > 0 ? Math.max(0, (ref - equity) / ref) : 0;
    // a drawdown heals: it counts for half as much every `govHealHours` since the last loss or the high (never below `govHealFloor` of its depth while the high is still in the window)
    const anchor = Math.max(snap.peakRecentAt || 0, this.lastLossAt || 0);
    const halfMs = Math.max(0.25, r.govHealHours ?? 18) * 3600_000;
    const heal = anchor > 0 ? Math.max(clamp(r.govHealFloor ?? 0.2, 0, 1), Math.pow(0.5, Math.max(0, now - anchor) / halfMs)) : 1;
    const dd = ddRaw * heal;
    const dayLoss = snap.dayStart > 0 ? Math.max(0, (snap.dayStart - equity) / snap.dayStart) : 0;
    const floor = clamp(r.govFloor ?? 0.2, 0.05, 1);
    const boomMax = Math.max(1, r.boomMax ?? 1.25);
    const k = r.ddThrottle === 0 ? 0 : Math.max(r.ddThrottle ?? 0.6, 0.75); // survival mode shrinks at least this hard, whatever the style says
    const ddMult = k ? clamp(1 - k * (dd / ddCap), floor, 1) : 1;
    const dayMult = clamp(1 - (1 - DAY_FLOOR) * Math.min(1, dayLoss / dayCap), DAY_FLOOR, 1);
    const streakMult = this.streak?.mult ?? 1;
    const calm = dd < 0.02 && dayLoss < 0.001;
    const boom = calm ? 1 + (boomMax - 1) * (this.boomScore || 0) : 1;
    // A loss shows up in BOTH the drawdown and today's loss, so the two are not multiplied (that counted one $1.50 loss twice): the worse of them sets the size.
    // A cold streak is a separate signal (it can happen with equity flat), so it still multiplies.
    const mult = clamp(Math.min(ddMult, dayMult) * streakMult * boom, floor, boomMax);
    const edgeBoost = mult < 1 ? Math.min(Math.max(1, r.edgeBoostMax ?? 1.5), 1 + 0.25 * (1 / mult - 1)) : 1;
    const expoScale = mult < 1 ? 0.5 + 0.5 * mult : 1;
    const tier = mult >= 1.02 ? 'hot' : mult >= 0.9 ? 'normal' : mult >= 0.6 ? 'cautious' : mult >= 0.35 ? 'defensive' : 'survival';
    // the small learning / activity bets are how the bot finds its footing again: they keep running, at a smaller scale, until the account is deep in the hole or the day's loss budget is nearly used
    const dayUsed = dayLoss / dayCap;
    const learnScale = mult < (r.learnMinMult ?? 0.35) || dayUsed >= 0.75 ? 0 : Math.min(1, mult / 0.9);
    const why = [];
    if (ddMult < 0.999) why.push(`${pct(ddRaw, 1)} below its 7-day high${heal < 0.95 ? `, healing (counts as ${pct(dd, 1)} now)` : ''}`);
    if (dayMult < 0.999) why.push(`${pct(dayLoss, 1)} down today`);
    if (streakMult < 1) why.push(`${this.streak.n} losing bets in a row`);
    if (boom > 1.001) why.push('running hot at its high');
    const text = tier === 'normal' ? 'Normal size.' : `${tier[0].toUpperCase()}${tier.slice(1)}: bets at ${pct(mult)} of normal size${edgeBoost > 1.01 ? `, only bets with ${edgeBoost.toFixed(1)}× the usual edge` : ''}${expoScale < 0.99 ? `, ${pct(1 - expoScale)} of the exposure room kept in cash` : ''}${learnScale > 0 && learnScale < 0.999 ? `, small learning bets at ${pct(learnScale)}` : learnScale === 0 ? ', small learning bets paused until it recovers' : ''} — ${why.join(', ') || 'recovering'}.`;
    return { mult, edgeBoost, expoScale, tier, dd, ddRaw, heal, dayLoss, learnScale, streak: this.streak?.n ?? 0, parts: { drawdown: ddMult, day: dayMult, streak: streakMult, boom }, text };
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
    const reg = this.regime(snap, Date.now(), s);
    stake *= mult * reg.mult; // evidence multiplier (niche.js) × the capital governor (drawdown / bad day / streak / hot run)
    if (mult <= 0) reasons.push('this model has not beaten the market yet — sized to zero');
    // Recovering: only the better bets are worth the risk. The deeper the hole, the more edge a bet must show.
    if (reg.edgeBoost > 1.01 && stake > 0) {
      const need = (s.edge?.minEdge ?? 0) * reg.edgeBoost;
      if (lcbEff - cost < need) { reasons.push(`recovering (${reg.tier}): only bets with at least ${(need * 100).toFixed(1)}¢ edge are taken for now`); stake = 0; }
    }
    const caps = [
      ['per-trade cap', r.maxTradePct * bankroll],
      ['order $ cap', r.maxOrderUsd],
      ['market cap', r.maxMarketPct * bankroll - (snap.exposure.byTicker[cand.ticker] || 0)],
      ['event cap', r.maxEventPct * bankroll - (snap.exposure.byEvent[cand.event] || 0)],
      ...(cand.cluster && r.maxClusterPct ? [['correlated-group cap', r.maxClusterPct * bankroll - ((snap.exposure.byCluster || {})[cand.cluster] || 0)]] : []),
      ['category cap', r.maxCategoryPct * bankroll * reg.expoScale - (snap.exposure.byCategory[cand.category] || 0)],
      ['total exposure cap', r.maxTotalPct * bankroll * reg.expoScale - snap.exposure.total],
      ['cash (above the reserve)', snap.cash - Math.min(r.reserveUsd ?? 0, 0.2 * bankroll)],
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
    // While the governor has cut the size below half, one contract is already a bigger bet than it asked for, so the bar rises with the cut (Kelly must want ≥ 1.1 contracts at the floor).
    const turboBar = hard(r) ? 0.45 : 0.45 * Math.max(reg.mult, 0.5);
    if (count === 0 && s._lot > 0 && stake >= turboBar * cost && capRoom >= cost && snap.cash >= cost && stake > 0) { count = 1; maxSpend = cost * 1.03; }
    count = Math.min(count, Math.floor(maxCountBook));
    // Fee rounding (fees.js) can make a tiny order pay a little more than the per-contract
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
