// quicklearn.js — "Quick Learn": fill the model scorecards in minutes instead of weeks.
//
// A brand-new bot has no settled predictions, so every model is "unproven" and the live gate (30 settled events, significant skill)
// would take weeks of waiting. But Kalshi publishes every recently settled market together with its hourly price history, and the
// inputs our models use are archived too. So we REPLAY: for each recently settled market, at fixed times before it closed
// (2 h, 6 h, 24 h), we rebuild what the model would have said using only information available at that moment, read the market
// price at that moment, and score both against the real result. Every replayed row is tagged src:'backfill' so it can always be
// told apart from live predictions.
//
//   weather   archived forecast issued the DAY BEFORE (Open-Meteo previous-runs, lead 1) + bias/σ fitted ONLY on earlier days
//   crypto    Coinbase hourly candles up to the snapshot time → EWMA volatility + the same Student-t model the live engine uses
//   all       market-only evidence: settled price → outcome rows mined into price-pattern rules that must survive a walk-forward
//             (out-of-sample) test before they are deployed (models/calibration.js)
//
// What it can NOT do honestly (so it does not try): sports, politics and the other event families depend on live feeds that have no
// archive (live scores, cross-venue order books at the time). Those families learn from live predictions as markets settle.
//
// Everything here comes from real Kalshi data and real archived sources. Nothing is simulated or made up: when data is missing the
// row is skipped and the summary says so.

import { fetchSettledDiag, getCandles, snapshotAt, tradeSnapshot, toTrades, walkForward, deployableRules, sweepReplay } from './lab.js';
import { PriceTable } from './models/calibration.js';
import { scoreFamily } from './analytics.js';
import { findCity, intCdf, probRange } from './models/weather.js';
import { priorSigma } from './models/wxplus.js';
import { probCrypto, effectiveSeconds } from './models/crypto.js';
import { strikeToIntRange, strikeToRange, classify } from './classify.js';
import { posterior } from './edge.js';
import { parseTickerDate } from './kalshi.js';
import { pMap, mean, std, num, isNum, clamp } from './util.js';

const DAY = 86_400_000, HOUR = 3_600_000;
export const QL_HORIZONS = [2, 6, 24];
const H_CANDIDATES = [24, 6, 2, 1, 0.5, 0.25];

/**
 * Hours-before-close at which to read one settled market's price. Kalshi's newest settled markets are dominated by short-lived ones (esports and
 * in-game sports markets, 15-minute and hourly crypto, same-day ranges) that opened less than an hour before they closed — a fixed 2 h / 6 h / 24 h
 * schedule finds nothing for them, which is exactly how a Quick Learn can run, show a progress bar, and score zero markets. So the schedule follows
 * the market's own lifetime: only moments at which the market already existed, at most three, spread from early to late. Pure — exported for tests.
 */
export function pickHorizons(m) {
  const life = Number.isFinite(m.openMs) && Number.isFinite(m.closeMs) && m.closeMs > m.openMs ? (m.closeMs - m.openMs) / HOUR : Infinity;
  if (life >= 28) return QL_HORIZONS.slice();
  const valid = H_CANDIDATES.filter((h) => h <= life * 0.85).sort((a, b) => b - a);
  if (!valid.length) return [Math.max(0.05, +(life * 0.5).toFixed(3))];
  const spread = (a) => (a.length <= 3 ? a : [a[0], a[Math.floor((a.length - 1) / 2)], a[a.length - 1]]);
  const long = valid.filter((h) => h >= 1); // day-ahead style markets (weather, daily ranges): keep the hour-scale moments, a price 15 minutes out says little
  return spread(long.length >= 2 ? long : valid);
}
/** candle size for a market: one-minute candles for anything that lived under 7 hours (hourly candles would hold one or two bars), hourly otherwise */
export const candlePeriod = (m) => (Number.isFinite(m.openMs) && Number.isFinite(m.closeMs) && m.closeMs - m.openMs < 7 * HOUR ? 1 : 60);

/** which series to learn from: everything the live scan sees, a few per category (biggest first), model families first */
export function pickSeries(markets, { maxSeries = 28, perCategory = 4 } = {}) {
  const by = new Map();
  for (const m of markets) {
    const cls = m.cls || classify(m);
    const e = by.get(m.series) || { series: m.series, n: 0, family: cls.family, category: cls.category };
    e.n++; by.set(m.series, e);
  }
  const modelled = (f) => f === 'weather' || f === 'crypto';
  const list = [...by.values()].sort((a, b) => (modelled(b.family) - modelled(a.family)) || b.n - a.n);
  const perCat = new Map(), out = [];
  for (const e of list) {
    const k = e.category, c = perCat.get(k) || 0;
    if (c >= (modelled(e.family) ? perCategory * 2 : perCategory)) continue;
    perCat.set(k, c + 1); out.push(e);
    if (out.length >= maxSeries) break;
  }
  return out;
}

/** the most informative settled markets of one series: recent events, and within each the most traded strikes (the near-the-money ones) */
export function pickSettled(markets, { since, maxEvents = 18, perEvent = 3 } = {}) {
  const ev = new Map();
  for (const m of markets) if (m.closeMs >= since) { const a = ev.get(m.event) || []; a.push(m); ev.set(m.event, a); }
  const events = [...ev.values()].sort((a, b) => b[0].closeMs - a[0].closeMs).slice(0, maxEvents);
  return events.flatMap((a) => a.sort((x, y) => (y.volume || 0) - (x.volume || 0)).slice(0, perEvent));
}

// ------------------------------------------------------------------ weather replay
/**
 * Weather rows for one city: forecast issued the day before (lead 1), bias and σ estimated from EARLIER days only (expanding window,
 * shrunk toward zero bias / the textbook σ while there are few of them). Pure given its inputs — exported for tests.
 */
export function weatherReplay({ snaps, fcByDate, cityKey }) {
  const days = [...new Set(snaps.map((s) => s.date))].sort();
  const actual = new Map();
  for (const s of snaps) if (isNum(s.actual)) actual.set(`${s.date}|${s.dir}`, s.actual);
  const out = [];
  for (const s of snaps) {
    const f = fcByDate.get(s.date);
    const fc = f ? (s.dir === 'low' ? f.fcstMinF : f.fcstMaxF) : NaN;
    if (!isNum(fc)) continue;
    // errors on days strictly before this one
    const errs = [];
    for (const d of days) { if (d >= s.date) break; const a = actual.get(`${d}|${s.dir}`), g = fcByDate.get(d); const x = g ? (s.dir === 'low' ? g.fcstMinF : g.fcstMaxF) : NaN; if (isNum(a) && isNum(x)) errs.push(a - x); }
    const n = errs.length;
    const bias = n ? mean(errs) * (n / (n + 8)) : 0;
    const sig0 = priorSigma(24 + s.h);
    const sigma = n >= 5 ? Math.max(1, Math.sqrt(((n - 1) * std(errs) ** 2 + 6 * sig0 * sig0) / (n - 1 + 6))) : sig0;
    const F = intCdf({ pts: [{ x: fc, w: 1 }], W: 1, obsInt: null }, sigma, bias, s.dir);
    const p = probRange(F, s.range);
    const variants = [];
    for (const sg of [0.8, 1.3]) for (const sh of [-0.8, 0.8]) variants.push(probRange(intCdf({ pts: [{ x: fc, w: 1 }], W: 1, obsInt: null }, sigma * sg, bias + sh, s.dir), s.range));
    const se = Math.max(0.025, (Math.max(p, ...variants) - Math.min(p, ...variants)) / 3);
    out.push({ ...s, family: 'weather', sub: cityKey, pRaw: clamp(p, 0.003, 0.997), se, features: { fcst: +fc.toFixed(1), bias: +bias.toFixed(2), sigma: +sigma.toFixed(2), trainDays: n } });
  }
  return out;
}

// ------------------------------------------------------------------ crypto replay
function ewmaVar(closes, lambda) {
  let v = null;
  for (let i = 1; i < closes.length; i++) { const r = Math.log(closes[i] / closes[i - 1]); if (!Number.isFinite(r)) continue; v = v === null ? r * r : lambda * v + (1 - lambda) * r * r; }
  return v;
}
/**
 * One crypto row: spot = the last hourly close at or before the snapshot, volatility = EWMA of the 168 hourly returns before it.
 * bars: [{ t (bar start ms), c }] oldest→newest, hourly. Returns null when the history does not cover the moment. Pure — exported for tests.
 */
export function cryptoReplayOne({ bars, snapMs, closeMs, range, settings }) {
  let i = -1;
  for (let k = 0; k < bars.length; k++) { if (bars[k].t + HOUR <= snapMs) i = k; else break; }
  if (i < 48) return null;
  if (snapMs - (bars[i].t + HOUR) > 2 * HOUR) return null; // a gap in the history
  const closes = bars.slice(Math.max(0, i - 168), i + 1).map((b) => b.c);
  const v = ewmaVar(closes, 0.985);
  if (!(v > 0)) return null;
  const sigma = Math.sqrt(v / 3600) * (settings.crypto?.volMult ?? 1);
  const T = (closeMs - snapMs) / 1000;
  if (!(T > 20)) return null;
  const Teff = effectiveSeconds(T, settings.crypto?.settleAvgSec ?? 0);
  const nu = settings.crypto?.tailDof ?? 5;
  const args = { S0: bars[i].c, lo: range[0], hi: range[1], T: Teff, nu };
  const p = probCrypto({ ...args, sigma }), a = probCrypto({ ...args, sigma: sigma * 0.8 }), b = probCrypto({ ...args, sigma: sigma * 1.3 });
  const se = Math.max(0.02, (Math.max(p, a, b) - Math.min(p, a, b)) / 3 + (T > 6 * 3600 ? 0.02 : 0));
  return { pRaw: clamp(p, 0.003, 0.997), se, features: { spot: bars[i].c, annVol: +(sigma * Math.sqrt(31536000)).toFixed(3), hoursLeft: +(T / 3600).toFixed(2) } };
}

// ------------------------------------------------------------------ what went wrong, in words
/** collects every problem met on the way (counted, with the first error text) so the Learning page can say exactly where a run got stuck */
export class Diag {
  constructor() { this.m = new Map(); }
  note(key, e) { const o = this.m.get(key) || { key, count: 0, sample: '' }; o.count++; if (!o.sample) o.sample = String(e?.message || e || '').slice(0, 220); this.m.set(key, o); }
  list() { return [...this.m.values()].map((o) => ({ ...o, text: diagText(o.key) })); }
}
const DIAG_TEXT = {
  'settled-window': 'Kalshi refused the settled-markets time window — it was asked again without it',
  settled: 'Could not read Kalshi\'s list of settled markets',
  'settled-archive': 'Kalshi\'s archive of older settled markets could not be read',
  candles: 'Some price histories could not be read from Kalshi',
  'candles-archive': 'Some archived price histories could not be read from Kalshi',
  trades: 'Some trade histories could not be read from Kalshi',
  series: 'Kalshi\'s series list could not be read (categories fall back to the market titles)',
};
const diagText = (k) => DIAG_TEXT[k] || (k.startsWith('weather:') ? `Archived weather forecasts for ${k.slice(8)} could not be read — the temperature model was not replayed there` : k.startsWith('crypto:') ? `Price history for ${k.slice(7)} could not be read — the crypto model was not replayed` : k);

/** a few well-known series, used only when neither the scan nor Kalshi's recent-settlement list names any */
export const SEED_SERIES = ['KXHIGHNY', 'KXHIGHCHI', 'KXHIGHMIA', 'KXHIGHAUS', 'KXHIGHLAX', 'KXHIGHDEN', 'KXBTCD', 'KXETHD', 'KXINXU', 'KXNASDAQ100U'];

/**
 * Walk-forward market calibration (pure, exported for tests). snaps: [{ m: { closeMs }, cls: { category }, h, bid, ask, result }].
 * Markets are visited in order of closing time; every market is priced by a table that has seen ONLY markets that closed strictly earlier
 * (markets closing at the same instant are all predicted before any of them is learned from). Returns the out-of-sample rows and the table
 * after it has seen everything — the one the live engine uses.
 */
export function baselineWalkForward(snaps, { K = 40, warmup = 60 } = {}) {
  const sorted = [...snaps].sort((a, b) => a.m.closeMs - b.m.closeMs);
  const table = new PriceTable({ K });
  const rows = [];
  for (let i = 0; i < sorted.length;) {
    let j = i; while (j < sorted.length && sorted[j].m.closeMs === sorted[i].m.closeMs) j++;
    for (let k = i; k < j; k++) {
      const x = sorted[k], q = (x.bid + x.ask) / 2;
      if (table.n >= warmup) { const r = table.predict({ category: x.cls.category, h: x.h, q }); if (r) rows.push({ sn: x, q, r }); }
    }
    for (let k = i; k < j; k++) { const x = sorted[k]; table.add({ category: x.cls.category, h: x.h, q: (x.bid + x.ask) / 2, y: x.result }); }
    i = j;
  }
  return { rows, table };
}

/** spread the working set over series so one busy series cannot crowd the rest out */
function interleave(groups, cap) {
  const out = [], idx = groups.map(() => 0);
  while (out.length < cap) {
    let any = false;
    for (let g = 0; g < groups.length && out.length < cap; g++) if (idx[g] < groups[g].length) { out.push(groups[g][idx[g]++]); any = true; }
    if (!any) break;
  }
  return out;
}

// ------------------------------------------------------------------ the run
/**
 * eng: the Engine. Returns a summary and adds the replayed predictions to eng.preds (and the store). Never throws for a data problem — the
 * summary lists what failed (`problems`) and how far each step got (`stages`).
 *
 * It does not need the bot to be running or to have scanned: it asks Kalshi which markets settled recently across the whole exchange, learns
 * from the most active series, and — whatever the outside weather / crypto archives do — fills the "market calibration" scorecard from
 * Kalshi's own prices and results alone.
 */
export async function quickLearn(eng, { days, maxSeries = 28, maxMarkets = 520, onProgress } = {}) {
  const s = eng.s, t0 = eng.now();
  const D = days ?? s.learn?.quickDays ?? 21;
  const since = t0 - D * DAY;
  const diag = new Diag();
  const summary = { ts: t0, days: D, series: 0, settled: 0, snapshots: 0, backfill: {}, rules: 0, errors: [], tuned: null, durMs: 0, stages: {}, problems: [], headline: '' };
  const stage = (k, v) => { summary.stages[k] = v; };
  let done = 0, total = 1;
  const step = (txt) => onProgress?.({ done, total, text: txt });
  step('Asking Kalshi what settled recently…');

  // ---- 1. what to learn from: the most recently settled markets on the whole exchange (+ the series the scan sees, + a few well-known ones)
  const recent = await fetchSettledDiag(eng.client, null, { sinceTs: Math.floor(since / 1000), maxPages: 3, archive: false, diag });
  stage('recentSettled', recent.length);
  await eng.loadSeriesMeta(recent.slice(0, 400)).catch((e) => diag.note('series', e));
  const bySeries = new Map();
  for (const m of recent) { const a = bySeries.get(m.series) || []; a.push(m); bySeries.set(m.series, a); }
  const scanSeries = pickSeries([...eng.markets.values()], { maxSeries });
  const wanted = new Map(); // series → { family, category }
  const addSeries = (series, m) => { if (!series || wanted.has(series)) return; const cls = classify(m || { series, title: '', yesSub: '' }, eng.seriesMeta.get(series)); wanted.set(series, { family: cls.family, category: cls.category }); };
  for (const x of scanSeries) wanted.set(x.series, { family: x.family, category: x.category });
  const discovered = [...bySeries.entries()].sort((a, b) => b[1].length - a[1].length);
  const modelled = (f) => f === 'weather' || f === 'crypto';
  for (const [series, ms] of discovered) { if (wanted.size >= maxSeries * 2) break; addSeries(series, ms[0]); }
  if (!wanted.size) for (const sr of SEED_SERIES) addSeries(sr, null);
  const picked = [...wanted.entries()].map(([series, v]) => ({ series, ...v })).sort((a, b) => (modelled(b.family) - modelled(a.family)))
    .reduce((acc, x) => { const c = acc.cat.get(x.category) || 0, lim = modelled(x.family) ? 8 : 5; if (c < lim && acc.out.length < maxSeries * 2) { acc.cat.set(x.category, c + 1); acc.out.push(x); } return acc; }, { cat: new Map(), out: [] }).out;
  summary.series = picked.length;
  stage('series', picked.length);
  total = picked.length + 1; done = 0;

  // ---- 2. settled markets per series (recent list first; top-up per series for the modelled families and thin series)
  const groups = [];
  await pMap(picked, async (S) => {
    try {
      let list = bySeries.get(S.series) || [];
      if (list.length < 18 || modelled(S.family)) { const more = await fetchSettledDiag(eng.client, S.series, { sinceTs: Math.floor(since / 1000), maxPages: 3, diag }); const seen = new Set(list.map((x) => x.ticker)); list = [...list, ...more.filter((x) => !seen.has(x.ticker))]; }
      const pick = pickSettled(list, { since, ...(S.family === 'crypto' ? { maxEvents: 30, perEvent: 3 } : modelled(S.family) ? { maxEvents: 18, perEvent: 3 } : { maxEvents: 24, perEvent: 2 }) });
      if (pick.length) groups.push(pick);
    } catch (e) { summary.errors.push(`${S.series}: ${e.message || e}`); }
    done++; step(`Reading settled markets · ${S.series}`);
  }, 3);
  // already-learned non-modelled markets need no second download (their rows are stored); weather and crypto are always re-read because their replays learn from the days before
  const have = new Set((await eng.store.entries('hist')).map(([k]) => k.split('|')[0]));
  const isModelled = (m) => modelled(classify(m, eng.seriesMeta.get(m.series)).family);
  const work = interleave(groups.map((g) => g.filter((m) => isModelled(m) || !have.has(m.ticker))), maxMarkets);
  summary.settled = work.length;
  stage('settledMarkets', groups.reduce((a, g) => a + g.length, 0));
  stage('toRead', work.length);
  stage('alreadyKnown', groups.reduce((a, g) => a + g.length, 0) - work.length);

  // ---- 3. the market's price some time before it closed (candles; trades as a last resort). The moments follow each market's own lifetime (pickHorizons).
  total = work.length; done = 0;
  const rows = [], snaps = [];
  let tradeBudget = 250;
  const q = { quote: 0, approx: 0, viaTrades: 0, none: 0, shortLived: 0 };
  await pMap(work, async (m) => {
    const closeTs = Math.floor(m.closeMs / 1000);
    const hs = pickHorizons(m);
    const period = candlePeriod(m);
    if (period === 1) q.shortLived++;
    const lifeS = Number.isFinite(m.openMs) ? Math.max(0, closeTs - Math.floor(m.openMs / 1000)) : Infinity;
    const startTs = period === 1 ? Math.max(closeTs - Math.ceil(Math.max(...hs) * 3600) - 1800, closeTs - lifeS - 120) : closeTs - (Math.max(...hs) + 36) * 3600;
    // circuit breaker: if Kalshi keeps failing on price histories and nothing has been read yet, stop hammering it (the trade-price fallback below still runs)
    const failed = (diag.m.get('candles')?.count || 0) + (diag.m.get('candles-archive')?.count || 0);
    const candles = failed >= 24 && q.quote + q.approx === 0 ? [] : await getCandles(eng.client, m, startTs, closeTs, diag, period);
    const cls = classify(m, eng.seriesMeta.get(m.series));
    let trades = null;
    for (const h of hs) {
      const at = closeTs - Math.round(h * 3600);
      const stale = Math.min(36 * 3600, Math.max(600, h * 3600 * 0.6));
      let snap = snapshotAt(candles, at, { maxStaleSec: stale });
      if (!snap && tradeBudget > 0) {
        tradeBudget--;
        try { trades = trades || await eng.client.trades({ ticker: m.ticker, minTs: Math.max(0, startTs - 600), maxTs: closeTs, limit: 1000 }); snap = tradeSnapshot(trades, at); if (snap) q.viaTrades++; } catch (e) { diag.note('trades', e); }
      }
      if (!snap) { q.none++; continue; }
      if (snap.approx) q.approx++; else q.quote++;
      const result = m.result === 'yes' ? 1 : 0;
      rows.push({ ticker: m.ticker, event: m.event, series: m.series, category: cls.category, h, bid: snap.bid, ask: snap.ask, vol: snap.volume, result, closeTs, approx: !!snap.approx });
      snaps.push({ m, cls, h, snapMs: snap.ts * 1000, bid: snap.bid, ask: snap.ask, result, approx: !!snap.approx });
    }
  }, 4, () => { done++; if (done % 5 === 0 || done === work.length) step(`Reading price histories · ${done} of ${work.length}`); });
  summary.snapshots = snaps.length;
  stage('prices', { ...q });
  if (rows.length) await eng.store.bulkPut('hist', rows.map((r) => [`${r.ticker}|${r.h}`, r]));

  // ---- 4. model replays (weather, crypto) — these need outside archives; a failure here no longer stops anything else
  step('Replaying the models…');
  const add = [];
  const pushRow = (sn, fam, sub, r) => {
    const qm = (sn.bid + sn.ask) / 2;
    const post = posterior(r.pRaw, r.se, qm, s.edge.priorStrength);
    add.push({ id: `bf|${sn.m.ticker}|${sn.h}${fam === 'calibration' ? '|tbl' : ''}`, src: 'backfill', ts: sn.snapMs, ticker: sn.m.ticker, event: sn.m.event, series: sn.m.series, family: fam, sub, category: sn.cls.category, p: post.p, pRaw: r.pRaw, pCal: r.pRaw, leadH: sn.h, se: r.se, q: qm, bid: sn.bid, ask: sn.ask, closeMs: sn.m.closeMs, feeMeta: eng.feeMeta(sn.m.series), result: sn.result, features: r.features, ...(sn.approx ? { approxQuote: true } : {}) });
  };
  const wx = snaps.filter((x) => x.cls.family === 'weather');
  const byCity = new Map();
  for (const x of wx) {
    const city = findCity(x.m), date = parseTickerDate(x.m.event) || parseTickerDate(x.m.ticker), range = strikeToIntRange(x.m);
    if (!city || !date || !range) continue;
    const a = byCity.get(city.key) || { city, list: [] };
    a.list.push({ ...x, date, range, dir: x.cls.dir, actual: num(x.m.expirationValue) });
    byCity.set(city.key, a);
  }
  for (const { city, list } of byCity.values()) {
    try {
      const fc = await eng.sources.previousRunsDaily(city.lat, city.lon, city.tz, Math.min(92, D + 30), 1);
      const fcByDate = new Map(fc.map((d) => [d.date, d]));
      for (const r of weatherReplay({ snaps: list, fcByDate, cityKey: city.key })) pushRow(r, 'weather', city.key, r);
    } catch (e) { diag.note(`weather:${city.key}`, e); summary.errors.push(`weather ${city.key}: ${e.message || e}`); }
  }
  const cx = snaps.filter((x) => x.cls.family === 'crypto');
  const byCoin = new Map();
  for (const x of cx) { const a = byCoin.get(x.cls.coin) || []; a.push(x); byCoin.set(x.cls.coin, a); }
  for (const [coin, list] of byCoin) {
    try {
      const start = Math.min(...list.map((x) => x.snapMs)) - 9 * DAY;
      const bars = await eng.sources.barsRange(coin, 3600, start, eng.now());
      for (const x of list) {
        const range = strikeToRange(x.m);
        if (!range) continue;
        const r = cryptoReplayOne({ bars, snapMs: x.snapMs, closeMs: x.m.closeMs, range, settings: s });
        if (r) pushRow(x, 'crypto', coin, r);
      }
    } catch (e) { diag.note(`crypto:${coin}`, e); summary.errors.push(`crypto ${coin}: ${e.message || e}`); }
  }

  // ---- 5. market calibration: needs only Kalshi's own prices and results, so it always runs. Walk-forward, trained on stored history too.
  step('Training the market-calibration model…');
  try {
    const stored = (await eng.store.all('hist')).filter((r) => r && r.bid > 0 && r.ask > 0 && (r.result === 0 || r.result === 1) && r.closeTs);
    const seen = new Set(snaps.map((x) => `${x.m.ticker}|${x.h}`)), seenT = new Set(snaps.map((x) => x.m.ticker));
    const old = stored.filter((r) => !seen.has(`${r.ticker}|${r.h}`) && !(r.live && seenT.has(r.ticker))).map((r) => ({ m: { ticker: r.ticker, event: r.event, series: r.series, closeMs: r.closeTs * 1000 }, cls: { category: r.category }, h: r.h, snapMs: r.closeTs * 1000 - r.h * 3600_000, bid: r.bid, ask: r.ask, result: r.result, approx: !!r.approx }));
    const all = [...old, ...snaps];
    const { rows: oos, table } = baselineWalkForward(all);
    for (const r of oos.slice(-12000)) pushRow(r.sn, 'calibration', r.sn.cls.category, { pRaw: r.r.p, se: r.r.se, features: { kind: 'table', n: r.r.n, shift: +r.r.shift.toFixed(4) } });
    const sc = scoreFamily(add.filter((r) => r.family === 'calibration'));
    table.val = { ts: eng.now(), n: table.n, events: sc.events, skill: Number.isFinite(sc.skill) ? sc.skill : null, t: sc.t, ok: sc.events >= (s.gate?.minEvents ?? 30) && sc.skill > 0 && sc.t >= (s.gate?.minT ?? 1.65) };
    await eng.setPriceTable(table);
    stage('calibration', { trainedOn: table.n, scoredOutOfSample: oos.length, events: sc.events, skill: table.val.skill, beatsMarket: table.val.ok });
  } catch (e) { diag.note('calibration', e); summary.errors.push('market calibration: ' + (e.message || e)); }
  for (const r of add) summary.backfill[r.family] = (summary.backfill[r.family] || 0) + 1;
  const fresh = eng.addBackfill(add);
  stage('rowsAdded', fresh);
  if (eng.priceTable) { eng.refreshTableVal(); await eng.setPriceTable(eng.priceTable).catch(() => {}); } // judge the table on everything scored so far, live rows included

  // ---- 6. market-only evidence → price-pattern rules (must survive walk-forward)
  try {
    const allRows = (await eng.store.all('hist')).filter((r) => r && r.bid > 0 && r.ask > 0 && r.bid < r.ask && !r.approx);
    if (allRows.length) {
      const wf = walkForward(toTrades(allRows));
      const rules = deployableRules(wf).map((r) => ({ ...r, auto: true }));
      summary.rules = rules.length;
      summary.wf = wf.overall ? { pass: !!wf.overall.pass, n: wf.overall.n ?? null, t: wf.overall.t, roi: wf.overall.roi, rulesTried: wf.K } : { error: wf.error };
      const keep = (eng.calibRules || []).filter((r) => !r.auto);
      if (rules.length || (eng.calibRules || []).some((r) => r.auto)) await eng.setCalibRules([...keep, ...rules]);
    }
  } catch (e) { diag.note('price patterns', e); summary.errors.push('price patterns: ' + (e.message || e)); }

  // ---- 7. auto-tune the entry thresholds on the scored history (chosen on the earlier part, confirmed on the later part)
  if (s.learn?.autoTune !== false) summary.tuned = eng.autoTune();
  summary.problems = diag.list();
  summary.durMs = eng.now() - t0;
  summary.headline = learnHeadline(summary);
  return summary;
}

/** one plain sentence on how the run went — what the Learning page leads with */
export function learnHeadline(sum) {
  const rows = Object.values(sum.backfill || {}).reduce((a, b) => a + b, 0);
  if (rows > 0) return `Learned from ${sum.settled} recently settled Kalshi markets — ${rows} scored predictions added${sum.stages?.calibration?.beatsMarket ? '; the market-calibration model already beats the market out of sample' : ''}.`;
  const st = sum.stages || {};
  if (!st.recentSettled && !st.settledMarkets) return 'Kalshi returned no settled markets, so there was nothing to learn from. Check the connection (Settings → Account → Test connection); it retries on its own.';
  if (st.toRead === 0 && st.alreadyKnown > 0) return 'Everything Kalshi settled recently has already been learned — nothing new to add yet.';
  if (st.prices && !st.prices.quote && !st.prices.approx) return `Found ${st.settledMarkets} settled markets but Kalshi returned no price history for them, so none could be scored.`;
  return 'No predictions could be scored this time — see the problems listed below.';
}

/** pick minEdge / zConf from scored predictions; apply only when the held-out (later) part also made money. Pure — exported for tests. */
export function tuneEntry(preds, settings) {
  const r = sweepReplay(preds, settings);
  if (r.error || !r.best) return { applied: false, why: r.error || 'not enough trades to choose from' };
  const b = r.best;
  if (!(b.test.n >= 20 && b.test.roi > 0 && b.test.t >= 1)) return { applied: false, why: `held-out check did not confirm (n=${b.test.n}, ROI ${(b.test.roi * 100).toFixed(1)}%, t=${(b.test.t || 0).toFixed(2)})`, best: b };
  return { applied: true, minEdge: clamp(b.minEdge, 0.02, 0.1), zConf: clamp(b.zConf, 0.67, 1.64), test: b.test, train: b.train };
}
