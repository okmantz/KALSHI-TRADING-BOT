// models/wxplus.js — the weather intelligence layer: what the forecast models have actually been doing, and how much to trust
// them at THIS lead time.
//
//   • ForecastTracker   remembers every forecast the bot has seen (per city / climate day / high-or-low), so it can measure
//       - revisions        how far and how fast the forecast has moved (a forecast that keeps lurching is less trustworthy)
//       - model bias       each ensemble system's average error per city, learned from settled days → bias-corrected before pooling
//       - lead-time error  the forecast error actually observed at 3 h, 6 h, 12 h, 24 h … before the extreme (24 h accuracy is NOT 6 h accuracy)
//   • leadSigma()       forecast standard deviation as a continuous function of HOURS to the daily extreme, prior + learned
//   • disagreement()    spread between independent model systems (GFS vs ECMWF vs ICON …) → extra uncertainty when they disagree
//   • nowcast()         for a day in progress: persistence of the current departure from forecast (a bust at 11 am usually persists to 3 pm)
//
// All learned quantities are shrunk toward textbook priors by n/(n+k) — with no history the tracker returns the prior and never
// invents information. State is a plain JSON object persisted by the engine (store kv 'fcTrack').

import { madSigma } from '../ml.js';
import { clamp, isNum } from '../util.js';
import { leadBucket, LEAD_EDGES } from '../calibrator.js';

/** prior forecast σ (°F) vs hours before the daily extreme — textbook, piecewise-linear; replaced by data as the tracker learns */
const SIGMA_PRIOR = [[0, 0.5], [3, 0.7], [6, 0.95], [12, 1.4], [24, 2.0], [48, 2.8], [72, 3.5], [96, 4.2], [168, 5.5]];
export function priorSigma(h) {
  h = Math.max(0, h);
  for (let i = 1; i < SIGMA_PRIOR.length; i++) {
    const [h1, s1] = SIGMA_PRIOR[i];
    if (h <= h1) { const [h0, s0] = SIGMA_PRIOR[i - 1]; return s0 + ((s1 - s0) * (h - h0)) / (h1 - h0); }
  }
  return SIGMA_PRIOR[SIGMA_PRIOR.length - 1][1];
}

/** hours from `now` to the typical time of the daily extreme (high ≈ 3:30 pm, low ≈ 6:30 am local standard time) */
export function hoursToExtreme(date, dir, now, winStartMs) {
  const at = winStartMs + (dir === 'high' ? 15.5 : 6.5) * 3_600_000;
  return Math.max(0, (at - now) / 3_600_000);
}

const KEEP = 160; // forecast snapshots kept per (city, day, dir)

export class ForecastTracker {
  constructor(state = null) {
    this.s = state && state.v === 1 ? state : { v: 1, series: {}, err: {}, bias: {}, settled: {} };
    this.s.skill ||= {}; // v6.7: per model system, per lead bucket: errors (actual − forecast) → learned weight in the pool
  }
  toJSON() { return this.s; }

  /** record a forecast snapshot: mu = pooled forecast of the extreme, models = { name: mean }, h = hours to the extreme */
  record(city, date, dir, { ts, mu, spread, models = {}, h, station = null, tz = null }) {
    const k = `${city}|${date}|${dir}`;
    if (station && tz) (this.s.meta ||= {})[k] = { st: station, tz };
    const arr = (this.s.series[k] ||= []);
    const last = arr[arr.length - 1];
    if (last && ts - last.ts < 10 * 60_000) return;
    arr.push({ ts, mu: +mu.toFixed(2), sd: +(spread || 0).toFixed(2), h: +h.toFixed(1), m: Object.fromEntries(Object.entries(models).map(([a, b]) => [a, +b.toFixed(2)])) });
    if (arr.length > KEEP) arr.splice(0, arr.length - KEEP);
    this._prune(ts);
  }
  _prune(now) {
    const keys = Object.keys(this.s.series);
    if (keys.length < 400) return;
    for (const k of keys) { const a = this.s.series[k]; if (a.length && now - a[a.length - 1].ts > 10 * 86_400_000) delete this.s.series[k]; }
  }

  /** days that have a station on file and are not settled yet: [{ key, city, date, dir, st, tz }] */
  pending() {
    const out = [];
    for (const [k, m] of Object.entries(this.s.meta || {})) {
      if (this.s.settled[k] || !this.s.series[k]) continue;
      const [city, date, dir] = k.split('|');
      out.push({ key: k, city, date, dir, st: m.st, tz: m.tz });
    }
    return out;
  }

  /** how far has the forecast for this day moved? → { d1, d6, d24, vol, n } (°F; positive = warmer). Uses the stored snapshots only. */
  revisions(city, date, dir, now) {
    const a = this.s.series[`${city}|${date}|${dir}`] || [];
    if (a.length < 2) return { d1: 0, d6: 0, d24: 0, vol: 0, n: a.length };
    const cur = a[a.length - 1];
    const at = (hrs) => { const t = now - hrs * 3_600_000; for (let i = a.length - 1; i >= 0; i--) if (a[i].ts <= t) return a[i]; return a[0]; };
    const d = (hrs) => { const p = at(hrs); return p === cur ? 0 : cur.mu - p.mu; };
    let ss = 0, k = 0;
    for (let i = 1; i < a.length; i++) { const dt = (a[i].ts - a[i - 1].ts) / 3_600_000; if (dt > 0.15 && dt < 12) { ss += ((a[i].mu - a[i - 1].mu) ** 2) / dt; k++; } }
    return { d1: d(1), d6: d(6), d24: d(24), vol: k ? Math.sqrt(ss / k) : 0, n: a.length };
  }

  /** the snapshot closest to `h` hours before the extreme (for scoring once the day settles) */
  _atLead(arr, h) { let best = null, bd = 1e9; for (const x of arr) { const d = Math.abs(x.h - h); if (d < bd) { bd = d; best = x; } } return best && bd < Math.max(2, h * 0.35) ? best : null; }

  /** a day has settled with realised value `actual` (°F). Scores every stored snapshot: error by lead bucket, bias by model. */
  settle(city, date, dir, actual) {
    const k = `${city}|${date}|${dir}`;
    if (this.s.settled[k] || !isNum(actual)) return false;
    const arr = this.s.series[k];
    if (!arr?.length) return false;
    this.s.settled[k] = 1;
    for (const h of [1, 2, 4, 8, 16, 32, 64]) {
      const x = this._atLead(arr, h);
      if (!x) continue;
      const b = leadBucket(x.h);
      for (const key of [`${city}|${b}`, `*|${b}`]) { const e = (this.s.err[key] ||= []); e.push(+(actual - x.mu).toFixed(2)); if (e.length > 200) e.shift(); }
      for (const [name, mu] of Object.entries(x.m || {})) {
        const bk = `${city}|${name}`; const e = (this.s.bias[bk] ||= []); e.push(+(actual - mu).toFixed(2)); if (e.length > 120) e.shift();
        for (const sk of [`${city}|${name}|${b}`, `*|${name}|${b}`]) { const q = (this.s.skill[sk] ||= []); q.push(+(actual - mu).toFixed(2)); if (q.length > 120) q.shift(); }
      }
    }
    const keys = Object.keys(this.s.settled);
    if (keys.length > 3000) for (const old of keys.slice(0, keys.length - 3000)) delete this.s.settled[old];
    return true;
  }

  /** mean error of one model system in one city (actual − forecast), shrunk toward 0 by n/(n+12) */
  biasOf(city, model) {
    const e = this.s.bias[`${city}|${model}`] || [];
    if (e.length < 6) return { bias: 0, n: e.length };
    const m = e.reduce((a, b) => a + b, 0) / e.length;
    return { bias: clamp(m * (e.length / (e.length + 12)), -4, 4), n: e.length };
  }

  /**
   * v6.7 — compare the forecast systems against what actually happened and trust the better ones more.
   * For each system: its error variance at THIS lead time (city first, all cities as fallback; bias already removed by biasOf),
   * plus the part of its bias that biasOf has not removed yet. Weight = (typical variance / its variance), shrunk toward 1
   * by n/(n+K) and clamped to [0.5, 2] so no single model can take over the pool. A system with no settled record weighs 1.
   * Returns { [system]: weight }.
   */
  skillWeights(city, systems, h, { K = 20, minN = 8 } = {}) {
    const b = leadBucket(h);
    const stat = {};
    for (const m of systems) {
      const c = this.s.skill[`${city}|${m}|${b}`], all = this.s.skill[`*|${m}|${b}`];
      const e = c && c.length >= minN ? c : all && all.length >= minN ? all : null;
      if (!e) continue;
      const n = e.length, mean = e.reduce((a, x) => a + x, 0) / n;
      const v = e.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, n - 1);
      stat[m] = { n, mse: Math.max(0.05, v + (mean * (12 / (n + 12))) ** 2) }; // what biasOf leaves of the bias still counts as error
    }
    const known = Object.values(stat).map((x) => x.mse);
    const ref = known.length >= 2 ? Math.exp(known.reduce((a, x) => a + Math.log(x), 0) / known.length) : null; // geometric mean: symmetric, so better ones rise and worse ones fall
    const out = {};
    for (const m of systems) {
      const st = stat[m];
      if (!st || !ref) { out[m] = 1; continue; }
      const raw = ref / st.mse, a = st.n / (st.n + K);
      out[m] = +clamp(a * raw + (1 - a), 0.5, 2).toFixed(3);
    }
    return out;
  }

  /** learned forecast σ at `h` hours: robust spread of past errors in this lead bucket (city first, then all cities), shrunk to the prior */
  sigmaAt(city, h) {
    const prior = priorSigma(h), b = leadBucket(h);
    let pick = null;
    const c = this.s.err[`${city}|${b}`], all = this.s.err[`*|${b}`];
    if (c && c.length >= 15) pick = c; else if (all && all.length >= 20) pick = all;
    if (!pick) return { sigma: prior, n: 0, learned: false, prior };
    const m = madSigma(pick), n = pick.length, K = 25;
    const sd = Math.sqrt((n * m * m + K * prior * prior) / (n + K));
    return { sigma: clamp(sd, prior * 0.5, prior * 2), n, learned: true, prior, bucket: b };
  }

  /** error table for the research page: lead bucket → { n, sd, bias } */
  leadTable() {
    const out = [];
    for (let i = 0; i <= LEAD_EDGES.length; i++) {
      const e = this.s.err[`*|L${i}`] || [];
      if (!e.length) continue;
      const m = e.reduce((a, b) => a + b, 0) / e.length;
      out.push({ bucket: `L${i}`, hours: i === 0 ? `0–${LEAD_EDGES[0]}` : LEAD_EDGES[i] ? `${LEAD_EDGES[i - 1]}–${LEAD_EDGES[i]}` : `${LEAD_EDGES[i - 1]}+`, n: e.length, sd: Math.sqrt(e.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, e.length - 1)), bias: m });
    }
    return out;
  }
}

/**
 * Disagreement between independent model SYSTEMS (not members of one system): the sd of the system means, in °F.
 * Two systems 4 °F apart means the forecast problem is genuinely hard that day, whatever each ensemble's own spread says.
 */
export function disagreement(means) {
  const x = Object.values(means).filter(isNum);
  if (x.length < 2) return 0;
  const m = x.reduce((a, b) => a + b, 0) / x.length;
  return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1));
}

/**
 * Nowcast for a day in progress: the latest observation minus what the forecast had for that hour persists, decaying with the
 * hours left to the extreme (e-fold ≈ 5 h). Returns the °F shift to apply to the remaining-day forecast.
 */
export function nowcastShift(obsNow, fcstNow, hoursLeft) {
  if (!isNum(obsNow) || !isNum(fcstNow)) return 0;
  return clamp((obsNow - fcstNow) * 0.7 * Math.exp(-Math.max(0, hoursLeft) / 5), -4, 4);
}

/** the extra σ (°F) from forecast instability: a forecast that has swung by `d6` °F in 6 h is less settled than the model spread says */
export function revisionPenalty(rev, sigma) {
  const swing = Math.max(Math.abs(rev.d6) / 2, Math.abs(rev.d24) / 4, (rev.vol || 0) * 0.5);
  return clamp(swing / Math.max(sigma, 0.5), 0, 0.3); // multiplicative: σ × (1 + penalty)
}
