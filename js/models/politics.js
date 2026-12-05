// models/politics.js — politics & public-events markets: elections, legislation, executive actions, polling, appointments.
//
// Politics is the family where "highly accurate" has to mean "honest about what is known". So the model is built from sources that
// are official, fast, and checkable — and every number it produces says where it came from:
//
//   exec-orders   Federal Register (official, free API): documents signed so far this period + a negative-binomial forecast of the rest,
//                 with an allowance for the few days before signed orders are published
//   legislation   GovTrack bill status (official record mirror): if the record already shows the event the market asks about
//                 (passed the Senate, signed into law …) the market is a stale-quote candidate; otherwise a textbook stage prior, research only
//   approval      VoteHub poll feed → recency/sample-size weighted average + random-walk drift to the target date + aggregator-mismatch noise
//   election      VoteHub race polls → margin → normal win probability with the historical size of polling error (it shrinks as the election nears)
//   cross-venue   Polymarket's price for the same question: an independent crowd with real money behind it
//
// Everything is combined by weighted logit pooling; disagreement between sources widens the standard error. News flow (signals.js)
// only widens uncertainty — it never sets a probability. Anything that cannot be tied to an official or independent source is marked
// research-only and does not trade. Like every family, politics starts at probation size and earns more only by beating the market.

import { strikeToIntRange, strikeToRange } from '../classify.js';
import { logitPool, nbPmf, poissonPmf } from '../ml.js';
import { normCdf, clamp, isNum, ymd } from '../util.js';
import { marketEntities } from '../signals.js';

const DAY = 86_400_000;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const WORDS = /[^a-z0-9 ]+/g;
const norm = (s) => String(s || '').toLowerCase().replace(WORDS, ' ').replace(/\s+/g, ' ').trim();
const STOPW = new Set(['will', 'the', 'and', 'for', 'with', 'than', 'that', 'this', 'from', 'have', 'been', 'does', 'before', 'after', 'above', 'below', 'over', 'under', 'more', 'least', 'during', 'between', 'into', 'their', 'there', 'what', 'which', 'when', 'where', 'who']);
export const toks = (s) => new Set(norm(s).split(' ').filter((w) => w.length > 2 && !STOPW.has(w)));
export function jaccard(a, b) { let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i || 1); }
const nums = (s) => new Set((String(s).match(/\d[\d,]*\.?\d*/g) || []).map((x) => x.replace(/,/g, '')).filter((x) => !/^(19|20)\d\d$/.test(x)));

/** what kind of political question is this? */
export function politicsKind(m) {
  const t = `${m.title} ${m.subtitle}`.toLowerCase(), full = `${t} ${m.rules || ''}`.toLowerCase();
  if (/executive orders?/.test(t) && /(sign|issue|how many|number)/.test(t)) return 'exec-orders';
  if (/approval( rating)?/.test(t) && /(trump|biden|president|congress)/.test(t)) return 'approval';
  if (/(generic ballot|favorability)/.test(t)) return 'approval';
  if (/\b(h\.?r\.?|s\.?|h\.?j\.?res\.?|s\.?j\.?res\.?)\s*\d+\b/.test(t) || /\b(bill|act|resolution|legislation|shutdown|filibuster|veto|signed into law|become law|confirm(ed|ation)?|nominee)\b/.test(t)) return 'legislation';
  if (/\b(win|wins|elected|election|nominee|primary|runoff|governor|senate|house seat|mayor|president)\b/.test(t) && /(2026|2027|2028|primary|election)/.test(full)) return 'election';
  return 'generic';
}

// ------------------------------------------------------------------ executive orders (Federal Register)
const monthIndex = (name) => MONTHS.findIndex((m) => m.startsWith(name.toLowerCase().slice(0, 3)));
/** the period a count question covers: "in December 2026" → that month; otherwise from the start of the current month to the market's close */
export function countPeriod(m, now) {
  const text = `${m.title} ${m.subtitle} ${m.rules || ''}`;
  const mm = new RegExp(`\\b(${MONTHS.join('|')})\\b[^0-9]{0,6}(20\\d\\d)`, 'i').exec(text);
  if (mm) { const mi = monthIndex(mm[1]), y = +mm[2]; return { start: Date.UTC(y, mi, 1), end: Date.UTC(y, mi + 1, 1), label: `${MONTHS[mi]} ${y}` }; }
  const yy = /\b(?:in|during|for|of)\s+(20\d\d)\b/i.exec(text);
  if (yy) return { start: Date.UTC(+yy[1], 0, 1), end: Date.UTC(+yy[1] + 1, 0, 1), label: yy[1] };
  const d = new Date(now), start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  return { start, end: m.closeMs || start + 31 * DAY, label: 'since the start of the month' };
}

/** P(total in [lo, hi]) where total = known + unpublished-lag + future, future ~ NB(λ·daysLeft, r) — pure; exported for tests */
export function countProbability({ known, lambda, daysLeft, lagDays = 3, range: [lo, hi], r = 4 }) {
  const mean = Math.max(0, lambda * (Math.max(0, daysLeft) + lagDays));
  const K = Math.max(60, Math.ceil(mean * 3 + 20));
  let p = 0;
  for (let k = 0; k <= K; k++) {
    const total = known + k;
    if (total >= lo && total <= hi) p += mean < 0.02 ? (k === 0 ? 1 : 0) : nbPmf(k, mean, r);
  }
  return clamp(p, 0, 1);
}

async function predictExecOrders(m, ctx) {
  const range = strikeToIntRange(m);
  if (!range) return null;
  const now = ctx.now(), per = countPeriod(m, now);
  const endMs = Math.min(per.end, m.closeMs || per.end);
  if (!(per.start < now)) return null;
  const f = (ms) => ymd(new Date(ms), 'UTC');
  const [cur, hist] = await Promise.all([
    ctx.sources.federalRegisterPresidential('executive_order', f(per.start), f(Math.min(now, per.end))),
    ctx.sources.federalRegisterPresidential('executive_order', f(now - 120 * DAY), f(now)),
  ]);
  if (!hist.length && !cur.length) return null;
  // rate: 120-day trailing mean blended with the last 30 days (activity comes in waves), per calendar day
  const n120 = hist.length / 120, n30 = hist.filter((x) => Date.parse(x.date) > now - 30 * DAY).length / 30;
  const lambda = 0.5 * n120 + 0.5 * n30;
  const known = cur.length;
  const daysLeft = Math.max(0, (endMs - now) / DAY);
  const p = countProbability({ known, lambda, daysLeft, range, r: 4 });
  const p2 = countProbability({ known, lambda: lambda * 0.7, daysLeft, range, r: 4 }), p3 = countProbability({ known, lambda: lambda * 1.4, daysLeft, range, r: 4 });
  const se = Math.max(0.045, (Math.max(p, p2, p3) - Math.min(p, p2, p3)) / 3 + 0.02);
  const official = /federal register|whitehouse\.gov|presidential actions/i.test(m.rules || '');
  return { p: clamp(p, 0.005, 0.995), se, src: 'federal-register', tradeable: official, note: official ? '' : "rules do not name the Federal Register / White House as the count source — research only", feat: { period: per.label, known, perDay: +lambda.toFixed(3), daysLeft: +daysLeft.toFixed(1), lo: range[0], hi: range[1] } };
}

// ------------------------------------------------------------------ approval polls
/** recency- and sample-size-weighted mean of the `choice` percentage across polls → { mean, se, n } (pure; exported for tests) */
export function pollAverage(polls, choiceRe, now, { halfLifeDays = 9 } = {}) {
  let sw = 0, sm = 0, sv = 0, n = 0;
  for (const p of polls) {
    const a = p.answers.find((x) => choiceRe.test(x.choice));
    if (!a) continue;
    const age = Math.max(0, (now - p.end) / DAY);
    if (age > 45) continue;
    const size = Number.isFinite(p.n) && p.n > 100 ? p.n : 800;
    const w = Math.sqrt(size) * Math.pow(0.5, age / halfLifeDays);
    const pv = (a.pct * (100 - a.pct)) / size + 1.2 ** 2; // sampling variance + house-effect variance (points²)
    sw += w; sm += w * a.pct; sv += w * w * pv; n++;
  }
  return n ? { mean: sm / sw, se: Math.sqrt(sv) / sw, n } : null;
}

async function predictApproval(m, ctx) {
  const t = `${m.title} ${m.subtitle}`.toLowerCase();
  const subject = /biden/.test(t) ? 'Biden' : /congress/.test(t) ? 'Congress' : 'Trump';
  const type = /generic ballot/.test(t) ? 'generic-ballot' : 'approval';
  const range = strikeToRange(m);
  if (!range || !m.closeMs) return null;
  const now = ctx.now();
  const since = new Date(now - 45 * DAY).toISOString().slice(0, 10);
  const polls = await ctx.sources.votehubPolls({ type, subject: type === 'approval' ? subject : '', since });
  const avg = pollAverage(polls, type === 'approval' ? /^approve/i : /^democrat/i, now);
  if (!avg || avg.n < 4) return null;
  const days = Math.max(0, (m.closeMs - now) / DAY);
  const sd = Math.sqrt(avg.se ** 2 + 0.18 ** 2 * days + 0.9 ** 2); // measurement + drift + "their aggregator ≠ mine"
  const lo = range[0] === -Infinity ? 0 : range[0], hi = range[1] === Infinity ? 100 : range[1];
  const p = clamp(normCdf((hi - avg.mean) / sd) - normCdf((lo - avg.mean) / sd), 0.005, 0.995);
  return { p, se: Math.max(0.06, 0.05 + 0.002 * days), src: 'votehub', tradeable: avg.n >= 8, note: avg.n >= 8 ? '' : `only ${avg.n} recent polls — research only`, feat: { polls: avg.n, mean: +avg.mean.toFixed(2), sd: +sd.toFixed(2), days: +days.toFixed(1), subject } };
}

// ------------------------------------------------------------------ elections (race polls)
async function predictElection(m, ctx) {
  const t = `${m.title} ${m.subtitle}`.toLowerCase();
  const type = /senate/.test(t) ? 'senate' : /governor|gubernatorial/.test(t) ? 'governor' : /house/.test(t) ? 'house' : /president/.test(t) ? 'presidential' : null;
  if (!type || !m.closeMs) return null;
  const state = (/\b(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming)\b/.exec(t) || [''])[0];
  const now = ctx.now();
  const polls = await ctx.sources.votehubPolls({ type, state, since: new Date(now - 60 * DAY).toISOString().slice(0, 10) });
  if (polls.length < 3) return null;
  // which answer does YES stand for?
  const who = norm(`${m.yesSub} ${m.title}`);
  const names = new Map();
  for (const p of polls) for (const a of p.answers) names.set(a.choice, 0);
  const cand = [...names.keys()].find((c) => { const ln = norm(c).split(' ').slice(-1)[0]; return ln.length >= 3 && (' ' + who + ' ').includes(' ' + ln + ' '); });
  if (!cand) return null;
  const avgOf = (c) => pollAverage(polls, new RegExp('^' + c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'), now, { halfLifeDays: 14 });
  const mine = avgOf(cand);
  const others = [...names.keys()].filter((c) => c !== cand).map((c) => ({ c, a: avgOf(c) })).filter((x) => x.a);
  if (!mine || !others.length) return null;
  const top = others.sort((a, b) => b.a.mean - a.a.mean)[0];
  const margin = mine.mean - top.a.mean;
  const days = Math.max(0, (m.closeMs - now) / DAY);
  const sd = Math.sqrt(3.2 ** 2 + (0.025 * days) ** 2 + mine.se ** 2 + top.a.se ** 2); // historical polling error of the margin + sampling
  const p = clamp(normCdf(margin / sd), 0.01, 0.99);
  return { p, se: Math.max(0.07, 0.06 + 0.0004 * days), src: 'votehub', tradeable: mine.n >= 4 && days < 120, note: 'polls only — a cross-check, not a forecast model', feat: { candidate: cand, margin: +margin.toFixed(1), polls: mine.n, sd: +sd.toFixed(1), days: +days.toFixed(0) } };
}

// ------------------------------------------------------------------ legislation (GovTrack status)
/** GovTrack current_status → what has already happened */
export function billFacts(status = '') {
  const s = String(status).toLowerCase();
  const f = { passedHouse: false, passedSenate: false, enacted: false, dead: false };
  if (/enacted/.test(s)) { f.passedHouse = f.passedSenate = f.enacted = true; }
  else if (/passed_bill|passed_concurrentres|passed_simpleres/.test(s)) { f.passedHouse = f.passedSenate = true; }
  else if (/pass_over_house|passed_house/.test(s)) f.passedHouse = true;
  else if (/pass_over_senate|passed_senate/.test(s)) f.passedSenate = true;
  if (/vetoed|fail_|prov_kill/.test(s)) f.dead = true;
  return f;
}
async function predictLegislation(m, ctx) {
  const t = `${m.title} ${m.subtitle}`;
  const id = /\b(H\.?\s?R\.?|S\.?|H\.?\s?J\.?\s?Res\.?|S\.?\s?J\.?\s?Res\.?)\s*(\d{1,5})\b/i.exec(t);
  const query = id ? `${id[1].replace(/[.\s]/g, '').toUpperCase()}${id[2]}` : marketEntities(t).entities.slice(0, 2).join(' ');
  if (!query) return null;
  const bills = await ctx.sources.govtrackBills(id ? id[2] + ' ' + (id[1].toLowerCase().startsWith('s') ? 'senate' : 'house') : query);
  const norm2 = (x) => x.replace(/[.\s]/g, '').toUpperCase();
  const b = bills.find((x) => id ? norm2(x.id).includes(norm2(id[1] + id[2])) : jaccard(toks(x.title), toks(t)) >= 0.35 && x.alive);
  if (!b) return null;
  const f = billFacts(b.status), low = t.toLowerCase();
  const asks = /signed into law|become law|enacted|sign(ed)?\b/.test(low) ? 'enacted' : /pass(es|ed)?.{0,12}senate|senate.{0,20}pass/.test(low) ? 'passedSenate' : /pass(es|ed)?.{0,12}house|house.{0,20}pass/.test(low) ? 'passedHouse' : null;
  if (!asks) return null;
  const feat = { bill: b.id, status: b.status, statusDate: b.statusDate, asks };
  if (f[asks]) return { p: 0.985, se: 0.015, src: 'govtrack', tradeable: true, note: 'official record already shows this happened — stale-quote candidate', feat: { ...feat, lock: true } };
  if (f.dead) return { p: 0.02, se: 0.02, src: 'govtrack', tradeable: true, note: 'official record shows the bill is dead', feat: { ...feat, lock: true } };
  // not yet happened: a textbook stage prior, deliberately wide and research-only
  const stage = f.passedHouse || f.passedSenate ? 0.35 : /reported/.test(b.status) ? 0.15 : 0.04;
  const daysLeft = Math.max(1, ((m.closeMs || Date.now()) - ctx.now()) / DAY);
  return { p: clamp(stage * (1 - Math.exp(-daysLeft / 60)), 0.01, 0.6), se: 0.12, src: 'govtrack', tradeable: false, note: 'bill has not reached this stage — stage prior only, research', feat };
}

// ------------------------------------------------------------------ cross-venue (Polymarket)
/** the best Polymarket match for this question, or null. Requires overlapping words, the SAME numbers, and a similar end date. */
export function matchCross(m, rows) {
  const mine = toks(`${m.title} ${m.yesSub}`), myNums = nums(`${m.title} ${m.yesSub}`);
  let best = null;
  for (const r of rows) {
    if (r.closed) continue;
    const theirs = toks(`${r.question} ${r.title}`), j = jaccard(mine, theirs);
    if (j < 0.5) continue;
    const rn = nums(`${r.question}`);
    if ([...myNums].some((x) => !rn.has(x)) || [...rn].some((x) => !myNums.has(x))) continue; // thresholds must agree exactly
    if (m.closeMs && r.endMs && Math.abs(m.closeMs - r.endMs) > 4 * DAY) continue;
    const score = j + Math.log10(1 + r.volume) / 40;
    if (!best || score > best.score) best = { ...r, j, score };
  }
  return best;
}
export async function crossVenue(m, ctx) {
  const q = marketEntities(`${m.title} ${m.yesSub}`).entities.slice(0, 2).join(' ') || m.title.slice(0, 60);
  const rows = await ctx.sources.polymarket(q);
  return matchCross(m, rows);
}

// ------------------------------------------------------------------ the model
export async function predictPolitics(m, cls, ctx) {
  const cfg = ctx.settings.politics || {};
  const kind = politicsKind(m);
  const parts = {}, srcs = [], feat = { kind };
  let sub = null, subErr = null;
  try {
    if (kind === 'exec-orders') sub = await predictExecOrders(m, ctx);
    else if (kind === 'approval') sub = await predictApproval(m, ctx);
    else if (kind === 'election') sub = await predictElection(m, ctx);
    else if (kind === 'legislation') sub = await predictLegislation(m, ctx);
  } catch (e) { subErr = e; }
  let cross = null;
  if (cfg.crossVenue !== false) { try { cross = await crossVenue(m, ctx); } catch { /* optional */ } }
  if (!sub && !cross) return null;

  let p, se, tradeable, note = '';
  const locked = !!sub?.feat?.lock;
  if (sub) { parts.official = sub.p; srcs.push(sub.src); Object.assign(feat, sub.feat); }
  if (cross) { parts.cross = clamp(cross.p, 0.01, 0.99); srcs.push('polymarket'); feat.cross = { p: +cross.p.toFixed(3), volume: Math.round(cross.volume), match: +cross.j.toFixed(2), url: cross.url }; }
  const crossOk = cross && cross.volume >= (cfg.minCrossVolume ?? ctx.settings.events?.minCrossVolume ?? 25_000) && cross.j >= 0.6;
  if (sub && cross && !locked) {
    const w = [kind === 'exec-orders' ? 1.6 : 1.0, crossOk ? 1.3 : 0.5];
    p = logitPool([sub.p, parts.cross], w);
    const gap = Math.abs(sub.p - parts.cross);
    se = Math.sqrt((0.7 * sub.se) ** 2 + (gap / 2) ** 2 + 0.02 ** 2);
    tradeable = sub.tradeable && crossOk && gap < 0.25;
    note = !crossOk ? 'cross-venue market too thin to corroborate' : gap >= 0.25 ? `sources disagree by ${(gap * 100).toFixed(0)} pts` : sub.note;
  } else if (sub) { p = sub.p; se = sub.se; tradeable = sub.tradeable; note = sub.note; }
  else { // cross-venue only
    p = parts.cross;
    se = 0.035 + 0.03 * (1 - Math.min(1, cross.volume / 250_000)) + 0.0005 * Math.max(0, ((m.closeMs || ctx.now()) - ctx.now()) / DAY);
    tradeable = !!crossOk;
    note = crossOk ? `cross-venue price only (Polymarket $${Math.round(cross.volume / 1000)}k volume)` : 'cross-venue market too thin — research only';
  }
  // information flow: widen the error bar when a story is breaking (never narrows it)
  let news = null;
  if (ctx.news && cfg.news !== false) { try { news = await ctx.news.state(m.title); } catch { /* optional */ } }
  if (news) { feat.news = { perHour: news.perHour, z: +news.velocityZ.toFixed(1), sources: news.domains, headline: news.top[0]?.title }; if (news.burst) { se += 0.03; note = note ? note + ' · news burst' : 'news burst — wider error bar'; } }
  feat.src = srcs.join('+');
  feat.comps = parts;
  void subErr;
  return { family: 'politics', p: clamp(p, 0.005, 0.995), se: clamp(se, 0.015, 0.25), tradeable: !!tradeable, note, features: feat };
}
export { poissonPmf };
