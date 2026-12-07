// models/sports.js — live win-probability for winner / spread markets using free ESPN scoreboard data.
// Margin sports (NBA/NFL/NHL/NCAA): final margin ~ Normal(lead + prior*(remaining/total), sigma*sqrt(remaining)),
// with the pregame prior taken from ESPN odds (moneyline de-vigged, else spread) or a home-advantage default.
// Baseball uses an innings-based variant; soccer uses independent Poisson goals for the remaining time.
// The parameters are textbook priors, NOT fitted here — the prediction log + model scorecard decide whether
// they earn the right to trade live.

import { normCdf, normInv, isNum, clamp, ymd } from '../util.js';
import { LEAGUES } from '../classify.js';
import { parseTickerDate } from '../kalshi.js';
import { ensembleMargin, ensembleSoccer, predictTennis, predictEsports } from './sportsplus.js';

export const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
export const tokens = (t) => [t.loc, t.name, t.displayName, t.short].map(norm).filter((x) => x.length >= 4);

function suffix(ticker) { const p = (ticker || '').split('-'); return p[p.length - 1].toUpperCase(); }

/** calendar dates (YYYY-MM-DD) a game can carry in a Kalshi ticker: its UTC, Eastern and Pacific date (the ticker convention is not documented, a late game differs between them) */
export function gameDays(g) {
  if (!isNum(g?.start)) return null;
  return new Set(['UTC', 'America/New_York', 'America/Los_Angeles'].map((tz) => ymd(new Date(g.start), tz)));
}

/**
 * The scoreboard only lists today's games, but Kalshi lists every game of a series (the same two teams on consecutive days) as its own market.
 * Matching on team names alone would price TOMORROW's game with TODAY's score — a finished game would read as a certain winner. The date in the
 * market's ticker (…-26JUN10NYYBOS-…) must therefore be one of the dates the game can carry; a market with no date in its ticker is not blocked.
 * Among several games that fit, the most specific team-name match wins ("Texas Tech" beats "Texas"), then a live game, then the closest start.
 */
export function matchGame(m, games) {
  const hay = ' ' + norm(`${m.title} ${m.subtitle} ${m.yesSub} ${m.noSub}`) + ' ';
  const best = (t) => Math.max(0, ...tokens(t).filter((tok) => hay.includes(' ' + tok + ' ')).map((tok) => tok.length));
  const day = parseTickerDate(m.event) || parseTickerDate(m.ticker);
  const dateOk = (g) => { if (!day) return true; const d = gameDays(g); return !d || d.has(day); };
  const cands = games.filter((g) => best(g.home) > 0 && best(g.away) > 0 && dateOk(g));
  if (!cands.length) return null;
  const rank = (g) => (g.state === 'in' ? 0 : g.state === 'pre' ? 1 : 2);
  const spec = (g) => best(g.home) + best(g.away);
  cands.sort((a, b) => spec(b) - spec(a) || rank(a) - rank(b) || Math.abs(a.start - (m.closeMs || a.start)) - Math.abs(b.start - (m.closeMs || b.start)));
  return cands[0];
}

/** which side does YES represent? 'home' | 'away' | 'tie' | null */
export function yesSide(m, g) {
  const ys = ' ' + norm(m.yesSub) + ' ';
  if (/\b(tie|draw)\b/.test(ys)) return 'tie';
  const best = (t) => Math.max(0, ...tokens(t).filter((tok) => ys.includes(' ' + tok + ' ')).map((tok) => tok.length));
  const sh = ys.trim() ? best(g.home) : 0, sa = ys.trim() ? best(g.away) : 0;
  if (sh > sa) return 'home'; // "Texas Tech" names Texas Tech, not Texas: the longer team-name match wins
  if (sa > sh) return 'away';
  const sfx = suffix(m.ticker);
  if (sfx === g.home.abbr.toUpperCase()) return 'home';
  if (sfx === g.away.abbr.toUpperCase()) return 'away';
  return null;
}

export function clockMinutes(g) {
  if (isNum(g.clockSec)) return g.clockSec / 60;
  const mm = /(\d+):(\d+)/.exec(g.displayClock || '');
  return mm ? +mm[1] + +mm[2] / 60 : 0;
}

export function remainingMinutes(g, L) {
  if (g.state === 'post' || g.completed) return 0;
  const total = L.periods * L.plen;
  if (g.state !== 'in') return total;
  const clock = clockMinutes(g);
  if (g.period <= L.periods) return (L.periods - g.period) * L.plen + clock;
  return clock; // overtime
}

export function priorMargin(g, L, sigmaTotal) {
  const o = g.odds;
  if (isNum(o.homeML) && isNum(o.awayML) && o.homeML !== 0 && o.awayML !== 0) {
    const imp = (ml) => (ml < 0 ? -ml / (-ml + 100) : 100 / (ml + 100));
    const ph = imp(o.homeML), pa = imp(o.awayML);
    return { m: sigmaTotal * normInv(clamp(ph / (ph + pa), 0.01, 0.99)), src: o.consensus ? 'consensus' : 'ML' };
  }
  const mm = /([A-Z]{2,5})\s*([+-]?\d+(?:\.\d+)?)/.exec(o.details || '');
  if (mm) {
    const v = Math.abs(parseFloat(mm[2]));
    if (mm[1] === g.home.abbr.toUpperCase()) return { m: v, src: 'spread' };
    if (mm[1] === g.away.abbr.toUpperCase()) return { m: -v, src: 'spread' };
  }
  if (isNum(o.spread) && (o.homeFav || o.awayFav)) return { m: o.homeFav ? Math.abs(o.spread) : -Math.abs(o.spread), src: 'spread' };
  return { m: L.home, src: 'home-adv' };
}

/** margin distribution for margin sports; returns { mu, s, rem, T, priorSrc } (home minus away) */
export function marginModel(g, L, scale = 1) {
  const sigmaTotal = L.sigmaMin * Math.sqrt(L.T) * scale;
  const pr = priorMargin(g, L, sigmaTotal);
  const rem = remainingMinutes(g, L);
  const lead = g.home.score - g.away.score;
  const frac = rem / L.T;
  return { mu: lead + pr.m * frac, s: Math.max(0.3, L.sigmaMin * scale * Math.sqrt(Math.max(rem, 0))), rem, T: L.T, priorSrc: pr.src, lead };
}

export function homeWinFromMargin({ mu, s }, final = false, lead = 0) {
  if (final) return lead > 0 ? 1 : lead < 0 ? 0 : 0.5;
  const hi = 1 - normCdf((0.5 - mu) / s);
  const tie = normCdf((0.5 - mu) / s) - normCdf((-0.5 - mu) / s);
  return hi + 0.5 * tie; // integer scores: ties go to overtime, treated as a coin flip
}

export function baseballRemaining(g) {
  const inn = g.period || 1;
  const d = (g.detail || '').toLowerCase();
  let done;
  if (d.startsWith('top')) done = 2 * (inn - 1) + 0.5;
  else if (d.startsWith('mid')) done = 2 * (inn - 1) + 1;
  else if (d.startsWith('bot')) done = 2 * (inn - 1) + 1.5;
  else if (d.startsWith('end')) done = 2 * inn;
  else done = 2 * (inn - 1) + 1;
  const remInn = Math.max(0, (18 - done) / 2);
  return inn > 9 ? 0.75 : Math.max(remInn, 0.25);
}

function poisson(k, l) { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; }
export function soccerProbs(g, scale = 1) {
  const lead = g.home.score - g.away.score;
  let rem = 90;
  if (g.state === 'post' || g.completed) rem = 0;
  else if (g.state === 'in') {
    const mm = /(\d+)/.exec(g.displayClock || '');
    const el = mm ? +mm[1] : g.period === 2 ? 60 : 20;
    rem = Math.max(1, 90 - el) + (g.period >= 2 ? 2 : 0);
  }
  if (rem === 0) return { home: lead > 0 ? 1 : 0, draw: lead === 0 ? 1 : 0, away: lead < 0 ? 1 : 0, rem };
  const lh = (1.45 * rem) / 90 * scale, la = (1.15 * rem) / 90 * scale;
  let ph = 0, pd = 0, pa = 0;
  const N = 12;
  for (let h = 0; h <= N; h++) for (let a = 0; a <= N; a++) {
    const p = poisson(h, lh) * poisson(a, la);
    const d = lead + h - a;
    if (d > 0) ph += p; else if (d === 0) pd += p; else pa += p;
  }
  const s = ph + pd + pa;
  return { home: ph / s, draw: pd / s, away: pa / s, rem };
}

export const ODDS_KEYS = {
  NBA: 'basketball_nba', WNBA: 'basketball_wnba', NCAAMB: 'basketball_ncaab', NCAAB: 'basketball_ncaab', NFL: 'americanfootball_nfl', NCAAF: 'americanfootball_ncaaf', NHL: 'icehockey_nhl', MLB: 'baseball_mlb',
  EPL: 'soccer_epl', MLS: 'soccer_usa_mls', UCL: 'soccer_uefa_champs_league', LALIGA: 'soccer_spain_la_liga', BUNDESLIGA: 'soccer_germany_bundesliga', SERIEA: 'soccer_italy_serie_a', LIGUE1: 'soccer_france_ligue_one',
};
const mlFromP = (p) => { p = clamp(p, 0.01, 0.99); return p >= 0.5 ? -Math.round((100 * p) / (1 - p)) : Math.round((100 * (1 - p)) / p); };

/** sportsbook consensus for this game (or null) — the single best free pregame predictor, so it replaces ESPN's one-book line */
async function consensusFor(g, cls, ctx) {
  const key = ctx.settings.sports.oddsApiKey, sk = ODDS_KEYS[cls.league];
  if (!key || !sk) return null;
  const evs = await ctx.sources.oddsConsensus(sk, key, ctx.settings.sports.oddsTtlMin || 20).catch(() => null);
  if (!evs) return null;
  const hit = (t, name) => tokens(t).some((tok) => norm(name).includes(tok) || tok.includes(norm(name)));
  return evs.find((e) => hit(g.home, e.home) && hit(g.away, e.away)) || null;
}

/**
 * A public scoreboard runs behind the real game, and the people on the other side of the trade may be watching it live. The extra uncertainty is
 * how much the win chance would move on one score we have not seen yet, times how likely such a score is inside the delay (about half a minute).
 */
export const FEED_LAG = { NBA: [3, 0.6], WNBA: [3, 0.55], NCAAMB: [3, 0.5], NCAAB: [3, 0.5], NFL: [7, 0.06], NCAAF: [7, 0.07], NHL: [1, 0.05], MLB: [1, 0.06] };
export function feedLagSe(league, mm, kindOfMarket = 'winner', floor = 0, sgn = 1) {
  const [pts, chance] = FEED_LAG[league] || [0, 0];
  if (!pts) return 0;
  const pAt = (d) => (kindOfMarket === 'spread' ? 1 - normCdf((Math.floor(floor) + 0.5 - sgn * (mm.mu + d)) / mm.s) : 1 - normCdf((0 - (mm.mu + d)) / mm.s));
  return (Math.sqrt(chance) * Math.abs(pAt(pts) - pAt(-pts))) / 2;
}

export async function predictSports(m, cls, ctx) {
  if (cls.league === 'ATP' || cls.league === 'WTA') return predictTennis(m, cls, ctx);
  if (cls.league === 'ESPORTS') return predictEsports(m, cls, ctx);
  const L = LEAGUES[cls.league];
  if (!L) return null;
  const games = await ctx.sources.espnScoreboard(L.path, L.q || '').catch(() => null);
  if (!games) return null;
  let g = matchGame(m, games);
  if (!g) return null;
  const gRaw = g; // ESPN's own single-book line, before any sportsbook consensus replaces it (the ensemble uses both as separate sources)
  const cons = await consensusFor(g, cls, ctx);
  if (cons) {
    const homeP = cons.drawP > 0 ? cons.homeP : cons.homeP / (cons.homeP + cons.awayP);
    g = { ...g, odds: { ...g.odds, homeML: mlFromP(homeP), awayML: mlFromP(cons.drawP > 0 ? cons.awayP : 1 - homeP), consensus: cons } };
  }
  const side = yesSide(m, g);
  if (!side) return null;
  const scale = ctx.settings.sports.sigmaScale;
  const final = g.state === 'post' || g.completed;
  const feat = { league: cls.league, game: `${g.away.abbr}@${g.home.abbr}`, state: g.state, score: `${g.away.score}-${g.home.score}`, detail: g.detail };

  if (L.kind === 'soccer') {
    const pr = soccerProbs(g, scale);
    const c = g.odds.consensus;
    if (c && g.state === 'pre') {
      const pc = side === 'tie' ? c.drawP : side === 'home' ? c.homeP : c.awayP;
      return { family: 'sports', p: clamp(pc, 0.01, 0.99), se: 0.035, tradeable: true, note: `pregame sportsbook consensus (${c.books} books)`, features: { ...feat, rem: pr.rem, prior: 'consensus', books: c.books } };
    }
    let p = side === 'tie' ? pr.draw : side === 'home' ? pr.home : pr.away;
    let ensS = null;
    if (ctx.settings.sports.ensemble !== false && g.state !== 'post') ensS = await ensembleSoccer({ g: gRaw, cls, L, scale, ctx, cons }).catch(() => null);
    if (ensS) {
      p = side === 'tie' ? ensS.draw : side === 'home' ? ensS.home : ensS.away;
      const se0 = final ? 0.01 : 0.03 + 0.05 * Math.sqrt(pr.rem / 90);
      const comps = Object.fromEntries(Object.entries(ensS.comps).map(([k, v]) => [k, +(side === 'home' ? v : side === 'away' ? 1 - v : NaN).toFixed(4)]));
      if (side !== 'tie') return { family: 'sports', p: clamp(p, 0.005, 0.995), se: Math.sqrt((0.92 * se0) ** 2 + (p * (1 - p) * ensS.disp * 1.5) ** 2), tradeable: g.state !== 'pre', note: g.state === 'pre' ? 'soccer pregame — ensemble (research until live)' : '', features: { ...feat, rem: pr.rem, ens: ensS.n, comps } };
    }
    if (g.state === 'pre' && !isNum(g.odds.homeML)) return { family: 'sports', p, se: 0.08, tradeable: false, note: 'soccer pregame prior only — research', features: { ...feat, rem: pr.rem } };
    return { family: 'sports', p, se: final ? 0.01 : 0.03 + 0.05 * Math.sqrt(pr.rem / 90), tradeable: g.state !== 'pre', note: '', features: { ...feat, rem: pr.rem } };
  }
  if (side === 'tie') return null;

  let mm;
  if (L.kind === 'baseball') {
    const remInn = final ? 0 : g.state === 'in' ? baseballRemaining(g) : 9;
    const pr = priorMargin(g, { ...L, home: L.home }, L.sigmaInn * 3 * scale);
    const lead = g.home.score - g.away.score;
    mm = { mu: lead + pr.m * (remInn / 9), s: Math.max(0.3, L.sigmaInn * scale * Math.sqrt(remInn)), rem: remInn, T: 9, priorSrc: pr.src, lead };
  } else mm = marginModel(g, L, scale);

  let pHome = homeWinFromMargin(mm, final, mm.lead);
  let p, se;
  const frac = final ? 0 : Math.sqrt(clamp(mm.rem / mm.T, 0, 1));
  se = final ? 0.01 : (L.kind === 'baseball' ? 0.03 : 0.015) + 0.045 * frac;
  let ens = null;
  if (!final && ctx.settings.sports.ensemble !== false) ens = await ensembleMargin({ g, gRaw, cls, L, scale, ctx, cons: g.odds.consensus }).catch(() => null);
  if (ens) { mm = { ...mm, mu: ens.mu, s: Math.max(0.3, ens.s) }; pHome = ens.pHome; se = Math.sqrt((0.92 * se) ** 2 + (pHome * (1 - pHome) * ens.disp) ** 2); }
  if (cls.market === 'spread') {
    if (m.floor === null) return null;
    const thr = Math.floor(m.floor) + 0.5; // "wins by over X"  → margin_int >= floor(X)+1
    const sgn = side === 'home' ? 1 : -1;
    const mu = sgn * mm.mu, s = mm.s;
    p = final ? ((sgn * mm.lead) > m.floor ? 1 : 0) : 1 - normCdf((thr - mu) / s);
    se += 0.01;
  } else p = side === 'home' ? pHome : 1 - pHome;

  if (g.state === 'in' && !final) se = Math.hypot(se, feedLagSe(cls.league, mm, cls.market, m.floor, side === 'home' ? 1 : -1));
  const preNoOdds = g.state === 'pre' && mm.priorSrc === 'home-adv';
  if (preNoOdds) se = Math.max(se, 0.07);
  if (mm.priorSrc === 'consensus' && g.state === 'pre') se = Math.min(se, 0.035); // book consensus is well calibrated before the game starts
  return {
    family: 'sports', p: clamp(p, 0.001, 0.999), se,
    tradeable: !(g.state === 'pre' && se > 0.05),
    note: g.state === 'pre' ? `pregame (${mm.priorSrc})` : final ? 'game final — stale-quote candidate' : '',
    features: { ...feat, rem: +mm.rem.toFixed(1), mu: +mm.mu.toFixed(2), s: +mm.s.toFixed(2), prior: mm.priorSrc, books: g.odds.consensus?.books, ...(ens ? { ens: ens.n, pace: +ens.pace.toFixed(2), lineup: ens.injuries?.length ? ens.injuries : undefined, ensNote: ens.notes?.[0], ...(cls.market !== 'spread' ? { comps: Object.fromEntries(Object.entries(ens.comps).map(([k, v]) => [k, +(side === 'home' ? v : 1 - v).toFixed(4)])) } : {}) } : {}) },
  };
}
