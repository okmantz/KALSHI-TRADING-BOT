// arb.js — model-free structural inconsistencies inside an event.
//  1. Threshold ladders: P(X > a) >= P(X > b) for a < b (and the mirror for "below" strikes). If bid(b) > ask(a),
//     buy YES(a) + NO(b): the pair pays >= $1 for less than $1.
//  2. Exhaustive bracket sets (weather): the integer ranges form an exact partition, so exactly one YES pays $1.
//     Σask < 1  → buy every YES;  Σbid > 1 → buy every NO (pays N-1 for sure).
// Profit is computed after per-leg Kalshi fees (with cent rounding) and sized to the thinnest leg.
// These are multi-leg: partial fills leave a directional position, so live execution is opt-in.

import { feeDollars } from './fees.js';
import { strikeToIntRange } from './classify.js';
import { isNum } from './util.js';

function bestUnits(legs, payoutPerUnit, maxUnits) {
  const cap = Math.min(maxUnits, ...legs.map((l) => (isNum(l.size) ? Math.floor(l.size) : 1)));
  let best = null;
  for (let n = 1; n <= cap; n++) {
    let cost = 0, fees = 0;
    for (const l of legs) { cost += n * l.price; fees += feeDollars({ price: l.price, count: n, ...l.feeMeta }); }
    const profit = n * payoutPerUnit - cost - fees;
    if (!best || profit > best.profit) best = { n, cost, fees, profit };
  }
  return best;
}

/** shrink a basket to `units` (or the largest size that costs ≤ maxSpend) and recompute cost/fees/profit; null if nothing profitable fits */
export function rescaleArb(arb, maxSpend = Infinity, units = arb.n) {
  const payout = arb.minPayout / arb.n;
  for (let n = Math.min(units, arb.n); n >= 1; n--) {
    let cost = 0, fees = 0;
    for (const l of arb.legs) { cost += n * l.price; fees += feeDollars({ price: l.price, count: n, ...l.feeMeta }); }
    if (cost + fees > maxSpend + 1e-9) continue;
    const profit = n * payout - cost - fees;
    return profit > 0 ? { ...arb, n, cost, fees, minPayout: n * payout, profit, roi: profit / (cost + fees) } : null;
  }
  return null;
}

/**
 * Two threshold markets are only nested ("over 6.5" implies "over 3.5") when they ask about the SAME thing. One Kalshi event often holds several
 * subjects — both teams' point spreads, one ladder per player, per candidate, per company — and pairing across them is not arbitrage: both legs can
 * lose. The subject is the ticker without its strike digits PLUS the market's wording with every number blanked; both must match.
 */
export function ladderKey(m) {
  const stem = String(m.ticker || '').replace(/[\d.]+$/, '');
  const words = `${m.title || ''}|${m.subtitle || ''}|${m.yesSub || ''}`.toLowerCase().replace(/[\d][\d,.]*/g, '#').replace(/\s+/g, ' ').trim();
  return `${stem}|${words}|${m.closeMs ?? ''}`;
}

export function findArbs(markets, getFeeMeta, { maxUnits = 50, minProfit = 0.05 } = {}) {
  const byEvent = new Map();
  for (const m of markets) { if (!byEvent.has(m.event)) byEvent.set(m.event, []); byEvent.get(m.event).push(m); }
  const out = [];
  const leg = (m, side) => {
    const price = side === 'yes' ? m.ask : isNum(m.bid) ? 1 - m.bid : null;
    const size = side === 'yes' ? m.askSize : m.bidSize;
    return price && price > 0 && price < 1 ? { ticker: m.ticker, event: m.event, closeMs: m.closeMs, side, price: +price.toFixed(4), size: isNum(size) ? size : 1, feeMeta: getFeeMeta(m.series) } : null;
  };
  const push = (kind, event, legs, payout, note) => {
    if (legs.some((l) => !l)) return;
    const b = bestUnits(legs, payout, maxUnits);
    if (b && b.profit >= minProfit) out.push({ kind, event, legs, n: b.n, cost: b.cost, fees: b.fees, minPayout: b.n * payout, profit: b.profit, roi: b.profit / (b.cost + b.fees), note });
  };

  for (const [event, ms] of byEvent) {
    if (ms.length < 2) continue;
    // ---- ladders ----
    const ups = ms.filter((m) => (m.strikeType === 'greater' || m.strikeType === 'greater_or_equal') && m.floor !== null).sort((a, b) => a.floor - b.floor);
    for (let i = 0; i < ups.length; i++) for (let j = i + 1; j < ups.length; j++) {
      const lo = ups[i], hi = ups[j];
      if (ladderKey(lo) !== ladderKey(hi)) continue;
      if (lo.floor === hi.floor || !isNum(hi.bid) || !isNum(lo.ask) || hi.bid <= lo.ask) continue;
      push('ladder', event, [leg(lo, 'yes'), leg(hi, 'no')], 1, `YES ${lo.floor}+ costs less than the ${hi.floor}+ bid — the higher threshold cannot be likelier`);
    }
    const dns = ms.filter((m) => (m.strikeType === 'less' || m.strikeType === 'less_or_equal') && m.cap !== null).sort((a, b) => a.cap - b.cap);
    for (let i = 0; i < dns.length; i++) for (let j = i + 1; j < dns.length; j++) {
      const lo = dns[i], hi = dns[j];
      if (ladderKey(lo) !== ladderKey(hi)) continue;
      if (lo.cap === hi.cap || !isNum(lo.bid) || !isNum(hi.ask) || lo.bid <= hi.ask) continue;
      push('ladder', event, [leg(hi, 'yes'), leg(lo, 'no')], 1, `YES <${hi.cap} costs less than the <${lo.cap} bid — the lower threshold cannot be likelier`);
    }
    // ---- exhaustive integer partitions (weather) ----
    if (/^KX(HIGH|LOW)/.test(ms[0].series) && ms.length >= 3) {
      const rs = ms.map((m) => ({ m, r: strikeToIntRange(m) })).filter((x) => x.r).sort((a, b) => a.r[0] - b.r[0]);
      let ok = rs.length === ms.length && rs[0].r[0] === -Infinity && rs[rs.length - 1].r[1] === Infinity;
      for (let i = 1; ok && i < rs.length; i++) ok = rs[i].r[0] === rs[i - 1].r[1] + 1;
      if (ok) {
        const N = rs.length;
        push('bracket-yes', event, rs.map((x) => leg(x.m, 'yes')), 1, `${N} exhaustive brackets: Σask < $1`);
        push('bracket-no', event, rs.map((x) => leg(x.m, 'no')), N - 1, `${N} exhaustive brackets: Σbid > $1`);
      }
    }
  }
  return out.sort((a, b) => b.profit - a.profit);
}
