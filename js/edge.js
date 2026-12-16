// edge.js — Bayesian shrinkage toward the market + executable-edge calculation.
//
// Every model reports (p, se). We treat the market mid-price q as a Beta prior worth `priorStrength`
// pseudo-observations and the model as evidence worth n1 = p(1-p)/se^2 - 1 pseudo-observations, so a model
// only moves the estimate as far as its own stated precision justifies. Trading requires the *lower
// confidence bound* of the posterior to beat price + fee by `minEdge` — theoretical edge is not enough.

import { feeDollars } from './fees.js';
import { clamp, isNum } from './util.js';

export function posterior(pm, se, q, n0) {
  const pmC = clamp(pm, 0.001, 0.999);
  const v = Math.max(se * se, 1e-6);
  const n1 = Math.max(0, (pmC * (1 - pmC)) / v - 1);
  const qq = isNum(q) ? clamp(q, 0.01, 0.99) : pmC;
  const w = n1 / (n0 + n1);
  const p = qq + w * (pmC - qq);
  return { p, se: Math.sqrt((p * (1 - p)) / (n0 + n1 + 1)), w, n1 };
}

export const midPrice = (m) => (isNum(m.bid) && isNum(m.ask) ? (m.bid + m.ask) / 2 : isNum(m.last) ? m.last : null);

/** price we would pay per contract for `side` under an execution style (null if impossible) */
export function execPrice(m, side, style) {
  const ask = side === 'yes' ? m.ask : isNum(m.bid) ? 1 - m.bid : null;
  const bid = side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
  if (!isNum(ask)) return null;
  if (style !== 'maker') return +ask.toFixed(4);
  const target = isNum(bid) ? bid + 0.01 : ask - 0.01;
  const px = Math.min(ask - 0.01, target);
  return px >= 0.01 ? +px.toFixed(2) : null;
}

export function kellyStake({ lcb, cost, bankroll, fraction }) {
  if (!(cost > 0 && cost < 1)) return 0;
  const f = (lcb - cost) / (1 - cost);
  return f > 0 ? f * fraction * bankroll : 0;
}

/**
 * Evaluate both sides of a market. Returns the best side plus a verdict.
 * pred: { p, se } raw model output; cfg: settings.edge; feeMeta: { feeType, multiplier }.
 */
export function evaluateMarket(m, pred, settings, feeMeta = {}, refCount = 20, { maxDisagree = null } = {}) {
  const cfg = settings.edge;
  const style = settings.exec.style;
  const q = midPrice(m);
  const post = posterior(pred.p, pred.se, q, cfg.priorStrength);
  // A model may not claim to know more than `maxDisagree` better than the market. Giant claimed edges are overwhelmingly model error
  // (a wrong station, a stale feed, a bad assumption), and Kelly sizing turns them into the biggest bets — so they are capped, not obeyed.
  const D = maxDisagree ?? cfg.maxDisagree;
  if (isNum(q) && isNum(D) && D > 0 && Math.abs(post.p - q) > D) { post.p = clamp(post.p, q - D, q + D); post.capped = true; }
  const role = style === 'maker' ? 'maker' : 'taker';
  const sides = [];
  for (const side of ['yes', 'no']) {
    const price = execPrice(m, side, style);
    if (!isNum(price) || price < cfg.minPrice || price > cfg.maxPrice) continue;
    const pSide = side === 'yes' ? post.p : 1 - post.p;
    const lcb = pSide - cfg.zConf * post.se;
    const fee1 = feeDollars({ price, count: refCount, role, ...feeMeta }) / refCount;
    sides.push({ side, price, pSide, lcb, fee1, evPoint: pSide - price - fee1, evCons: lcb - price - fee1, cost: price + fee1 });
  }
  if (!sides.length) return { post, best: null, reasons: ['no executable price'] };
  sides.sort((a, b) => b.evCons - a.evCons);
  const best = sides[0];
  const reasons = [];
  // A one-sided book (no bid, or no ask) has no real price: a missing side read as 0¢ made the old bot bet on the wrong side. Never price off one.
  if (!(m.bid > 0) || !(m.ask > 0)) reasons.push('one-sided book (no real price)');
  const spread = isNum(m.ask) && isNum(m.bid) ? m.ask - m.bid : null;
  if (spread !== null && spread > settings.scan.maxSpread) reasons.push(`spread ${(spread * 100).toFixed(0)}¢ > max`);
  if (style === 'taker') {
    const sz = best.side === 'yes' ? m.askSize : m.bidSize; // ask size for NO = yes-bid size
    if (isNum(sz) && sz < settings.scan.minAskSize) reasons.push(`thin book (${sz})`);
  }
  if (best.evCons < cfg.minEdge) reasons.push(`edge ${(best.evCons * 100).toFixed(1)}¢ < ${(cfg.minEdge * 100).toFixed(0)}¢`);
  if (isNum(cfg.minWinProb) && best.pSide < cfg.minWinProb) reasons.push(`win chance ${(best.pSide * 100).toFixed(0)}% < ${(cfg.minWinProb * 100).toFixed(0)}%`);
  return { post, best, sides, reasons, q };
}
