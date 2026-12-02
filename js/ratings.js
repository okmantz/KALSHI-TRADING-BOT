// ratings.js — historical team-strength models: a Bayesian hierarchical rating (partial pooling) and an Elo rating, plus the
// injury / lineup and starting-pitcher adjustments that feed them.
//
// Hierarchical model (per league, per season window):   margin_g = H + r_home − r_away + ε,   r_team ~ N(0, τ²),  ε ~ N(0, σ²)
//   • τ² (spread of true team strengths) is estimated from the data by empirical Bayes (ml.partialPool), so a 20-game NBA sample
//     and a 12-game NFL sample are each shrunk by exactly as much as their own noise demands — a team that is 5–0 against weak
//     opposition does NOT get its raw margin.
//   • The posterior mean is solved by coordinate descent on the ridge system (n_i + λ) r_i = Σ(opponent-adjusted margins), λ = σ²/τ²,
//     with an exponential recency weight so current form counts for more than October.
//   • Home advantage H is estimated jointly (grand mean of the home margin), not assumed.
// Elo (margin-of-victory multiplier, home advantage, season carry-over) is a second, structurally different model; the two are
// pooled in the sports ensemble and weighted by how each has actually scored.
//
// Everything is textbook: parameters are priors, NOT fitted claims about any league — the calibrator and the prediction log decide
// whether they earn the right to trade.

import { partialPool, wMedian } from './ml.js';
import { isNum, clamp, normCdf } from './util.js';

/** per-league priors: `sd` = std-dev of single-game final margin, `home` = home advantage in margin units, `k` = Elo K, `scale` = margin per 400 Elo-like points */
export const LEAGUE_PRIORS = {
  NBA: { sd: 12.0, home: 2.5, k: 20, hl: 45, unit: 'pts' }, WNBA: { sd: 11.5, home: 2.0, k: 20, hl: 25, unit: 'pts' },
  NCAAMB: { sd: 11.0, home: 3.5, k: 24, hl: 40, unit: 'pts' }, NCAAB: { sd: 11.0, home: 3.5, k: 24, hl: 40, unit: 'pts' },
  NFL: { sd: 13.5, home: 1.9, k: 20, hl: 90, unit: 'pts' }, NCAAF: { sd: 16.0, home: 2.5, k: 28, hl: 90, unit: 'pts' },
  NHL: { sd: 2.3, home: 0.15, k: 6, hl: 60, unit: 'goals' }, MLB: { sd: 4.4, home: 0.25, k: 4, hl: 60, unit: 'runs' },
  EPL: { sd: 1.65, home: 0.30, k: 20, hl: 90, unit: 'goals' }, MLS: { sd: 1.7, home: 0.35, k: 20, hl: 90, unit: 'goals' },
  UCL: { sd: 1.7, home: 0.30, k: 20, hl: 90, unit: 'goals' }, LALIGA: { sd: 1.65, home: 0.30, k: 20, hl: 90, unit: 'goals' },
  BUNDESLIGA: { sd: 1.8, home: 0.30, k: 20, hl: 90, unit: 'goals' }, SERIEA: { sd: 1.6, home: 0.28, k: 20, hl: 90, unit: 'goals' }, LIGUE1: { sd: 1.65, home: 0.30, k: 20, hl: 90, unit: 'goals' },
};
export const priorsFor = (league) => LEAGUE_PRIORS[league] || { sd: 10, home: 1, k: 20, hl: 60, unit: 'pts' };

/**
 * games: [{ home, away, hs, as, ts }] — team keys must be consistent strings. Returns
 * { teams: Map(key → {r, se, n}), home, sigma, tau, n } with ratings in margin units (0 = average team).
 */
export function fitHierarchical(games, league = '', { halfLifeDays = null, iters = 80 } = {}) {
  const P = priorsFor(league);
  const hl = (halfLifeDays ?? P.hl) * 86_400_000;
  const G = games.filter((g) => g.home && g.away && isNum(g.hs) && isNum(g.as));
  if (G.length < 4) return { teams: new Map(), home: P.home, sigma: P.sd, tau: 0, n: G.length };
  const tMax = Math.max(...G.map((g) => g.ts || 0));
  const w = G.map((g) => (g.ts && hl ? Math.pow(0.5, (tMax - g.ts) / hl) : 1));
  const margin = G.map((g) => g.hs - g.as);
  const sw = w.reduce((a, b) => a + b, 0);
  const H0 = clamp(G.reduce((s, g, i) => s + w[i] * margin[i], 0) / sw, -P.home * 2.5, P.home * 2.5); // home advantage (all teams play home and away, so the mean margin is H)
  const H = (H0 * sw + P.home * 10) / (sw + 10); // shrink toward the league prior
  const y = margin.map((m) => m - H);

  // team averages → τ² by empirical Bayes
  const acc = new Map();
  G.forEach((g, i) => {
    for (const [t, sgn] of [[g.home, 1], [g.away, -1]]) { const a = acc.get(t) || { s: 0, w: 0, n: 0 }; a.s += sgn * y[i] * w[i]; a.w += w[i]; a.n++; acc.set(t, a); }
  });
  const v = Math.max(0.25 * P.sd * P.sd, y.reduce((s, x, i) => s + w[i] * x * x, 0) / sw);
  const pp = partialPool([...acc].map(([id, a]) => ({ id, y: a.s / a.w, n: a.n, v })));
  const tau2 = Math.max(pp.tau2, 0.04 * P.sd * P.sd * 0.1); // never exactly zero
  const lambda = v / tau2;

  // coordinate descent on the ridge system
  const r = new Map([...acc.keys()].map((t) => [t, 0]));
  const nW = new Map([...acc].map(([t, a]) => [t, a.w]));
  for (let it = 0; it < iters; it++) {
    let mx = 0;
    const num = new Map([...acc.keys()].map((t) => [t, 0]));
    G.forEach((g, i) => { num.set(g.home, num.get(g.home) + w[i] * (y[i] + r.get(g.away))); num.set(g.away, num.get(g.away) + w[i] * (-y[i] + r.get(g.home))); });
    for (const [t, n] of num) { const nr = n / (nW.get(t) + lambda); mx = Math.max(mx, Math.abs(nr - r.get(t))); r.set(t, nr); }
    if (mx < 1e-7) break;
  }
  // centre on zero and compute the residual sd
  const mu = [...r.values()].reduce((a, b) => a + b, 0) / r.size;
  for (const [t, x] of r) r.set(t, x - mu);
  const res = G.map((g, i) => y[i] - (r.get(g.home) - r.get(g.away)));
  const sigma = Math.sqrt(Math.max(1e-6, res.reduce((s, e, i) => s + w[i] * e * e, 0) / sw));
  const teams = new Map([...r].map(([t, x]) => [t, { r: x, se: sigma / Math.sqrt(nW.get(t) + lambda), n: acc.get(t).n }]));
  return { teams, home: H, sigma: (sigma * G.length + P.sd * 8) / (G.length + 8), tau: Math.sqrt(tau2), n: G.length, lambda };
}

/** predicted home margin and P(home win) from a hierarchical fit (unknown team → league average with extra uncertainty) */
export function predictMargin(fit, home, away, { adjHome = 0, adjAway = 0, sdMult = 1 } = {}) {
  const h = fit.teams.get(home), a = fit.teams.get(away);
  const mu = fit.home + (h?.r ?? 0) + adjHome - (a?.r ?? 0) - adjAway;
  const se = Math.sqrt((h?.se ?? fit.tau) ** 2 + (a?.se ?? fit.tau) ** 2);
  const sd = Math.sqrt((fit.sigma * sdMult) ** 2 + se ** 2);
  return { mu, sd, se, pHome: normCdf(mu / sd), known: !!(h && a) };
}

// ------------------------------------------------------------------ Elo
/** Elo with a margin-of-victory multiplier. games must be in time order. Returns { rating: Map, n, scale } (rating 1500 = average) */
export function fitElo(games, league = '', { carry = 0.75 } = {}) {
  const P = priorsFor(league), scale = P.sd * 2.2; // margin sd → Elo scale: an Elo gap of 400 ≈ 10× odds
  const R = new Map();
  const get = (t) => (R.has(t) ? R.get(t) : 1500);
  const homeElo = (P.home / P.sd) * 400 * 0.45 + 0; // home advantage in Elo points
  let n = 0, lastSeason = null;
  for (const g of games) {
    if (!(g.home && g.away && isNum(g.hs) && isNum(g.as))) continue;
    if (g.season && lastSeason && g.season !== lastSeason) for (const [t, x] of R) R.set(t, 1500 + carry * (x - 1500)); // season carry-over
    lastSeason = g.season ?? lastSeason;
    const rh = get(g.home), ra = get(g.away);
    const exp = 1 / (1 + Math.pow(10, -(rh + (g.neutral ? 0 : homeElo) - ra) / 400));
    const m = g.hs - g.as, act = m > 0 ? 1 : m < 0 ? 0 : 0.5;
    const mov = Math.log(Math.abs(m) + 1) * (2.2 / ((Math.abs(rh - ra) * (m > 0 ? 1 : -1)) / 1000 + 2.2)); // 538-style MOV multiplier (dampens blowouts by favourites)
    const d = P.k * Math.max(0.5, Math.min(2.5, mov)) * (act - exp);
    R.set(g.home, rh + d); R.set(g.away, ra - d); n++;
  }
  return { rating: R, n, scale, homeElo };
}
export function eloWinProb(elo, home, away, neutral = false) {
  const rh = elo.rating.get(home) ?? 1500, ra = elo.rating.get(away) ?? 1500;
  return 1 / (1 + Math.pow(10, -(rh + (neutral ? 0 : elo.homeElo) - ra) / 400));
}

// ------------------------------------------------------------------ lineup / injury adjustments
/** probability a player listed with this status does not play */
export function statusOutProb(status = '') {
  const s = String(status).toLowerCase();
  if (/\bout\b|injured reserve|\bir\b|suspend|inactive|season-ending|60-day|10-day|15-day|7-day/.test(s)) return 1;
  if (/doubtful/.test(s)) return 0.85;
  if (/questionable|game.?time|gtd/.test(s)) return 0.5;
  if (/day.?to.?day|probable/.test(s)) return /probable/.test(s) ? 0.1 : 0.25;
  return 0;
}
/** value of a player to his team's margin when absent (margin units), by league and position — coarse by design */
const POS_VALUE = {
  NFL: { QB: 5.5, RB: 0.9, WR: 1.1, TE: 0.7, OL: 0.8, T: 0.8, G: 0.7, C: 0.8, DL: 0.8, DE: 1.0, DT: 0.8, LB: 0.7, CB: 0.9, S: 0.7, DB: 0.7, K: 0.3, P: 0.1, _: 0.5 },
  NCAAF: { QB: 5.0, RB: 0.8, WR: 0.9, _: 0.4 },
  NHL: { G: 0.45, C: 0.12, LW: 0.09, RW: 0.09, W: 0.09, D: 0.08, _: 0.05 },
  MLB: { SP: 0.5, P: 0.25, C: 0.12, SS: 0.12, '1B': 0.1, '2B': 0.1, '3B': 0.1, LF: 0.1, CF: 0.12, RF: 0.1, DH: 0.1, _: 0.06 },
  NBA: { G: 1.3, F: 1.3, C: 1.3, PG: 1.4, SG: 1.2, SF: 1.3, PF: 1.3, _: 1.2 },
  WNBA: { _: 1.1 }, NCAAMB: { _: 1.0 }, NCAAB: { _: 1.0 },
};
const CAP = { NFL: 9, NCAAF: 8, NHL: 0.8, MLB: 1.0, NBA: 7, WNBA: 5, NCAAMB: 5, NCAAB: 5 };
/**
 * Net margin adjustment for a team from its injury report: [{ name, pos, status }] → { adj (negative = weaker), detail:[…] }.
 * Totals are capped per league: an injury list is noisy, and the cap keeps one data glitch from rewriting a forecast.
 * NOTE: a sportsbook consensus line already prices injuries — the sports ensemble applies this only to the ratings-based components.
 */
export function injuryAdjustment(league, report = []) {
  const table = POS_VALUE[league];
  if (!table) return { adj: 0, detail: [] };
  let adj = 0;
  const detail = [];
  for (const it of report) {
    const out = statusOutProb(it.status);
    if (!out) continue;
    const pos = String(it.pos || '').toUpperCase();
    const v = (table[pos] ?? table._ ?? 0) * out;
    if (!(v > 0)) continue;
    adj -= v; detail.push({ name: it.name, pos, status: it.status, cost: +v.toFixed(2) });
  }
  const cap = CAP[league] ?? 5;
  return { adj: clamp(adj, -cap, 0), detail };
}

/** starting-pitcher effect in runs for the home team's win margin: shrink the ERA toward the league mean, convert to runs over ~6 innings */
export function pitcherEffect({ era, ip }, leagueEra = 4.2) {
  if (!isNum(era)) return 0;
  const w = clamp(isNum(ip) ? ip : 0, 0, 200);
  const shr = (era * w + leagueEra * 60) / (w + 60);
  return clamp(((leagueEra - shr) * 6) / 9, -1.4, 1.4);
}

/** median of several rating-based margin predictions (robust ensemble of ratings sources) */
export const consensusMargin = (xs) => (xs.length ? wMedian(xs) : NaN);
