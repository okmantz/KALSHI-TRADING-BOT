// niche.js — the "Edge Map": which kinds of markets has this bot actually earned the right to size up in?
//
// A model that has never been scored against settled markets is a hypothesis, not an edge. Rather than trading every
// family at full size from day one, each family gets a sizing multiplier from its own evidence:
//   probation   — fewer than `minEvents` settled predictions: trade small (tier-dependent) while evidence accumulates
//   developing  — enough data, track record positive but the statistical gate not yet passed: scaled by learned trust
//   proven      — gate passed (beats the market with significance AND positive paper ROI): full size, small bonus for skill
//   blocked     — enough data and the model is no better than the market price: size zero (it adds nothing but fees)
// Structural arbitrage and the data-mined calibration rules carry their own evidence and are not scaled here.

import { clamp, isNum } from './util.js';

export const NICHE_FAMILIES = ['weather', 'rain', 'snow', 'crypto', 'finance', 'sports', 'politics', 'elections', 'economics', 'culture', 'techsci', 'world'];

export function nicheMap({ learned = {}, gates = {}, settings }) {
  const cfg = settings.niche || {};
  const minEvents = cfg.minEvents ?? 15;
  const out = {};
  for (const fam of NICHE_FAMILIES) {
    const L = learned[fam], G = gates[fam];
    const n = L?.n ?? 0;
    const skill = G?.score?.skill;
    let status, mult, why;
    if (cfg.enabled === false) { status = 'off'; mult = 1; why = 'Edge-map sizing is switched off.'; }
    else if (n < minEvents) { status = 'probation'; mult = cfg.probationMult ?? 0.4; why = `Only ${n} settled predictions so far (needs ${minEvents}). Trading at ${Math.round(mult * 100)}% size while it builds a record.`; }
    else if (L && L.k < (cfg.blockBelowK ?? 0.12) && n >= (cfg.blockMinN ?? 25)) { status = 'blocked'; mult = 0; why = `Over ${n} settled predictions it was no better than the market price (trust ${(L.k * 100).toFixed(0)}%). Sized to zero until it improves.`; }
    else if (G?.pass) { status = 'proven'; mult = 1 + clamp((isNum(skill) ? skill : 0) * 4, 0, 0.25); why = `Passed the statistical gate: it beats the market price with significance and made money in paper trading.`; }
    else { status = 'developing'; mult = clamp(0.5 + 0.5 * (L?.k ?? 0.5), 0.5, 1); why = `Track record is positive but not yet statistically proven (trust ${((L?.k ?? 0) * 100).toFixed(0)}%). Sized at ${Math.round(mult * 100)}%.`; }
    out[fam] = { family: fam, status, mult, why, n, k: L?.k ?? null, skill: isNum(skill) ? skill : null, hit: L?.hit ?? null, paper: G?.paper ? { n: G.paper.n, roi: G.paper.roi, winRate: G.paper.winRate } : null };
  }
  return out;
}

/** cluster = things that move together (same city & day, same coin & day, same game): they share one risk cap */
export function clusterKey(c) {
  const f = c.features || {};
  switch (c.family) {
    case 'weather': case 'rain': case 'snow': return `wx|${f.city}|${f.date}`; // a wet day and a cool day are the same weather bet
    case 'crypto': return `cx|${f.coin}|${new Date(c.closeMs || 0).toISOString().slice(0, 10)}`;
    case 'finance': return `fx|${f.asset}|${new Date(c.closeMs || 0).toISOString().slice(0, 10)}`;
    case 'sports': return `sp|${c.event}`;
    case 'politics': case 'elections': return `po|${c.event || c.ticker}`;
    default: return `ev|${c.event || c.ticker}`;
  }
}

/** the finer group a prediction belongs to — one city, one coin, one league, one index — or null */
export function subOf(family, features = {}) {
  switch (family) {
    case 'weather': case 'rain': case 'snow': return features.city || null;
    case 'crypto': return features.coin || null;
    case 'sports': return features.league || null;
    case 'finance': return features.asset || null;
    default: return null;
  }
}

/**
 * Edge Map, second level. A model can be good in Denver and useless in Seattle, great on Bitcoin and poor on Dogecoin.
 * Each city / coin / league / index is scored on its own settled predictions once it has enough of them:
 *   too little data → inherits the family's sizing (mult 1)   ·   no better than the market → sized to zero
 *   otherwise → scaled by its own earned trust (0.35× … 1.1×), so the bot leans into where it has actually been right.
 */
export function subNiche({ learnedSub = {}, family, sub, settings }) {
  const cfg = settings.niche || {};
  if (cfg.enabled === false || !sub) return { mult: 1, status: 'inherit', n: 0, k: null };
  const L = learnedSub[`${family}|${sub}`];
  const n = L?.n ?? 0;
  if (n < (cfg.subMinEvents ?? 15)) return { mult: 1, status: 'inherit', n, k: L?.k ?? null };
  if (L.k < (cfg.blockBelowK ?? 0.12) && n >= (cfg.subBlockMinN ?? 25)) return { mult: 0, status: 'blocked', n, k: L.k };
  return { mult: clamp(0.35 + 0.85 * L.k, 0.35, 1.1), status: L.k >= 0.5 ? 'strong' : 'weak', n, k: L.k };
}

/**
 * How much has this market family earned the right to a bigger Turbo lot? 0 = nothing (blocked / stood down), 1 = proven.
 * A family with no track record starts small (0.15), and a city / coin / league with its own record moves it up or down.
 */
export function turboEvidence(entry, sub = null) {
  if (!entry) return 0.15;
  let e;
  switch (entry.status) {
    case 'proven': e = 1; break;
    case 'developing': e = clamp(0.35 + 0.5 * (entry.k ?? 0.5), 0.35, 0.85); break;
    case 'off': e = 0.5; break;
    case 'blocked': case 'stood-down': e = 0; break;
    default: e = 0.15; // probation
  }
  if (e > 0 && sub) e = clamp(e + (sub.status === 'strong' ? 0.1 : sub.status === 'weak' ? -0.15 : 0), 0, 1);
  return e;
}
