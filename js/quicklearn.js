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

import { fetchSettled, getCandles, snapshotAt, toTrades, walkForward, deployableRules, sweepReplay } from './lab.js';
import { findCity, intCdf, probRange } from './models/weather.js';
import { priorSigma } from './models/wxplus.js';
import { probCrypto, effectiveSeconds } from './models/crypto.js';
import { strikeToIntRange, strikeToRange, classify } from './classify.js';
import { posterior } from './edge.js';
import { parseTickerDate } from './kalshi.js';
import { pMap, mean, std, num, isNum, clamp } from './util.js';

const DAY = 86_400_000, HOUR = 3_600_000;
export const QL_HORIZONS = [2, 6, 24];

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

// ------------------------------------------------------------------ the run
/**
 * eng: the Engine. Returns a summary and adds the replayed predictions to eng.preds (and the store).
 * Never throws for a data problem — the summary lists what failed.
 */
export async function quickLearn(eng, { days, maxSeries = 28, onProgress } = {}) {
  const s = eng.s, t0 = eng.now();
  const D = days ?? s.learn?.quickDays ?? 21;
  const since = t0 - D * DAY;
  const summary = { ts: t0, days: D, series: 0, settled: 0, snapshots: 0, backfill: {}, rules: 0, errors: [], tuned: null, durMs: 0 };
  const series = pickSeries([...eng.markets.values()], { maxSeries });
  const rows = [], snaps = [];
  let done = 0;
  const step = (txt) => onProgress?.({ done, total: series.length, text: txt });
  step('Reading Kalshi\'s settled markets…');
  await pMap(series, async (S) => {
    try {
      const settled = pickSettled(await fetchSettled(eng.client, S.series), { since, ...(S.family === 'crypto' ? { maxEvents: 30, perEvent: 3 } : {}) });
      summary.settled += settled.length;
      await pMap(settled, async (m) => {
        const closeTs = Math.floor(m.closeMs / 1000);
        let candles;
        try { candles = await getCandles(eng.client, m, closeTs - (Math.max(...QL_HORIZONS) + 3) * 3600, closeTs); } catch { candles = []; }
        const cls = classify(m, eng.seriesMeta.get(m.series));
        for (const h of QL_HORIZONS) {
          const snap = snapshotAt(candles, closeTs - h * 3600);
          if (!snap) continue;
          const result = m.result === 'yes' ? 1 : 0;
          rows.push({ ticker: m.ticker, event: m.event, series: m.series, category: cls.category, h, bid: snap.bid, ask: snap.ask, vol: snap.volume, result, closeTs });
          snaps.push({ m, cls, h, snapMs: snap.ts * 1000, bid: snap.bid, ask: snap.ask, result });
        }
      }, 4);
    } catch (e) { summary.errors.push(`${S.series}: ${e.message || e}`); }
    done++; step(`Learned from ${S.series}`);
  }, 3);
  summary.series = series.length;
  summary.snapshots = snaps.length;

  // ---- model replays
  const add = [];
  const pushRow = (sn, fam, sub, r) => {
    const q = (sn.bid + sn.ask) / 2;
    const post = posterior(r.pRaw, r.se, q, s.edge.priorStrength);
    add.push({ id: `bf|${sn.m.ticker}|${sn.h}`, src: 'backfill', ts: sn.snapMs, ticker: sn.m.ticker, event: sn.m.event, series: sn.m.series, family: fam, sub, category: sn.cls.category, p: post.p, pRaw: r.pRaw, pCal: r.pRaw, leadH: sn.h, se: r.se, q, bid: sn.bid, ask: sn.ask, closeMs: sn.m.closeMs, feeMeta: eng.feeMeta(sn.m.series), result: sn.result, features: r.features });
  };
  // weather — one archived-forecast download per city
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
    } catch (e) { summary.errors.push(`weather ${city.key}: ${e.message || e}`); }
  }
  // crypto — one hourly history download per coin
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
    } catch (e) { summary.errors.push(`crypto ${coin}: ${e.message || e}`); }
  }
  for (const r of add) summary.backfill[r.family] = (summary.backfill[r.family] || 0) + 1;
  eng.addBackfill(add);

  // ---- market-only evidence → price-pattern rules (must survive walk-forward)
  try {
    if (rows.length) {
      await eng.store.bulkPut('hist', rows.map((r) => [`${r.ticker}|${r.h}`, r]));
      const wf = walkForward(toTrades(rows));
      const rules = deployableRules(wf).map((r) => ({ ...r, auto: true }));
      summary.rules = rules.length;
      summary.wf = wf.overall ? { pass: !!wf.overall.pass, n: wf.overall.n ?? null, t: wf.overall.t, roi: wf.overall.roi, rulesTried: wf.K } : { error: wf.error };
      const keep = (eng.calibRules || []).filter((r) => !r.auto);
      if (rules.length || (eng.calibRules || []).some((r) => r.auto)) await eng.setCalibRules([...keep, ...rules]);
    }
  } catch (e) { summary.errors.push('price patterns: ' + (e.message || e)); }

  // ---- auto-tune the entry thresholds on the scored history (chosen on the earlier part, confirmed on the later part)
  if (s.learn?.autoTune !== false) summary.tuned = eng.autoTune();
  summary.durMs = eng.now() - t0;
  return summary;
}

/** pick minEdge / zConf from scored predictions; apply only when the held-out (later) part also made money. Pure — exported for tests. */
export function tuneEntry(preds, settings) {
  const r = sweepReplay(preds, settings);
  if (r.error || !r.best) return { applied: false, why: r.error || 'not enough trades to choose from' };
  const b = r.best;
  if (!(b.test.n >= 20 && b.test.roi > 0 && b.test.t >= 1)) return { applied: false, why: `held-out check did not confirm (n=${b.test.n}, ROI ${(b.test.roi * 100).toFixed(1)}%, t=${(b.test.t || 0).toFixed(2)})`, best: b };
  return { applied: true, minEdge: clamp(b.minEdge, 0.02, 0.1), zConf: clamp(b.zConf, 0.67, 1.64), test: b.test, train: b.train };
}
