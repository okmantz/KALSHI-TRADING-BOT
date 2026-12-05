// models/events.js — Elections-adjacent and general event markets: Economics, Culture, Tech & Science, World.
//
// These markets have no clean physical model (there is no "ensemble forecast" for an Oscar or a product launch), so the honest
// estimate comes from VERIFIED, INDEPENDENT sources only:
//   cross-venue   Polymarket's price for the same question — a separate crowd with real money behind it, matched on the question
//                 text, the exact numbers in it and the closing date (politics.js matchCross). Thin or loosely matched markets do not trade.
//   news flow     GDELT + RSS information velocity (signals.js) — only ever WIDENS the error bar while a story is breaking
//   history       the price-pattern rules mined from Kalshi's own settled markets (models/calibration.js) cover what this cannot.
// The estimate is then shrunk toward the Kalshi price (edge.js) and scored like every other family: it earns size only by beating
// the market on settled questions.

import { crossVenue } from './politics.js';
import { clamp } from '../util.js';

const DAY = 86_400_000;
export const EVENT_FAMILIES = ['economics', 'culture', 'techsci', 'world'];

export async function predictEvents(m, cls, ctx) {
  const cfg = ctx.settings.events || {};
  if (cfg.crossVenue === false) return null;
  let cross = null;
  try { cross = await crossVenue(m, ctx); } catch { return null; }
  if (!cross || !(cross.p > 0 && cross.p < 1)) return null;
  const minVol = cfg.minCrossVolume ?? 20_000;
  const crossOk = cross.volume >= minVol && cross.j >= 0.6;
  const days = Math.max(0, ((m.closeMs || ctx.now()) - ctx.now()) / DAY);
  let se = 0.035 + 0.035 * (1 - Math.min(1, cross.volume / 250_000)) + 0.0006 * days + (cross.j < 0.75 ? 0.02 : 0);
  let note = crossOk ? `cross-venue price (Polymarket $${Math.round(cross.volume / 1000)}k volume, match ${(cross.j * 100).toFixed(0)}%)` : 'cross-venue market too thin or loosely matched — research only';
  const feat = { kind: cls.category, src: 'polymarket', cross: { p: +cross.p.toFixed(3), volume: Math.round(cross.volume), match: +cross.j.toFixed(2), url: cross.url } };
  if (ctx.news && cfg.news !== false) {
    try {
      const news = await ctx.news.state(m.title);
      if (news) { feat.news = { perHour: news.perHour, z: +news.velocityZ.toFixed(1), sources: news.domains, headline: news.top[0]?.title }; if (news.burst) { se += 0.03; note += ' · news burst'; } }
    } catch { /* optional */ }
  }
  feat.comps = { cross: cross.p };
  return { family: cls.family, p: clamp(cross.p, 0.01, 0.99), se: clamp(se, 0.02, 0.25), tradeable: crossOk, note, features: feat };
}
