// lab.js — Strategy Laboratory + backtesting. Everything here is computed from REAL Kalshi history
// (settled markets + hourly candlesticks) and real archived forecasts. Nothing is simulated or made up:
// if there is not enough data the functions say so instead of returning a number.

import { classify } from './classify.js';
import { feeDollars } from './fees.js';
import { evaluateMarket } from './edge.js';
import { intCdf, probRange, CITIES } from './models/weather.js';
import { strikeToIntRange } from './classify.js';
import { parseTickerDate, normalizeMarket } from './kalshi.js';
import { tStat, bootstrapMeanCI, mean, std, normInv, clamp, num, pMap, isNum, maxDrawdown, wilson } from './util.js';

const feeApprox = (c) => 0.07 * c * (1 - c); // per-contract fee at size (no cent-rounding drag)

// ---------------------------------------------------------------- data collection
const pickNum = (...v) => { for (const x of v) { const n = num(x); if (Number.isFinite(n)) return n; } return NaN; };

const HOUR_S = 3600;
const cdl = (c, side, k) => pickNum(c?.[side]?.[`${k}_dollars`], c?.[side]?.[k] / 100); // one price out of a candle: dollars string first, legacy cents second

/**
 * The market's quote at `tsLimit` (unix s), from hourly candles.
 *
 * Kalshi's candles are SPARSE: an hour with no activity has no candle at all, and a candle's bid or ask can be null / "0.0000" when that side of
 * the book was empty. So this walks BACK from the last candle at or before the moment to the latest one with a real two-sided quote (never
 * older than `maxStaleSec`). If none has one but a trade price exists, the quote is that price ± `halfSpread` and is flagged `approx` — good
 * enough to score a probability against, and conservative (wide) when it is used to test a trade.
 */
export function snapshotAt(candles, tsLimit, { maxStaleSec = 36 * HOUR_S, halfSpread = 0.02 } = {}) {
  const ok = (candles || []).filter((c) => c && c.end_period_ts <= tsLimit && c.end_period_ts >= tsLimit - maxStaleSec).sort((a, b) => b.end_period_ts - a.end_period_ts);
  for (const c of ok) {
    const bid = cdl(c, 'yes_bid', 'close'), ask = cdl(c, 'yes_ask', 'close');
    if (bid > 0 && ask > 0 && ask < 1 && bid < ask + 1e-9) return { bid, ask, ts: c.end_period_ts, volume: pickNum(c.volume_fp, c.volume, 0), approx: false };
  }
  for (const c of ok) {
    const px = pickNum(c.price?.close_dollars, c.price?.mean_dollars, c.price?.previous_dollars, c.price?.close / 100);
    if (px >= 0.03 && px <= 0.97) return { bid: Math.max(0.01, +(px - halfSpread).toFixed(4)), ask: Math.min(0.99, +(px + halfSpread).toFixed(4)), ts: c.end_period_ts, volume: pickNum(c.volume_fp, c.volume, 0), approx: true };
  }
  return null;
}

/** an approximate quote from the last TRADE at or before `tsLimit` (unix s) — the fallback when a market has no usable candles */
export function tradeSnapshot(trades, tsLimit, { halfSpread = 0.03 } = {}) {
  let best = null;
  for (const t of trades || []) {
    const ts = Math.floor(Date.parse(t.created_time || '') / 1000);
    if (!(ts <= tsLimit) || (best && ts <= best.ts)) continue;
    const px = pickNum(t.yes_price_dollars, t.yes_price / 100);
    if (px >= 0.03 && px <= 0.97) best = { ts, px };
  }
  return best ? { bid: Math.max(0.01, +(best.px - halfSpread).toFixed(4)), ask: Math.min(0.99, +(best.px + halfSpread).toFixed(4)), ts: best.ts, volume: 0, approx: true } : null;
}

/** does this candle list hold at least one usable quote or trade price? */
const usable = (c) => !!snapshotAt(c, Infinity, { maxStaleSec: Infinity });

/**
 * Candles for one settled market. Live candles first, then the archive (markets that settled before Kalshi's historical cutoff are only
 * there). Keeps whichever answers with something usable; never throws.
 */
export async function getCandles(client, m, startTs, endTs, diag = null, period = 60) {
  let live = [];
  try { live = await client.candlesticks({ series: m.series, ticker: m.ticker, startTs, endTs, period }); } catch (e) { diag?.note?.('candles', e); }
  if (live.length && usable(live)) return live;
  let hist = [];
  // a 404 from the archive just means "this market has not been moved to the archive yet" (every recently settled market) — not a failure worth reporting
  try { hist = await client.candlesticks({ series: m.series, ticker: m.ticker, startTs, endTs, period, historical: true }); } catch (e) { if (e?.status !== 404) diag?.note?.('candles-archive', e); }
  return hist.length ? hist : live;
}

/**
 * Settled markets of ONE series (or, with no series, the most recently settled markets of the whole exchange), live and archived.
 * `sinceTs` (unix s) asks Kalshi for a settlement-time window first; if that is refused or empty it asks again without it, so a filter
 * the server does not like can never be the reason nothing is learned. `diag` (optional) collects what happened at each step.
 */
export async function fetchSettledDiag(client, series, { sinceTs = null, maxPages = 5, archive = true, diag = null } = {}) {
  const all = new Map();
  const take = (ms) => { for (const raw of ms || []) { const m = normalizeMarket(raw); if ((m.result === 'yes' || m.result === 'no') && m.closeMs) all.set(m.ticker, m); } };
  let live = [];
  if (sinceTs) { try { live = await client.settledMarkets({ series, minSettledTs: sinceTs, maxPages }); } catch (e) { diag?.note?.('settled-window', e); } }
  if (!live.length) { try { live = await client.settledMarkets({ series, maxPages }); } catch (e) { diag?.note?.('settled', e); } }
  take(live);
  if (series && archive) { try { take(await client.settledMarkets({ series, historical: true, maxPages })); } catch (e) { diag?.note?.('settled-archive', e); } }
  return [...all.values()].sort((a, b) => b.closeMs - a.closeMs);
}
export const fetchSettled = (client, series) => fetchSettledDiag(client, series, { maxPages: 5 });

/** Pull settled markets + pre-close quotes for the given series. Returns rows; also persists to store.hist */
export async function collectSnapshots(client, { series, perSeries = 150, horizons = [1, 6, 24], store, onProgress, concurrency = 4 }) {
  const rows = [];
  let done = 0;
  for (const s of series) {
    const markets = (await fetchSettled(client, s)).slice(0, perSeries);
    const cat = classify({ series: s, title: markets[0]?.title || '', yesSub: '' }).category;
    await pMap(markets, async (m) => {
      const closeTs = Math.floor(m.closeMs / 1000);
      const H = Math.max(...horizons);
      const candles = await getCandles(client, m, closeTs - (H + 3) * 3600, closeTs);
      for (const h of horizons) {
        const snap = snapshotAt(candles, closeTs - h * 3600);
        if (!snap) continue;
        const row = { ticker: m.ticker, event: m.event, series: s, category: cat, h, bid: snap.bid, ask: snap.ask, vol: snap.volume, result: m.result === 'yes' ? 1 : 0, closeTs };
        rows.push(row);
      }
    }, concurrency, () => { done++; onProgress?.({ series: s, done, total: series.length * perSeries }); });
  }
  if (store) await store.bulkPut('hist', rows.map((r) => [`${r.ticker}|${r.h}`, r]));
  return rows;
}

// ---------------------------------------------------------------- calibration analysis
export function toTrades(rows) {
  const out = [];
  for (const r of rows) {
    const tests = [
      { side: 'yes', cost: r.ask, win: r.result === 1 },
      { side: 'no', cost: 1 - r.bid, win: r.result === 0 },
    ];
    for (const t of tests) {
      if (!(t.cost > 0.02 && t.cost < 0.98)) continue;
      const pnl = (t.win ? 1 - t.cost : -t.cost) - feeApprox(t.cost);
      out.push({ ...r, side: t.side, cost: t.cost, win: t.win, pnl, bucket: Math.floor(t.cost * 10) / 10 });
    }
  }
  return out;
}

const gkey = (t) => `${t.category}|${t.side}|${t.bucket}|${t.h}`;

export function bucketTable(trades, minN = 20) {
  const g = new Map();
  for (const t of trades) { const k = gkey(t); if (!g.has(k)) g.set(k, []); g.get(k).push(t); }
  const rows = [];
  for (const [k, ts] of g) {
    if (ts.length < minN) continue;
    const pnl = ts.map((x) => x.pnl);
    const st = tStat(pnl, ts.map((x) => x.event));
    const wins = ts.filter((x) => x.win).length;
    const [wlo, whi] = wilson(wins, ts.length);
    rows.push({ category: ts[0].category, side: ts[0].side, lo: ts[0].bucket, hi: ts[0].bucket + 0.1, h: ts[0].h, n: ts.length, events: st.clusters, winRate: wins / ts.length, avgCost: mean(ts.map((x) => x.cost)), winLo: wlo, winHi: whi, meanPnl: st.mean, roi: st.mean / mean(ts.map((x) => x.cost)), t: st.t });
  }
  return rows.sort((a, b) => b.t - a.t);
}

/**
 * Walk-forward validation of "buy this bucket" rules. Rules are selected on the earliest `trainFrac` of
 * history (with a multiple-testing-adjusted t threshold) and evaluated only on later data, one trade per market.
 */
export function walkForward(trades, { trainFrac = 0.6, minN = 40, minEvents = 15, alpha = 0.1, minTestN = 30 } = {}) {
  if (trades.length < 200) return { error: `Need more history: ${trades.length} candidate trades (≥200 required).` };
  const times = trades.map((t) => t.closeTs).sort((a, b) => a - b);
  const cut = times[Math.floor(times.length * trainFrac)];
  const train = trades.filter((t) => t.closeTs < cut), test = trades.filter((t) => t.closeTs >= cut);
  const groups = new Map();
  for (const t of train) { const k = gkey(t); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  const eligible = [...groups.values()].filter((g) => g.length >= minN);
  const K = Math.max(1, eligible.length);
  const tMin = clamp(normInv(1 - alpha / K), 2, 4.5);
  const rules = [];
  for (const g of eligible) {
    const st = tStat(g.map((x) => x.pnl), g.map((x) => x.event));
    if (st.clusters >= minEvents && st.mean > 0 && st.t >= tMin) {
      const wins = g.filter((x) => x.win).length;
      rules.push({ category: g[0].category, side: g[0].side, lo: g[0].bucket, hi: g[0].bucket + 0.1, h: g[0].h, n: g.length, winRate: wins / g.length, trainT: st.t, trainRoi: st.mean / mean(g.map((x) => x.cost)), key: gkey(g[0]) });
    }
  }
  rules.sort((a, b) => b.trainT - a.trainT);
  const ruleKeys = new Map(rules.map((r, i) => [r.key, i]));
  // test: one trade per ticker, best (highest train-t) matching rule
  const pick = new Map();
  for (const t of test) {
    const k = gkey(t);
    if (!ruleKeys.has(k)) continue;
    const rank = ruleKeys.get(k);
    const cur = pick.get(t.ticker);
    if (!cur || rank < cur.rank) pick.set(t.ticker, { rank, t });
  }
  const picked = [...pick.values()].map((x) => x.t).sort((a, b) => a.closeTs - b.closeTs);
  const pnl = picked.map((x) => x.pnl);
  const overall = tStat(pnl, picked.map((x) => x.event));
  const cum = []; let c = 0; for (const x of pnl) { c += x; cum.push(c); }
  const cost = picked.reduce((s, x) => s + x.cost, 0);
  overall.roi = cost ? sum(pnl) / cost : 0;
  overall.ci = bootstrapMeanCI(pnl);
  overall.pass = picked.length >= minTestN && overall.t >= 1.65 && overall.mean > 0;
  overall.curve = cum;
  overall.maxDD = maxDrawdown(cum.map((x) => x + 100));
  for (const r of rules) {
    const ts = picked.filter((x) => gkey(x) === r.key);
    const st = tStat(ts.map((x) => x.pnl), ts.map((x) => x.event));
    r.oosN = ts.length; r.oosMean = st.mean; r.oosT = st.t;
  }
  return { cut, nTrain: train.length, nTest: test.length, K, tMin, rules, overall };
}
const sum = (a) => a.reduce((s, x) => s + x, 0);

/** rules safe to deploy: whole OOS test passed AND the rule itself earned money out-of-sample */
export function deployableRules(wf) {
  if (!wf?.overall?.pass) return [];
  return wf.rules.filter((r) => r.oosN >= 10 && r.oosMean > 0).map((r) => ({ category: r.category, side: r.side, lo: r.lo, hi: r.hi, h: r.h, n: r.n, winRate: r.winRate, oosT: +r.oosT.toFixed(2) }));
}

// ---------------------------------------------------------------- weather calibration + P&L backtest
function weatherSeriesFor(city) {
  const out = [];
  for (const c of city.codes) out.push(`KXHIGH${c}`, `KXHIGHT${c}`);
  return out;
}

export async function loadWeatherHistory(client, sources, cityKey, { days = 90 } = {}) {
  const city = CITIES[cityKey];
  const events = new Map(); // date -> { markets: [], actual }
  for (const s of weatherSeriesFor(city)) {
    const ms = await fetchSettled(client, s);
    for (const m of ms) {
      const date = parseTickerDate(m.event) || parseTickerDate(m.ticker);
      if (!date) continue;
      const e = events.get(date) || { date, markets: [] };
      e.markets.push(m);
      const v = num(m.expirationValue);
      if (Number.isFinite(v)) e.actual = v;
      events.set(date, e);
    }
  }
  const fc = await sources.previousRunsDaily(city.lat, city.lon, city.tz, Math.min(days, 92), 1);
  const fmap = new Map(fc.map((d) => [d.date, d.fcstMaxF]));
  const out = [];
  for (const e of events.values()) if (isNum(e.actual) && fmap.has(e.date)) out.push({ ...e, fcst: fmap.get(e.date) });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export function errorStats(days) {
  const err = days.map((d) => d.actual - d.fcst);
  return { n: err.length, bias: mean(err), sigma: Math.max(1, std(err)), mae: mean(err.map(Math.abs)) };
}

export async function fitWeatherCalibration(client, sources, settings, { cityKeys, days = 90, onProgress } = {}) {
  const keys = cityKeys || Object.entries(CITIES).filter(([, c]) => c.verified).map(([k]) => k);
  const cal = {}, detail = {};
  for (const k of keys) {
    try {
      const hist = await loadWeatherHistory(client, sources, k, { days });
      onProgress?.(k, hist.length);
      if (hist.length < 20) { detail[k] = { error: `only ${hist.length} usable days` }; continue; }
      const st = errorStats(hist);
      cal[k] = { bias: +st.bias.toFixed(2), sigma: +st.sigma.toFixed(2), n: st.n };
      detail[k] = { ...st, days: hist.length };
    } catch (e) { detail[k] = { error: String(e.message || e) }; }
  }
  return { cal, detail };
}

export async function weatherPnlBacktest(client, sources, settings, { cityKeys, days = 90, horizonH = 30, trainFrac = 0.5, onProgress } = {}) {
  const keys = cityKeys || Object.entries(CITIES).filter(([, c]) => c.verified).map(([k]) => k);
  const trades = [];
  const perCity = {};
  for (const k of keys) {
    let hist;
    try { hist = await loadWeatherHistory(client, sources, k, { days }); } catch (e) { perCity[k] = { error: String(e.message || e) }; continue; }
    if (hist.length < 24) { perCity[k] = { error: `only ${hist.length} usable days` }; continue; }
    const split = Math.floor(hist.length * trainFrac);
    const st = errorStats(hist.slice(0, split));
    const testDays = hist.slice(split);
    let nTr = 0;
    await pMap(testDays, async (d) => {
      for (const m of d.markets) {
        const range = strikeToIntRange(m);
        if (!range) continue;
        const closeTs = Math.floor(m.closeMs / 1000);
        const candles = await getCandles(client, m, closeTs - (horizonH + 3) * 3600, closeTs);
        const snap = snapshotAt(candles, closeTs - horizonH * 3600);
        if (!snap) continue;
        const F = intCdf({ pts: [{ x: d.fcst, w: 1 }], W: 1, obsInt: null }, st.sigma, st.bias, 'high');
        const p = probRange(F, range);
        const mk = { ...m, bid: snap.bid, ask: snap.ask, askSize: 50, bidSize: 50 };
        const ev = evaluateMarket(mk, { p, se: 0.03 }, settings, { feeType: 'quadratic', multiplier: 1 }, 10);
        const b = ev.best;
        if (!b || ev.reasons.length) continue;
        const win = (b.side === 'yes') === (m.result === 'yes');
        const fee = feeDollars({ price: b.price, count: 10 }) / 10;
        const pnl = (win ? 1 - b.price : -b.price) - fee;
        trades.push({ city: k, date: d.date, event: m.event, ticker: m.ticker, side: b.side, cost: b.price, p: ev.post.p, win, pnl, closeTs });
        nTr++;
      }
    }, 3, () => onProgress?.(k));
    perCity[k] = { days: hist.length, trainDays: split, testDays: testDays.length, bias: +st.bias.toFixed(2), sigma: +st.sigma.toFixed(2), mae: +st.mae.toFixed(2), trades: nTr };
  }
  trades.sort((a, b) => a.closeTs - b.closeTs);
  const pnl = trades.map((t) => t.pnl);
  const overall = tStat(pnl, trades.map((t) => t.event));
  const cost = sum(trades.map((t) => t.cost));
  overall.roi = cost ? sum(pnl) / cost : 0;
  overall.ci = bootstrapMeanCI(pnl);
  let c = 0; overall.curve = pnl.map((x) => (c += x));
  overall.pass = trades.length >= 30 && overall.t >= 1.65 && overall.mean > 0;
  return { trades, perCity, overall, horizonH };
}

// ---------------------------------------------------------------- replay of the live prediction log
export function replayLog(preds, settings, overrides = {}) {
  const s = JSON.parse(JSON.stringify(settings));
  Object.assign(s.edge, overrides.edge || {});
  const rows = preds.filter((p) => (p.result === 0 || p.result === 1) && isNum(p.bid) && isNum(p.ask)).sort((a, b) => a.ts - b.ts);
  const taken = new Set();
  const trades = [];
  for (const r of rows) {
    if (taken.has(r.ticker)) continue;
    const m = { bid: r.bid, ask: r.ask, askSize: 100, bidSize: 100, last: r.q };
    const ev = evaluateMarket(m, { p: r.pRaw ?? r.p, se: r.se }, s, r.feeMeta || {}, 10);
    if (!ev.best || ev.reasons.length) continue;
    taken.add(r.ticker);
    const b = ev.best;
    const win = (b.side === 'yes') === (r.result === 1);
    trades.push({ ticker: r.ticker, event: r.event, family: r.family, ts: r.ts, side: b.side, cost: b.price, pnl: (win ? 1 - b.price : -b.price) - b.fee1 });
  }
  const st = tStat(trades.map((t) => t.pnl), trades.map((t) => t.event));
  const cost = sum(trades.map((t) => t.cost));
  return { n: trades.length, events: st.clusters || 0, meanPnl: st.mean, roi: cost ? sum(trades.map((t) => t.pnl)) / cost : 0, t: st.t, total: sum(trades.map((t) => t.pnl)), trades };
}

/** chronological split: choose minEdge/zConf on the first part, report on the held-out remainder */
export function sweepReplay(preds, settings, { trainFrac = 0.6 } = {}) {
  const rows = preds.filter((p) => p.result === 0 || p.result === 1).sort((a, b) => a.ts - b.ts);
  if (rows.length < 100) return { error: `Need ≥100 resolved predictions (have ${rows.length}).` };
  const cut = rows[Math.floor(rows.length * trainFrac)].ts;
  const train = rows.filter((r) => r.ts < cut), test = rows.filter((r) => r.ts >= cut);
  const grid = [];
  for (const minEdge of [0.02, 0.03, 0.04, 0.06, 0.08, 0.1]) for (const zConf of [0, 0.67, 1.28, 1.64]) {
    const o = { edge: { minEdge, zConf } };
    const a = replayLog(train, settings, o), b = replayLog(test, settings, o);
    grid.push({ minEdge, zConf, train: { n: a.n, roi: a.roi, t: a.t }, test: { n: b.n, roi: b.roi, t: b.t } });
  }
  const best = [...grid].filter((g) => g.train.n >= 20).sort((x, y) => y.train.t - x.train.t)[0] || null;
  return { cut, nTrain: train.length, nTest: test.length, grid, best, note: 'Parameters are picked on the training split only; the test columns are the honest numbers.' };
}
