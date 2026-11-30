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
