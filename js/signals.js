// signals.js — event detection, information velocity, forecast-revision tracking, news extraction and source-reliability scoring.
//
// The question this module answers is "has the world just changed under this market?" — because a quote that was right a minute ago
// can be wrong now, and the bot's two worst habits are (a) buying a stale quote the crowd has already moved and (b) refusing the
// stale quote the crowd has NOT yet moved. Four independent detectors feed one per-market verdict:
//
//   RevisionTracker   how the bot's OWN probability for a market has moved (forecast revisions, any family) vs how the price moved
//                     · model moved, price did not  → stale-quote candidate (the edge is fresh)
//                     · price moved, model did not  → somebody knows something we do not → hold off (size ×0.5, short pause)
//   PriceWatch        robust jump detector on the market's mid price (a jump relative to its own noise, not a fixed cents threshold)
//   NewsDesk          GDELT + RSS flow per market entity: mentions/hour vs its own baseline (information velocity z-score), distinct
//                     reliable sources, and a plain-language fact extraction (what happened, to whom, which numbers)
//   SourceScores      reliability of each news domain: prior tier (official > wire > major > unknown) updated by how often its stories
//                     are independently corroborated — learned from the feed itself, no labels needed
//
// None of this trades on text. News never sets a probability; it widens uncertainty, delays confirmation and raises alerts, and
// the deterministic facts (official records) are consumed by the politics model, which cites them. State is JSON-serialisable.

import { madSigma } from './ml.js';
import { clamp, isNum } from './util.js';

// ------------------------------------------------------------------ source reliability
/** prior reliability by domain suffix (0…1): official records > wire services > major outlets > everything else */
export const SOURCE_PRIORS = [
  [/(^|\.)(federalregister|congress|senate|house|whitehouse|supremecourt|uscourts|treasury|federalreserve|bls|bea|census|sec|cftc|noaa|weather)\.gov$/, 0.97],
  [/(^|\.)(govtrack\.us|ballotpedia\.org|fec\.gov|usa\.gov)$/, 0.93],
  [/(^|\.)(reuters|apnews|ap)\.(com|org)$/, 0.92], [/(^|\.)(bloomberg|wsj|ft|economist)\.com$/, 0.88],
  [/(^|\.)(nytimes|washingtonpost|bbc|npr|pbs|cbsnews|nbcnews|abcnews\.go|abcnews)\.(com|org|co\.uk)$/, 0.85], [/(^|\.)(espn|nba|nfl|nhl|mlb|mlssoccer|atptour|wtatennis|uefa|premierleague)\.(com|org)$/, 0.88],
  [/(^|\.)(politico|axios|thehill|cnn|usatoday|latimes|cnbc|theatlantic|newsweek)\.com$/, 0.8], [/(^|\.)(foxnews|msnbc|nypost|dailymail\.co)\./, 0.7],
  [/(^|\.)(yahoo|msn|news\.google|flipboard|newsbreak)\./, 0.45], [/(^|\.)(reddit|twitter|x|facebook|tiktok|youtube|substack|medium)\.com$/, 0.3],
];
export function sourcePrior(domain) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  for (const [re, v] of SOURCE_PRIORS) if (re.test(d)) return v;
  return 0.5;
}

export class SourceScores {
  constructor(state = null) { this.s = state && state.v === 1 ? state : { v: 1, d: {} }; }
  toJSON() { return this.s; }
  /** posterior reliability: Beta around the tier prior (worth 8 observations) updated by corroborated / uncorroborated stories */
  score(domain) {
    const d = String(domain || '').toLowerCase().replace(/^www\./, ''), pr = sourcePrior(d), r = this.s.d[d] || { c: 0, u: 0 };
    const K = 8, n = r.c + r.u;
    const corrRate = n ? r.c / n : null;
    // corroboration is evidence about reliability, but wires are corroborated BY others — so it only moves the score by up to ±0.15
    const adj = corrRate === null ? 0 : clamp((corrRate - 0.5) * 0.3 * (n / (n + K)), -0.15, 0.15);
    return clamp(pr + adj, 0.05, 0.99);
  }
  note(domain, corroborated) {
    const d = String(domain || '').toLowerCase().replace(/^www\./, '');
    const r = (this.s.d[d] ||= { c: 0, u: 0 });
    if (corroborated) r.c++; else r.u++;
    const keys = Object.keys(this.s.d);
    if (keys.length > 800) for (const k of keys.slice(0, keys.length - 800)) delete this.s.d[k];
  }
  table(limit = 20) { return Object.entries(this.s.d).map(([d, r]) => ({ domain: d, corroborated: r.c, alone: r.u, score: this.score(d), prior: sourcePrior(d) })).sort((a, b) => b.corroborated + b.alone - a.corroborated - a.alone).slice(0, limit); }
}

// ------------------------------------------------------------------ news extraction
const STOP = new Set(['will', 'the', 'a', 'an', 'be', 'on', 'in', 'at', 'of', 'to', 'by', 'for', 'and', 'or', 'before', 'after', 'above', 'below', 'over', 'under', 'more', 'less', 'than', 'who', 'what', 'when', 'which', 'how', 'many', 'much', 'yes', 'no', 'win', 'pass', 'sign', 'vote', 'happen', 'announce', 'price', 'rate', 'rating', 'end', 'next', 'first', 'new', 'this', 'that', 'from', 'with', 'any', 'least', 'most', 'high', 'low', 'month', 'week', 'year', 'day', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);
/** entities (Title-Case runs and quoted phrases) + numbers from a market title — the query terms for the news desk */
export function marketEntities(title) {
  const t = String(title || '').replace(/[?!]/g, '');
  const out = [];
  for (const m of t.matchAll(/"([^"]{3,40})"/g)) out.push(m[1]);
  for (const m of t.matchAll(/\b((?:[A-Z][a-zA-Z'.&-]+)(?:\s+(?:of|the|de|van|von|and|&)?\s*[A-Z][a-zA-Z'.&-]+){0,3})\b/g)) {
    const e = m[1].replace(/\s+/g, ' ').trim();
    const lead = e.split(' ')[0].toLowerCase();
    const words = e.split(' ').filter((w) => !STOP.has(w.toLowerCase()));
    if (STOP.has(lead) && words.length) out.push(words.join(' ')); else if (!STOP.has(e.toLowerCase())) out.push(e);
  }
  const seen = new Set(), ents = [];
  for (const e of out) { const k = e.toLowerCase(); if (e.length < 3 || STOP.has(k) || seen.has(k)) continue; seen.add(k); ents.push(e); }
  const numbers = [...t.matchAll(/(?:\$|^|\s)(\d[\d,]*\.?\d*)\s*(%|percent|million|billion|trillion)?/g)].map((m) => m[0].trim());
  return { entities: ents.slice(0, 4), numbers: numbers.slice(0, 4) };
}
export function newsQuery(title) {
  const { entities } = marketEntities(title);
  const e = entities.slice(0, 2).map((x) => (x.includes(' ') ? `"${x}"` : x));
  return e.join(' ');
}

const VERBS = [
  ['passed', /\b(passes|passed|approves|approved|adopts|adopted|clears|cleared)\b/i, +1], ['signed', /\b(signs|signed|enacts|enacted)\b/i, +1], ['confirmed', /\b(confirms|confirmed|confirmation)\b/i, +1],
  ['won', /\b(wins|won|elected|victory|clinches|clinched)\b/i, +1], ['announced', /\b(announces|announced|unveils|unveiled)\b/i, 0], ['resigned', /\b(resigns|resigned|steps down|stepped down|fired|ousted)\b/i, -1],
  ['failed', /\b(fails|failed|rejects|rejected|blocks|blocked|vetoes|vetoed|defeated|withdraws|withdrew)\b/i, -1], ['delayed', /\b(delays|delayed|postpones|postponed|cancels|cancelled|canceled|suspends|suspended)\b/i, -1],
  ['injury', /\b(injur(?:y|ed)|ruled out|out for|sidelined|questionable|doubtful)\b/i, -1], ['legal', /\b(indict(?:s|ed)|charged|arrested|sentenced|convicted|acquitted|ruling|rules)\b/i, 0],
  ['record', /\b(record high|record low|all-time high|surges|plunges|soars|tumbles|crashes)\b/i, 0],
];
/** a headline → { types:[…], dir (+1 positive-for-subject / −1 negative / 0), entities, numbers } — plain extraction, never a probability */
export function extractFacts(title) {
  const types = [];
  let dir = 0;
  for (const [name, re, d] of VERBS) if (re.test(title)) { types.push(name); dir += d; }
  const { entities, numbers } = marketEntities(title);
  return { types, dir: clamp(dir, -1, 1), entities, numbers };
}

const tokenSet = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 3 && !STOP.has(w)));
const jaccard = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i || 1); };

/** group near-duplicate headlines (same story from different outlets). items: [{title, domain, ts}] → clusters [{items, domains:Set, first, last}] */
export function clusterStories(items, { sim = 0.5, windowMs = 12 * 3_600_000 } = {}) {
  const cl = [];
  for (const it of [...items].sort((a, b) => a.ts - b.ts)) {
    const toks = tokenSet(it.title);
    if (toks.size < 2) continue;
    let hit = null;
    for (const c of cl) if (it.ts - c.last <= windowMs && jaccard(toks, c.toks) >= sim) { hit = c; break; }
    if (!hit) { hit = { toks, items: [], domains: new Set(), first: it.ts, last: it.ts }; cl.push(hit); }
    hit.items.push(it); hit.domains.add(it.domain); hit.last = Math.max(hit.last, it.ts);
    for (const t of toks) hit.toks.add(t);
  }
  return cl;
}

// ------------------------------------------------------------------ the news desk (velocity, events)
/** hourly counts for the last `hours` hours, newest last */
export function hourlyCounts(items, now, hours = 24, weight = null) {
  const out = new Array(hours).fill(0);
  for (const it of items) {
    const k = Math.floor((now - it.ts) / 3_600_000);
    if (k >= 0 && k < hours) out[hours - 1 - k] += weight ? weight(it) : 1;
  }
  return out;
}
/** information velocity: how unusual is the last hour's (reliability-weighted) mention count vs the previous hours? z ≈ Poisson-style */
export function velocity(items, now, weight = null) {
  const c = hourlyCounts(items, now, 24, weight);
  const last = c[c.length - 1], prev = c.slice(0, -1);
  const base = prev.length ? prev.slice().sort((a, b) => a - b)[Math.floor(prev.length / 2)] : 0; // median: one earlier spike does not become "normal"
  const mean = prev.reduce((a, b) => a + b, 0) / Math.max(1, prev.length);
  const lam = Math.max(0.5, 0.5 * base + 0.5 * mean);
  const recent = c.slice(-1)[0] + 0.5 * (c[c.length - 2] || 0) * 0; // the current (partial) hour counts fully — a burst is a burst
  return { z: (recent - lam) / Math.sqrt(lam + 1), perHour: last, baseline: lam, total24: c.reduce((a, b) => a + b, 0), counts: c };
}

export class NewsDesk {
  /** sources: Sources instance; scores: SourceScores; opts.now */
  constructor({ sources, scores = new SourceScores(), now = () => Date.now(), maxQueriesPerRound = 8, ttlMs = 10 * 60_000 } = {}) {
    this.src = sources; this.scores = scores; this.now = now; this.maxQ = maxQueriesPerRound; this.ttl = ttlMs;
    this.cache = new Map(); // query → { t, items }
    this.events = []; // recent detected events (newest last)
    this._corrSeen = new Set();
    this.rss = []; // optional RSS feeds [{ url, name }]
  }
  /** fetch (cached) articles for one query. Failure → [] (news is optional; the bot trades without it) */
  async articles(query) {
    if (!query) return [];
    const hit = this.cache.get(query);
    if (hit && this.now() - hit.t < this.ttl) return hit.items;
    let items = [];
    try { items = await this.src.gdelt(query, '24h', 80); } catch { items = hit?.items || []; }
    this.cache.set(query, { t: this.now(), items });
    if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value);
    this._learn(items);
    return items;
  }
  /** corroboration bookkeeping: once a story is >3 h old, each outlet that carried it is credited if another independent outlet did too */
  _learn(items) {
    const now = this.now();
    for (const c of clusterStories(items)) {
      if (now - c.first < 3 * 3_600_000) continue;
      for (const it of c.items) {
        const key = `${it.domain}|${it.url || it.title}`;
        if (this._corrSeen.has(key)) continue;
        this._corrSeen.add(key);
        this.scores.note(it.domain, c.domains.size >= 2);
      }
    }
    if (this._corrSeen.size > 20000) this._corrSeen = new Set([...this._corrSeen].slice(-8000));
  }
  /**
   * Per-market news state. Returns { velocityZ, perHour, domains (reliable distinct sources in the last 2 h), mass (reliability-weighted),
   * burst, facts:[…latest headline facts], top:[{title, domain, ts, score}] }
   */
  async state(title) {
    const q = newsQuery(title);
    const items = await this.articles(q);
    const now = this.now();
    const w = (it) => this.scores.score(it.domain);
    const v = velocity(items, now, w);
    const recent = items.filter((i) => now - i.ts < 2 * 3_600_000);
    const doms = new Set(recent.filter((i) => this.scores.score(i.domain) >= 0.6).map((i) => i.domain));
    const mass = recent.reduce((a, i) => a + this.scores.score(i.domain), 0);
    const burst = v.z >= 3 && doms.size >= 2;
    const top = [...items].sort((a, b) => b.ts - a.ts).slice(0, 5).map((i) => ({ title: i.title, domain: i.domain, ts: i.ts, score: +this.scores.score(i.domain).toFixed(2), facts: extractFacts(i.title) }));
    if (burst) this._event({ type: 'news-burst', key: q, ts: now, text: `${q}: ${v.perHour} stories in the last hour (z=${v.z.toFixed(1)}) from ${doms.size} reliable outlets`, z: v.z, headline: top[0]?.title });
    return { query: q, velocityZ: v.z, perHour: v.perHour, baseline: v.baseline, domains: doms.size, mass, burst, top, total24: v.total24 };
  }
  _event(e) {
    const dup = this.events.find((x) => x.type === e.type && x.key === e.key && e.ts - x.ts < 30 * 60_000);
    if (dup) return;
    this.events.push(e);
    if (this.events.length > 200) this.events.shift();
  }
  note(e) { this._event(e); }
}

// ------------------------------------------------------------------ price jump detector
export class PriceWatch {
  constructor() { this.h = new Map(); }
  /** feed the latest mid; returns { jump (signed ¢ move over the window), z, event } */
  push(ticker, mid, ts) {
    if (!isNum(mid)) return null;
    const a = this.h.get(ticker) || [];
    if (a.length && ts - a[a.length - 1].ts < 5_000) a[a.length - 1] = { ts, mid }; else a.push({ ts, mid });
    while (a.length && ts - a[0].ts > 3 * 3_600_000) a.shift();
    if (a.length > 240) a.splice(0, a.length - 240);
    this.h.set(ticker, a);
    if (this.h.size > 3000) this.h.delete(this.h.keys().next().value);
    if (a.length < 6) return { jump: 0, z: 0, event: false, n: a.length };
    const recent = a.filter((x) => ts - x.ts <= 5 * 60_000), before = a.filter((x) => ts - x.ts > 5 * 60_000);
    if (!recent.length || before.length < 4) return { jump: 0, z: 0, event: false, n: a.length };
    const diffs = []; for (let i = 1; i < before.length; i++) diffs.push(before[i].mid - before[i - 1].mid);
    const sd = Math.max(0.004, madSigma(diffs));
    const jump = recent[recent.length - 1].mid - before[before.length - 1].mid;
    const z = jump / (sd * Math.sqrt(Math.max(1, recent.length)));
    return { jump, z, event: Math.abs(jump) >= 0.04 && Math.abs(z) >= 4, n: a.length };
  }
}

// ------------------------------------------------------------------ forecast / model revision tracker
export class RevisionTracker {
  constructor({ windowMs = 15 * 60_000 } = {}) { this.h = new Map(); this.win = windowMs; }
  push(ticker, p, q, ts) {
    if (!isNum(p)) return null;
    const a = this.h.get(ticker) || [];
    if (a.length && ts - a[a.length - 1].ts < 20_000) a[a.length - 1] = { ts, p, q }; else a.push({ ts, p, q });
    while (a.length && ts - a[0].ts > 6 * 3_600_000) a.shift();
    if (a.length > 200) a.splice(0, a.length - 200);
    this.h.set(ticker, a);
    if (this.h.size > 4000) this.h.delete(this.h.keys().next().value);
    return this.read(ticker, ts);
  }
  /** { dp, dq, n, stale (model moved ≥8 pts, price ≤2), informed (price moved ≥6 pts, model ≤2) } over the window */
  read(ticker, ts) {
    const a = this.h.get(ticker);
    if (!a || a.length < 2) return { dp: 0, dq: 0, n: a?.length || 0, stale: false, informed: false };
    const cur = a[a.length - 1];
    let ref = a[0];
    for (let i = a.length - 1; i >= 0; i--) if (ts - a[i].ts >= this.win) { ref = a[i]; break; }
    if (ref === cur) return { dp: 0, dq: 0, n: a.length, stale: false, informed: false };
    const dp = cur.p - ref.p, dq = isNum(cur.q) && isNum(ref.q) ? cur.q - ref.q : 0;
    return { dp, dq, n: a.length, stale: Math.abs(dp) >= 0.08 && Math.abs(dq) <= 0.02 && Math.sign(dp) !== 0, informed: Math.abs(dq) >= 0.06 && Math.abs(dp) <= 0.02 };
  }
}

/**
 * Fold the detectors into a verdict the engine can act on.
 *   hold   – pause new orders on this market (the price moved sharply and our model did not follow)
 *   mult   – size multiplier (≤ 1; news bursts and disagreement shrink size, never enlarge it)
 *   fresh  – the model moved but the price has not: the edge is new (informational; confirmation still applies)
 */
export function verdict({ rev = null, price = null, news = null, cfg = {} } = {}) {
  const out = { hold: false, mult: 1, fresh: false, reasons: [] };
  if (cfg.enabled === false) return out;
  if (rev?.informed || (price?.event && (!rev || Math.abs(rev.dp) < 0.03))) { out.hold = true; out.mult = 0.5; out.reasons.push(`price moved ${((rev?.dq ?? price?.jump ?? 0) * 100).toFixed(0)}¢ with no change in our model — someone may know more; waiting`); }
  if (rev?.stale) { out.fresh = true; out.reasons.push(`our estimate moved ${(rev.dp * 100).toFixed(0)} pts and the price has not yet`); }
  if (news?.burst) { out.mult *= 0.7; out.reasons.push(`news burst (${news.perHour} stories/h, z=${news.velocityZ.toFixed(1)}) — sizing down until it settles`); }
  return out;
}
