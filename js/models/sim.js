// models/sim.js — live game-state simulations and exact Markov models.
//
//   tennis      exact: point → game → tiebreak → set → match (dynamic programming over the live score)
//   boN         exact: best-of-N series from a per-map / per-game win probability (esports maps, playoff series)
//   baseball    Monte-Carlo over the remaining half-innings (zero-inflated geometric runs), from the live inning/outs/score
//   basketball  Monte-Carlo over the remaining possessions (pace × efficiency), from the live clock/score
//   hockey      Monte-Carlo of Poisson goals with empty-net / overtime handling
//   football    Monte-Carlo over the remaining drives (pace from the clock, scoring rate, possession), from the live score
//
// The simulations use TEXTBOOK scoring-process parameters (documented below) — they are priors, not fitted claims. What makes them
// useful is the live state (time, score, possession, outs) and the strength gap, which come from the data feeds; the calibrator and
// the stacking weights in sportsplus.js decide how much each simulation is trusted per league.

import { rng, randn, poissonDraw } from '../ml.js';
import { clamp, isNum } from '../util.js';

// ------------------------------------------------------------------ tennis (exact)
/** P(server wins a game) from P(server wins a point) = p */
export function gameWin(p) {
  const q = 1 - p;
  const deuce = (p * p) / (p * p + q * q);
  return p ** 4 * (1 + 4 * q + 10 * q * q) + 20 * p ** 3 * q ** 3 * deuce;
}
/** P(server wins a game from point score (a,b) — points won by server / returner) */
export function gameWinFrom(p, a, b) {
  const q = 1 - p, memo = new Map();
  const deuceP = (p * p) / (p * p + q * q);
  const f = (x, y) => {
    if (x >= 4 && x - y >= 2) return 1;
    if (y >= 4 && y - x >= 2) return 0;
    if (x >= 3 && y >= 3) { if (x === y) return deuceP; return x > y ? p + q * deuceP : p * deuceP; }
    const k = x * 8 + y;
    if (memo.has(k)) return memo.get(k);
    const v = p * f(x + 1, y) + q * f(x, y + 1);
    memo.set(k, v); return v;
  };
  return f(a, b);
}
/** P(player A wins a tiebreak to 7 (win by 2); A serves first). pa = P(A wins a point on A's serve), pb = P(B wins a point on B's serve) */
export function tiebreakWin(pa, pb, a = 0, b = 0, aServesFirst = true) {
  const memo = new Map();
  const serverA = (n) => (n === 0 ? aServesFirst : Math.floor((n + 1) / 2) % 2 === 0 ? aServesFirst : !aServesFirst);
  const f = (x, y) => {
    if (x >= 7 && x - y >= 2) return 1;
    if (y >= 7 && y - x >= 2) return 0;
    if (x >= 6 && y >= 6 && x === y) { // approximate the endless tail by two-point cycles (A serves one, B serves one)
      const w = pa * (1 - pb), l = (1 - pa) * pb, t = 1 - w - l;
      return t > 0.999999 ? 0.5 : w / (w + l);
    }
    const k = x * 64 + y;
    if (memo.has(k)) return memo.get(k);
    const pWin = serverA(x + y) ? pa : 1 - pb;
    const v = pWin * f(x + 1, y) + (1 - pWin) * f(x, y + 1);
    memo.set(k, v); return v;
  };
  return f(a, b);
}
/** P(A wins the set) from games (ga, gb), A serving next? — pa/pb are point-win probabilities on own serve */
export function setWin(pa, pb, ga = 0, gb = 0, aServes = true, tiebreakAt6 = true) {
  const gA = gameWin(pa), gB = gameWin(pb), memo = new Map();
  const f = (x, y, aS) => {
    if (x >= 6 && x - y >= 2) return 1;
    if (y >= 6 && y - x >= 2) return 0;
    if (x === 7) return 1;
    if (y === 7) return 0;
    if (x === 6 && y === 6) return tiebreakAt6 ? tiebreakWin(pa, pb, 0, 0, aS) : 0.5;
    const k = (x * 16 + y) * 2 + (aS ? 1 : 0);
    if (memo.has(k)) return memo.get(k);
    const pw = aS ? gA : 1 - gB; // A wins this game
    const v = pw * f(x + 1, y, !aS) + (1 - pw) * f(x, y + 1, !aS);
    memo.set(k, v); return v;
  };
  return f(ga, gb, aServes);
}
/**
 * P(A wins the match). state: { setsA, setsB, gamesA, gamesB, aServes } (current set in progress), bestOf 3|5.
 * pa / pb = P(A / B wins a point on their own serve). Mid-game points are ignored (the feed rarely has them) — the game is taken as just starting.
 */
export function tennisMatchProb({ pa, pb, setsA = 0, setsB = 0, gamesA = 0, gamesB = 0, aServes = true, bestOf = 3 }) {
  const need = Math.ceil(bestOf / 2);
  const sNow = setWin(pa, pb, gamesA, gamesB, aServes);
  const sNew = setWin(pa, pb, 0, 0, aServes); // approximation: who serves first in later sets alternates; average the two
  const sNew2 = setWin(pa, pb, 0, 0, !aServes);
  const sFut = 0.5 * (sNew + sNew2);
  const memo = new Map();
  const f = (x, y) => {
    if (x >= need) return 1;
    if (y >= need) return 0;
    const k = x * 8 + y;
    if (memo.has(k)) return memo.get(k);
    const v = sFut * f(x + 1, y) + (1 - sFut) * f(x, y + 1);
    memo.set(k, v); return v;
  };
  return sNow * f(setsA + 1, setsB) + (1 - sNow) * f(setsA, setsB + 1);
}
/** invert: the point-win probabilities (equal serve advantage) that give a pregame match-win probability pm — bisection */
export function pointProbsForMatch(pm, { bestOf = 3, serveEdge = 0.065 } = {}) {
  let lo = -0.2, hi = 0.2;
  const win = (d) => tennisMatchProb({ pa: clamp(0.5 + serveEdge + d, 0.3, 0.9), pb: clamp(0.5 + serveEdge - d, 0.3, 0.9), bestOf });
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (win(mid) < pm) lo = mid; else hi = mid; }
  const d = (lo + hi) / 2;
  return { pa: clamp(0.5 + serveEdge + d, 0.3, 0.9), pb: clamp(0.5 + serveEdge - d, 0.3, 0.9) };
}

// ------------------------------------------------------------------ best-of-N series (exact)
/** P(A wins a best-of-N series) given per-game win probability p and the current series score */
export function boN(p, winsA = 0, winsB = 0, N = 3) {
  const need = Math.ceil(N / 2), memo = new Map();
  const f = (x, y) => {
    if (x >= need) return 1;
    if (y >= need) return 0;
    const k = x * 16 + y;
    if (memo.has(k)) return memo.get(k);
    const v = p * f(x + 1, y) + (1 - p) * f(x, y + 1);
    memo.set(k, v); return v;
  };
  return f(winsA, winsB);
}

// ------------------------------------------------------------------ baseball (Monte-Carlo)
/**
 * runs in one half-inning: zero-inflated geometric with the requested mean (textbook: ~72% of half-innings score nothing, the rest
 * average ~1.8 runs). `mean` is runs per half-inning for the batting team (league ≈ 0.5).
 */
export function halfInningRuns(r, mean) {
  const z = clamp(1 - 0.275 * Math.pow(Math.max(mean, 0.02) / 0.5, 0.9), 0.35, 0.97);
  if (r() < z) return 0;
  const m1 = Math.max(1.05, mean / (1 - z)), q = 1 / m1;
  return 1 + Math.floor(Math.log(1 - r()) / Math.log(1 - q));
}
/**
 * state: { inning, half: 'top'|'bot'|'mid'|'end', outs, lead (home − away), runnersOn }, strength: { homeRpi, awayRpi } runs per half-inning.
 * Returns { pHome, meanMargin, sdMargin }.
 */
export function simBaseball(state, { homeRpi = 0.5, awayRpi = 0.5, n = 4000, seed = 1 } = {}) {
  const r = rng(seed);
  let hw = 0, sum = 0, sum2 = 0;
  const live = state.half === 'top' || state.half === 'bot';
  const frac0 = live ? clamp((3 - (state.outs || 0)) / 3 + (state.runnersOn ? 0.15 : 0), 0.1, 1.15) : 1;
  for (let i = 0; i < n; i++) {
    let lead = state.lead, inn = state.inning, partial = frac0;
    let side = state.half === 'top' || state.half === 'end' ? 'top' : 'bot';
    if (state.half === 'end') inn++;
    for (let guard = 0; guard < 60; guard++) {
      if (side === 'top') {
        lead -= halfInningRuns(r, awayRpi * partial); partial = 1;
        if (inn >= 9 && lead > 0) break; // home ahead after the top of the 9th+: the bottom half is not played
        side = 'bot';
      } else {
        lead += halfInningRuns(r, homeRpi * partial); partial = 1;
        if (inn >= 9 && lead !== 0) break; // walk-off, or a winner after the bottom of the 9th+
        inn++; side = 'top';
      }
    }
    if (lead > 0) hw++; else if (lead === 0) hw += 0.5;
    sum += lead; sum2 += lead * lead;
  }
  const m = sum / n;
  return { pHome: hw / n, meanMargin: m, sdMargin: Math.sqrt(Math.max(0, sum2 / n - m * m)) };
}

// ------------------------------------------------------------------ basketball (Monte-Carlo, possession level)
/**
 * state: { remMin, lead (home − away), total (combined points per 48 min, from the odds O/U or league avg), marginPre (home margin per 48 min) }.
 * Possessions are Poisson around pace × remaining time; points per possession have the textbook mix (0 / 1 / 2 / 3 pts).
 */
export function simBasketball({ remMin, lead, total = 224, marginPre = 0, T = 48 }, { n = 4000, seed = 1 } = {}) {
  const r = rng(seed);
  const poss = Math.max(0, (remMin / T) * (total / 1.12 / 2)); // each team's possessions; ~1.12 pts per possession
  const effEdge = (marginPre / Math.max(total, 1)) * 0.5; // per-possession efficiency edge from the pregame margin
  let hw = 0, sum = 0, sum2 = 0;
  for (let i = 0; i < n; i++) {
    const nh = poissonDraw(r, poss), na = poissonDraw(r, poss);
    let d = lead;
    const one = (e) => { const u = r(); const p3 = 0.16 + e * 0.3, p2 = 0.40 + e * 0.8, p1 = 0.06; return u < p3 ? 3 : u < p3 + p2 ? 2 : u < p3 + p2 + p1 ? 1 : 0; };
    for (let k = 0; k < nh; k++) d += one(effEdge);
    for (let k = 0; k < na; k++) d -= one(-effEdge);
    if (d === 0) d = r() < 0.5 + effEdge ? 1 : -1; // overtime coin flip, tilted by strength
    if (d > 0) hw++;
    sum += d; sum2 += d * d;
  }
  const m = sum / n;
  return { pHome: hw / n, meanMargin: m, sdMargin: Math.sqrt(Math.max(0, sum2 / n - m * m)) };
}

// ------------------------------------------------------------------ hockey (Monte-Carlo)
export function simHockey({ remMin, lead, homeGoals60 = 3.0, awayGoals60 = 3.0, regulation = true }, { n = 4000, seed = 1 } = {}) {
  const r = rng(seed);
  let hw = 0, sum = 0, sum2 = 0;
  for (let i = 0; i < n; i++) {
    let d = lead;
    const lh = (homeGoals60 * remMin) / 60, la = (awayGoals60 * remMin) / 60;
    // trailing teams pull the goalie late: slightly more scoring for the trailing side in the last 3 minutes (small effect, textbook)
    const late = remMin < 3 && lead !== 0;
    d += poissonDraw(r, lh * (late && lead < 0 ? 1.25 : 1)) - poissonDraw(r, la * (late && lead > 0 ? 1.25 : 1));
    if (d === 0) { // overtime / shootout: roughly a coin flip tilted by relative scoring rate
      const pOt = homeGoals60 / (homeGoals60 + awayGoals60);
      d = r() < 0.5 * 0.5 + 0.5 * pOt ? 1 : -1;
    }
    if (d > 0) hw++;
    sum += d; sum2 += d * d;
  }
  const m = sum / n;
  return { pHome: hw / n, meanMargin: m, sdMargin: Math.sqrt(Math.max(0, sum2 / n - m * m)) };
}

// ------------------------------------------------------------------ football (Monte-Carlo, drive level)
/**
 * state: { remMin, lead (home − away), homeBall (true/false/null), yardsToGo (for the team with the ball, to the end zone) }, strength: margin per 60 min.
 * A drive takes ~2.3 game-minutes (incl. clock management); P(TD)=.21 P(FG)=.15 for an average offence, shifted by the strength gap.
 */
export function simFootball({ remMin, lead, homeBall = null, yardsToGo = 75, marginPre = 0 }, { n = 4000, seed = 1 } = {}) {
  const r = rng(seed);
  const shift = clamp(marginPre / 60, -0.12, 0.12); // strength per drive
  let hw = 0, sum = 0, sum2 = 0;
  for (let i = 0; i < n; i++) {
    let d = lead, t = remMin, ball = homeBall === null ? r() < 0.5 : homeBall, first = true;
    while (t > 0.2) {
      const fp = first ? clamp(1.35 - yardsToGo / 100, 0.35, 1.35) : 1; // better field position → more scoring chances
      const dir = ball ? 1 : -1, e = dir * shift;
      const u = r(), pTd = clamp((0.21 + e * 0.5) * fp, 0.03, 0.55), pFg = clamp((0.15 + e * 0.2) * (first ? Math.min(fp, 1.3) : 1), 0.02, 0.4);
      if (u < pTd) d += dir * (r() < 0.94 ? 7 : 6); else if (u < pTd + pFg) d += dir * 3;
      t -= clamp(2.3 + 0.8 * randn(r), 0.6, 6); // drive length
      ball = !ball; first = false;
    }
    if (d === 0) d = r() < 0.5 + shift ? 3 : -3; // overtime
    if (d > 0) hw++;
    sum += d; sum2 += d * d;
  }
  const m = sum / n;
  return { pHome: hw / n, meanMargin: m, sdMargin: Math.sqrt(Math.max(0, sum2 / n - m * m)) };
}

export const isSimOk = (x) => x && isNum(x.pHome) && x.pHome >= 0 && x.pHome <= 1;
