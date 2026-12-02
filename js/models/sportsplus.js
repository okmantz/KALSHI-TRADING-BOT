// models/sportsplus.js — the sports intelligence layer on top of the live game-state model in sports.js.
//
// For every game the bot assembles several INDEPENDENT forecasts of the home side's win probability, each with its own information:
//     consensus  de-vigged average of many sportsbooks (Odds API, optional key)            — the sharpest pregame input
//     espn       ESPN's single-book line                                                    — always free
//     ratings    Bayesian hierarchical team strengths from the season's results + injuries/lineups + starting pitcher
//     elo        Elo with margin-of-victory                                                 — structurally different from the above
//     sim        Monte-Carlo of the live game state (possessions / drives / half-innings)  — process model, ignores the lines
//     cross      Polymarket's price for the same game (optional)                           — an independent crowd
// Each is pushed through the live state (time left, score, pace) so they are comparable, then combined by weighted logit pooling.
// Weights start as sensible priors and are re-fitted per league by stacking on the bot's own settled predictions (ml.stackWeights),
// so a source that has been misleading in one league loses its say there. The spread between the sources becomes the model's
// standard error: when independent sources disagree, the bot knows it does not know.
//
// Injuries are applied ONLY to the rating-based components — a sportsbook line already prices them, and double-counting is a classic
// way to lose. Player-prop and tennis / esports adapters live at the bottom of this file.

import { logitPool, sigmoid, logit, stackWeights } from '../ml.js';
import { fitHierarchical, predictMargin, fitElo, eloWinProb, injuryAdjustment, pitcherEffect, priorsFor } from '../ratings.js';
import { simBaseball, simBasketball, simHockey, simFootball, tennisMatchProb, pointProbsForMatch, boN } from './sim.js';
import { priorMargin, remainingMinutes, baseballRemaining, soccerProbs, homeWinFromMargin, norm, tokens, clockMinutes } from './sports.js';
import { LEAGUES } from '../classify.js';
import { normCdf, normInv, clamp, isNum, ymd, num } from '../util.js';

const LOOKBACK_DAYS = { NBA: 130, WNBA: 90, NCAAMB: 100, NCAAB: 100, NFL: 170, NCAAF: 120, NHL: 130, MLB: 75, EPL: 220, MLS: 220, UCL: 220, LALIGA: 220, BUNDESLIGA: 220, SERIEA: 220, LIGUE1: 220 };
const AVG_TOTAL = { NBA: 226, WNBA: 162, NCAAMB: 140, NCAAB: 140, NFL: 46, NCAAF: 55, NHL: 6.0, MLB: 8.6 };
const DEFAULT_W = { consensus: 3.0, espn: 1.2, ratings: 1.5, elo: 0.8, sim: 1.0, cross: 1.5, analytic: 0.7 };
const MIN = 60_000;

const ymdCompact = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');

// ------------------------------------------------------------------ data: ratings, Elo, injuries
async function leagueModels(league, L, ctx) {
  const days = LOOKBACK_DAYS[league] || 120;
  return ctx.sources.memo(`ratings|${league}`, 6 * 3600_000, async () => {
    const end = ctx.now(), start = end - days * 86_400_000;
    const games = await ctx.sources.espnSeason(L.path, ymdCompact(start), ymdCompact(end), L.q || '');
    if (games.length < 30) return null;
    return { hier: fitHierarchical(games, league), elo: fitElo(games, league), n: games.length };
  }).catch(() => null);
}
async function injuriesFor(L, ctx) { return ctx.sources.espnInjuries(L.path).catch(() => null); }

// ------------------------------------------------------------------ live conversion helpers
/** pace multiplier on the remaining scoring variance: blend the pregame total with the pace seen so far */
export function paceMult(g, L, league) {
  const base = AVG_TOTAL[league];
  const tot = g.odds?.overUnder;
  if (!base) return 1;
  const prior = isNum(tot) && tot > 0 ? tot : base;
  let r = prior / base; // pregame: a high-total game has more variance in the margin
  if (g.state === 'in' && L.T) {
    const rem = L.kind === 'baseball' ? baseballRemaining(g) / 9 * L.T : remainingMinutes(g, L);
    const el = clamp(1 - rem / L.T, 0.02, 1), seen = g.home.score + g.away.score;
    const obs = clamp(seen / (prior * el), 0.7, 1.35);
    const w = Math.min(0.6, el);
    r = r * ((1 - w) + w * obs);
  }
  return clamp(Math.sqrt(r), 0.75, 1.3);
}

/** home win probability + equivalent mean margin for a prior margin `priorM` (home minus away, in the league's margin unit) */
export function liveFromPrior(g, L, priorM, scale = 1, pace = 1) {
  const final = g.state === 'post' || g.completed;
  const lead = g.home.score - g.away.score;
  if (final) return { p: lead > 0 ? 1 : lead < 0 ? 0 : 0.5, mu: lead, s: 0.3, rem: 0 };
  let mu, s, rem, T;
  if (L.kind === 'baseball') { rem = g.state === 'in' ? baseballRemaining(g) : 9; T = 9; mu = lead + priorM * (rem / T); s = Math.max(0.3, L.sigmaInn * scale * pace * Math.sqrt(rem)); }
  else { rem = remainingMinutes(g, L); T = L.T; mu = lead + priorM * (rem / T); s = Math.max(0.3, L.sigmaMin * scale * pace * Math.sqrt(Math.max(rem, 0))); }
  return { p: homeWinFromMargin({ mu, s }, false, lead), mu, s, rem, T };
}
const sigmaTotalOf = (L, scale = 1) => (L.kind === 'baseball' ? L.sigmaInn * 3 : L.sigmaMin * Math.sqrt(L.T)) * scale;

// ------------------------------------------------------------------ the ensemble for margin sports + baseball
/**
 * Returns { pHome, mu, s, comps:{name: pHome}, weights, se, notes[] } or null when fewer than two independent sources exist.
 */
export async function ensembleMargin({ g, gRaw = g, cls, L, scale, ctx, cons }) {
  const league = cls.league, final = g.state === 'post' || g.completed;
  if (final) return null;
  const pace = ctx.settings.sports.pace === false ? 1 : paceMult(g, L, league);
  const sig = sigmaTotalOf(L, scale);
  const comps = {}, priors = {}, notes = [];

  // 1) sportsbook consensus / 2) ESPN line — priors from the market side
  if (cons) { const pr = priorMargin(g, L, sig); if (pr.src === 'consensus') priors.consensus = pr.m; }
  { const raw = { ...gRaw, odds: { ...gRaw.odds, consensus: undefined } }; const pr = priorMargin(raw, L, sig); if (pr.src === 'ML' || pr.src === 'spread') priors.espn = pr.m; }

  // 3) ratings (+ injuries + pitcher) and 4) Elo
  const mod = ctx.settings.sports.ratings === false ? null : await leagueModels(league, L, ctx);
  let inj = null, injDetail = null;
  if (mod) {
    const abH = g.home.abbr.toUpperCase(), abA = g.away.abbr.toUpperCase();
    const known = mod.hier.teams.has(abH) && mod.hier.teams.has(abA);
    if (known) {
      const ij = ctx.settings.sports.injuries === false ? null : await injuriesFor(L, ctx);
      const hi = ij?.get(abH) ? injuryAdjustment(league, ij.get(abH)) : { adj: 0, detail: [] }, ai = ij?.get(abA) ? injuryAdjustment(league, ij.get(abA)) : { adj: 0, detail: [] };
      inj = { home: hi.adj, away: ai.adj };
      injDetail = [...hi.detail.map((d) => ({ ...d, team: abH })), ...ai.detail.map((d) => ({ ...d, team: abA }))].slice(0, 6);
      let pitch = 0;
      if (L.kind === 'baseball' && g.home.pitcher && g.away.pitcher) pitch = pitcherEffect(g.home.pitcher) - pitcherEffect(g.away.pitcher);
      const lineupAdj = hi.adj - ai.adj + pitch * (g.state === 'in' ? clamp(baseballRemaining(g) / 9, 0, 1) : 1);
      const pm = predictMargin(mod.hier, abH, abA, { adjHome: 0, adjAway: 0 });
      priors.ratings = pm.mu + lineupAdj;
      const pe = eloWinProb(mod.elo, abH, abA, g.neutral);
      // Elo → margin prior, then the same lineup adjustment
      priors.elo = sig * normInv(clamp(pe, 0.02, 0.98)) + lineupAdj;
      if (injDetail.length) notes.push(`lineup: ${injDetail.map((d) => `${d.team} ${d.name || d.pos} ${d.status}`).join('; ')}`);
    }
  }

  const live = {};
  for (const [k, pm] of Object.entries(priors)) { live[k] = liveFromPrior(g, L, pm, scale, pace); comps[k] = live[k].p; }

  // 5) Monte-Carlo of the live state, driven by the average of the available priors (a process model, independent of the market's live price)
  const pri = Object.values(priors);
  if (g.state === 'in' && pri.length && ctx.settings.sports.simulate !== false) {
    const pm = pri.reduce((a, b) => a + b, 0) / pri.length, seed = (parseInt(g.id, 10) || 7) * 31 + Math.floor(ctx.now() / MIN);
    let r = null;
    const rem = L.kind === 'baseball' ? 0 : remainingMinutes(g, L);
    const lead = g.home.score - g.away.score;
    if (L.kind === 'baseball') {
      const b = (String(g.detail || '').toLowerCase());
      const half = b.startsWith('top') ? 'top' : b.startsWith('bot') ? 'bot' : b.startsWith('mid') ? 'mid' : b.startsWith('end') ? 'end' : 'top';
      const sit = g.situation || {};
      const rpi = 0.5 * clamp((AVG_TOTAL.MLB || 8.6) / 8.6 * (isNum(g.odds?.overUnder) ? g.odds.overUnder / 8.6 : 1), 0.7, 1.4);
      const d = clamp(pm / 9, -0.15, 0.15); // run-per-inning edge from the prior margin
      r = simBaseball({ inning: g.period || 1, half, outs: isNum(sit.outs) ? sit.outs : 0, lead, runnersOn: !!(sit.onFirst || sit.onSecond || sit.onThird) }, { homeRpi: rpi + d, awayRpi: rpi - d, seed });
    } else if (cls.league === 'NBA' || cls.league === 'WNBA' || cls.league === 'NCAAMB' || cls.league === 'NCAAB') {
      const total = isNum(g.odds?.overUnder) && g.odds.overUnder > 0 ? g.odds.overUnder : AVG_TOTAL[league];
      r = simBasketball({ remMin: rem, lead, total: total * (L.T / 48), marginPre: pm * (48 / L.T), T: L.T }, { seed });
    } else if (cls.league === 'NHL') {
      const tot = isNum(g.odds?.overUnder) && g.odds.overUnder > 0 ? g.odds.overUnder : 6.0;
      r = simHockey({ remMin: rem, lead, homeGoals60: Math.max(0.5, tot / 2 + pm / 2), awayGoals60: Math.max(0.5, tot / 2 - pm / 2) }, { seed });
    } else if (cls.league === 'NFL' || cls.league === 'NCAAF') {
      const sit = g.situation || {};
      const homeBall = sit.possession ? String(sit.possession) === String(g.home.id) : null;
      r = simFootball({ remMin: rem, lead, homeBall, yardsToGo: isNum(sit.yardLine) ? 100 - sit.yardLine : 75, marginPre: pm }, { seed });
    }
    if (r) { comps.sim = clamp(r.pHome, 0.005, 0.995); live.sim = { p: comps.sim, mu: r.meanMargin, s: r.sdMargin }; }
  }
  if (Object.keys(comps).length < 2) return null;

  // weights: learned per-league stacking (ctx.stack), else priors; live games shift weight from pregame lines to the process models
  const learned = ctx.stack?.[league];
  const w = {};
  for (const k of Object.keys(comps)) {
    let x = learned?.w?.[k] ?? DEFAULT_W[k] ?? 1;
    if (g.state === 'in' && !learned) { if (k === 'sim') x *= 1.6; if (k === 'consensus' || k === 'espn') x *= 0.8; }
    w[k] = x;
  }
  const names = Object.keys(comps), pHome = logitPool(names.map((k) => comps[k]), names.map((k) => w[k]));
  // dispersion → standard error (disagreement between independent sources is genuine uncertainty)
  const lg = names.map((k) => logit(comps[k])), mean = lg.reduce((a, b) => a + b, 0) / lg.length;
  const disp = Math.sqrt(lg.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, lg.length - 1));
  // equivalent mean margin (for spreads): the margin at which the pooled probability is reproduced with the weighted-average spread
  const sAvg = names.reduce((a, k) => a + (live[k]?.s ?? 0) * w[k], 0) / names.reduce((a, k) => a + w[k], 0);
  const muEq = sAvg * normInv(clamp(pHome, 0.001, 0.999)) + 0.0;
  return { pHome, mu: muEq, s: sAvg, comps, weights: w, disp, notes, injuries: injDetail, n: names.length, pace };
}

// ------------------------------------------------------------------ soccer ensemble
function soccerWith(g, lh90, la90, scale = 1) {
  const lead = g.home.score - g.away.score;
  let rem = 90;
  if (g.state === 'post' || g.completed) rem = 0;
  else if (g.state === 'in') { const mm = /(\d+)/.exec(g.displayClock || ''); const el = mm ? +mm[1] : g.period === 2 ? 60 : 20; rem = Math.max(1, 90 - el) + (g.period >= 2 ? 2 : 0); }
  if (rem === 0) return { home: lead > 0 ? 1 : 0, draw: lead === 0 ? 1 : 0, away: lead < 0 ? 1 : 0, rem };
  const lh = (lh90 * rem) / 90 * scale, la = (la90 * rem) / 90 * scale;
  const pois = (k, l) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };
  let ph = 0, pd = 0, pa = 0;
  for (let h = 0; h <= 12; h++) for (let a = 0; a <= 12; a++) { const p = pois(h, lh) * pois(a, la), d = lead + h - a; if (d > 0) ph += p; else if (d === 0) pd += p; else pa += p; }
  const t = ph + pd + pa;
  return { home: ph / t, draw: pd / t, away: pa / t, rem };
}
export async function ensembleSoccer({ g, cls, L, scale, ctx, cons }) {
  const league = cls.league, comps = { analytic: soccerProbs(g, scale) }, notes = [];
  if (cons && g.state === 'pre') comps.consensus = { home: cons.homeP, draw: cons.drawP, away: cons.awayP };
  const mod = ctx.settings.sports.ratings === false ? null : await leagueModels(league, L, ctx);
  const abH = g.home.abbr.toUpperCase(), abA = g.away.abbr.toUpperCase();
  if (mod && mod.hier.teams.has(abH) && mod.hier.teams.has(abA)) {
    const pm = predictMargin(mod.hier, abH, abA);
    const tot = isNum(g.odds?.overUnder) && g.odds.overUnder > 0.5 ? g.odds.overUnder : 2.7;
    const mu = clamp(pm.mu, -2.2, 2.2);
    comps.ratings = soccerWith(g, Math.max(0.25, (tot + mu) / 2), Math.max(0.25, (tot - mu) / 2), scale);
  }
  if (isNum(g.odds?.homeML) && isNum(g.odds?.awayML) && g.state === 'pre') {
    const imp = (ml) => (ml < 0 ? -ml / (-ml + 100) : 100 / (ml + 100)), ph = imp(g.odds.homeML), pa = imp(g.odds.awayML), pdw = 0.27, sc = (1 - pdw) / (ph + pa);
    comps.espn = { home: ph * sc, draw: pdw, away: pa * sc };
  }
  const names = Object.keys(comps);
  if (names.length < 2) return null;
  const learned = ctx.stack?.[league];
  const w = names.map((k) => learned?.w?.[k] ?? DEFAULT_W[k] ?? 1);
  const out = {};
  let tot = 0;
  for (const o of ['home', 'draw', 'away']) { out[o] = logitPool(names.map((k) => clamp(comps[k][o], 0.003, 0.997)), w); tot += out[o]; }
  for (const o of ['home', 'draw', 'away']) out[o] /= tot;
  const spread = Math.max(...names.map((k) => comps[k].home)) - Math.min(...names.map((k) => comps[k].home));
  return { ...out, comps: Object.fromEntries(names.map((k) => [k, comps[k].home])), weights: Object.fromEntries(names.map((k, i) => [k, w[i]])), disp: spread / 2, notes, n: names.length };
}

// ------------------------------------------------------------------ learned stacking weights (called by the engine from the prediction log)
/** rows = logged predictions with `comps` (YES-side probabilities per source) and a 0/1 result, grouped by league */
export function fitStackWeights(preds, { minRows = 25 } = {}) {
  const by = new Map();
  for (const r of preds) {
    if (!(r.result === 0 || r.result === 1) || !r.comps || r.family !== 'sports' || !r.sub) continue;
    (by.get(r.sub) || by.set(r.sub, new Map()).get(r.sub)).set(r.ticker, r); // one row per ticker
  }
  const out = {};
  for (const [lg, rows] of by) {
    const list = [...rows.values()];
    if (list.length < minRows) continue;
    const names = [...new Set(list.flatMap((r) => Object.keys(r.comps)))];
    const data = list.map((r) => ({ ps: names.map((k) => (isNum(r.comps[k]) ? r.comps[k] : NaN)), y: r.result }));
    const { w, n, fitted } = stackWeights(data, names.length, { prior: names.map((k) => DEFAULT_W[k] ?? 1), strength: 25 });
    if (fitted) out[lg] = { n, w: Object.fromEntries(names.map((k, i) => [k, w[i] * names.length])) }; // scaled so the pooled weights stay O(1)
  }
  return out;
}

// ------------------------------------------------------------------ tennis
const lastName = (n) => norm(n).split(' ').filter(Boolean).slice(-1)[0] || '';
function playerHit(txt, p) { const ln = lastName(p.name); return ln.length >= 3 && (' ' + txt + ' ').includes(' ' + ln + ' '); }
export function matchTennis(m, matches) {
  const hay = norm(`${m.title} ${m.subtitle} ${m.yesSub} ${m.noSub}`);
  const c = matches.filter((x) => playerHit(hay, x.a) && playerHit(hay, x.b));
  c.sort((x, y) => (x.state === 'in' ? 0 : x.state === 'pre' ? 1 : 2) - (y.state === 'in' ? 0 : y.state === 'pre' ? 1 : 2));
  return c[0] || null;
}
/** ranking-based pregame prior (textbook: P = σ(0.35·ln(rank_b / rank_a)) — #1 vs #50 ≈ 80%) */
export function rankPrior(ra, rb) { if (!(ra > 0 && rb > 0)) return null; return sigmoid(0.35 * Math.log(rb / ra)); }

export async function predictTennis(m, cls, ctx) {
  const tour = cls.league === 'WTA' ? 'wta' : 'atp';
  const matches = await ctx.sources.espnTennis(tour).catch(() => null);
  if (!matches?.length) return null;
  const mt = matchTennis(m, matches);
  if (!mt) return null;
  const ys = norm(m.yesSub);
  const side = playerHit(ys, mt.a) && !playerHit(ys, mt.b) ? 'a' : playerHit(ys, mt.b) && !playerHit(ys, mt.a) ? 'b' : null;
  if (!side) return null;
  const pa0 = rankPrior(mt.a.rank, mt.b.rank);
  const feat = { league: cls.league, game: `${mt.a.name} v ${mt.b.name}`, state: mt.state, sets: mt.sets.map((s) => s.join('-')).join(' '), rankA: mt.a.rank, rankB: mt.b.rank };
  if (mt.completed || mt.state === 'post') {
    const aWon = mt.a.winner || (mt.sets.length && mt.sets.filter((s) => s[0] > s[1]).length > mt.sets.filter((s) => s[0] < s[1]).length);
    const p = (side === 'a') === !!aWon ? 0.995 : 0.005;
    return { family: 'sports', p, se: 0.01, tradeable: true, note: 'match final — stale-quote candidate', features: feat };
  }
  if (pa0 === null) return null; // no prior at all → do not guess
  const bestOf = mt.bestOf >= 5 ? 5 : 3;
  const { pa, pb } = pointProbsForMatch(clamp(pa0, 0.03, 0.97), { bestOf });
  // completed sets and current-set games from the line score (the last set row is in progress while the match is live)
  let setsA = 0, setsB = 0, gA = 0, gB = 0;
  const rows = mt.sets;
  rows.forEach(([x, y], i) => {
    const last = i === rows.length - 1 && mt.state === 'in';
    const done = !last && (Math.max(x, y) >= 6 && Math.abs(x - y) >= 2 || Math.max(x, y) >= 7);
    if (done) { if (x > y) setsA++; else setsB++; } else { gA = x; gB = y; }
  });
  const live = mt.state === 'in';
  const pA = live ? 0.5 * (tennisMatchProb({ pa, pb, setsA, setsB, gamesA: gA, gamesB: gB, aServes: true, bestOf }) + tennisMatchProb({ pa, pb, setsA, setsB, gamesA: gA, gamesB: gB, aServes: false, bestOf })) : clamp(pa0, 0.03, 0.97);
  const p = side === 'a' ? pA : 1 - pA;
  const progress = live ? clamp((setsA + setsB + (gA + gB) / 12) / (bestOf === 5 ? 4 : 2.5), 0, 1) : 0;
  const se = live ? 0.04 + 0.05 * (1 - progress) : 0.09; // pregame prior is rank-only: wide
  return { family: 'sports', p: clamp(p, 0.005, 0.995), se, tradeable: live, note: live ? '' : 'tennis pregame is rank-only — research', features: { ...feat, bestOf, setsA, setsB, gA, gB } };
}

// ------------------------------------------------------------------ esports (optional PandaScore key)
export async function predictEsports(m, cls, ctx) {
  const key = ctx.settings.sports.pandascoreKey;
  if (!key) return null;
  const [run, up] = await Promise.all([ctx.sources.pandaMatches('running', key).catch(() => null), ctx.sources.pandaMatches('upcoming', key).catch(() => null)]);
  const all = [...(run || []), ...(up || [])];
  if (!all.length) return null;
  const hay = norm(`${m.title} ${m.subtitle} ${m.yesSub}`);
  const hit = (t) => { const n = norm(t.name), a = norm(t.acronym); return (n.length >= 3 && hay.includes(n)) || (a.length >= 3 && (' ' + hay + ' ').includes(' ' + a + ' ')); };
  const mt = all.find((x) => hit(x.a) && hit(x.b));
  if (!mt) return null;
  const ys = norm(m.yesSub);
  const side = hit2(ys, mt.a) && !hit2(ys, mt.b) ? 'a' : hit2(ys, mt.b) && !hit2(ys, mt.a) ? 'b' : null;
  if (!side) return null;
  // Elo from this feed's recent finished matches
  const past = await ctx.sources.pandaMatches('past', key).catch(() => null);
  const elo = await ctx.sources.memo(`panda-elo|${mt.game}`, 3600_000, async () => {
    const rows = (past || []).filter((x) => x.completed && x.winnerId && (!mt.game || x.game === mt.game)).sort((p, q) => p.start - q.start).map((x) => ({ home: String(x.a.id), away: String(x.b.id), hs: x.winnerId === x.a.id ? 1 : 0, as: x.winnerId === x.b.id ? 1 : 0, ts: x.start }));
    return { elo: fitElo(rows.map((r) => ({ ...r, hs: r.hs * 3, as: r.as * 3 })), 'EPL'), n: rows.length };
  }).catch(() => null);
  if (!elo || elo.n < 40) return { family: 'sports', p: 0.5, se: 0.2, tradeable: false, note: 'esports: not enough match history for ratings — research only', features: { league: 'ESPORTS', game: `${mt.a.name} v ${mt.b.name}` } };
  const e = elo.elo, ra = e.rating.get(String(mt.a.id)) ?? 1500, rb = e.rating.get(String(mt.b.id)) ?? 1500;
  const pMap = 1 / (1 + Math.pow(10, -(ra - rb) / 400)), N = mt.bestOf >= 5 ? 5 : mt.bestOf >= 3 ? 3 : 1;
  const pA = boN(clamp(pMap, 0.05, 0.95), mt.scoreA, mt.scoreB, N);
  const p = side === 'a' ? pA : 1 - pA;
  return { family: 'sports', p: clamp(p, 0.01, 0.99), se: mt.state === 'in' ? 0.07 : 0.1, tradeable: mt.state === 'in', note: mt.state === 'in' ? '' : 'esports pregame is rating-only — research', features: { league: 'ESPORTS', game: `${mt.a.acronym || mt.a.name} v ${mt.b.acronym || mt.b.name}`, bestOf: N, score: `${mt.scoreA}-${mt.scoreB}`, pMap: +pMap.toFixed(3) } };
}
function hit2(txt, t) { const n = norm(t.name), a = norm(t.acronym); return (n.length >= 3 && txt.includes(n)) || (a.length >= 3 && (' ' + txt + ' ').includes(' ' + a + ' ')); }

// ------------------------------------------------------------------ player-level projections (prop markets)
/**
 * Project a counting stat for one player in one game from his recent log. games: [{ min, stat, ts }] newest last.
 * Rate per minute is an exponentially weighted mean shrunk toward `prior` (league average rate for the position) by n/(n+k);
 * minutes are projected from recent minutes (and zeroed / scaled by injury status). The count is Normal(mean, var) with var from
 * the player's own game-to-game spread (floored at Poisson) — P(over line) = P(X > line).
 */
export function projectPlayerStat({ games, line, priorRate, injuryStatus = '', halfLifeGames = 8, k = 6, minutesCap = null, paceMult: pm = 1 }) {
  const g = games.filter((x) => isNum(x.min) && x.min > 3 && isNum(x.stat));
  if (g.length < 5) return null;
  const n = g.length;
  const w = g.map((_, i) => Math.pow(0.5, (n - 1 - i) / halfLifeGames));
  const sw = w.reduce((a, b) => a + b, 0);
  const minProj = Math.min(minutesCap ?? 99, g.reduce((s, x, i) => s + w[i] * x.min, 0) / sw);
  const rate = g.reduce((s, x, i) => s + w[i] * x.stat, 0) / g.reduce((s, x, i) => s + w[i] * x.min, 0);
  const shr = priorRate > 0 ? (rate * n + priorRate * k) / (n + k) : rate;
  const out = (() => { const s = String(injuryStatus).toLowerCase(); return /\bout\b/.test(s) ? 1 : /doubtful/.test(s) ? 0.85 : /questionable|game.?time/.test(s) ? 0.4 : 0; })();
  const mean = shr * minProj * pm;
  const resid = g.map((x) => x.stat - (x.min * shr));
  const v = Math.max(mean, resid.reduce((s, r) => s + r * r, 0) / Math.max(1, n - 1)) * 1.0;
  const sd = Math.sqrt(v);
  const pOver = 1 - normCdf((Math.floor(line) + 0.5 - mean) / sd);
  const pPlay = 1 - out;
  return { mean, sd, pOver: pPlay * pOver, pPlay, minProj, rate: shr, n };
}
