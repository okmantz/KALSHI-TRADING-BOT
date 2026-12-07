// deepscan.js — the historical deep scan: thousands of settled Kalshi markets and the price each one traded at before it closed.
//
// Why: a price model and "price band" rules are only as good as the number of settled examples behind them. Quick Learn reads a few hundred
// markets; this reads up to ~12,000 (up to three price points each), using Kalshi's batch candlestick endpoint (up to 100 markets per request),
// so it takes minutes rather than hours. Rows are written to the same 'hist' store Quick Learn uses; the caller then runs Quick Learn, which
// trains the price table walk-forward and tests rules out of sample on ALL of it. Only real Kalshi data — missing prices are skipped.

import { snapshotAt, getCandles } from './lab.js';
import { pickHorizons, candlePeriod } from './quicklearn.js';
import { normalizeMarket } from './kalshi.js';
import { classify } from './classify.js';
import { pMap } from './util.js';

const HOUR = 3600;
const MAX_CANDLES = 9000; // Kalshi's limit is 10,000 per batch answer — stay under it

/** spread the sample over series (newest first inside each) so one busy series cannot crowd out the rest. Pure — exported for tests. */
export function sampleMarkets(markets, max = 12000, perSeries = 400) {
  const by = new Map();
  for (const m of markets) { const a = by.get(m.series) || []; a.push(m); by.set(m.series, a); }
  const groups = [...by.values()].map((a) => a.sort((x, y) => y.closeMs - x.closeMs).slice(0, perSeries));
  const out = [];
  for (let i = 0; out.length < max; i++) {
    let any = false;
    for (const g of groups) if (i < g.length) { out.push(g[i]); any = true; if (out.length >= max) break; }
    if (!any) break;
  }
  return out;
}

const windowOf = (m) => {
  const end = Math.floor(m.closeMs / 1000);
  const open = Number.isFinite(m.openMs) ? Math.floor(m.openMs / 1000) : end - 40 * HOUR;
  return [Math.max(open - 120, end - Math.ceil(Math.max(...pickHorizons(m)) * HOUR) - 2 * HOUR), end];
};

/** group markets that closed around the same time into batch requests that stay under the candle limit. Pure — exported for tests. */
export function planBatches(markets) {
  const out = [];
  for (const period of [60, 1]) {
    const list = markets.filter((m) => candlePeriod(m) === period).sort((a, b) => a.closeMs - b.closeMs);
    let cur = null;
    for (const m of list) {
      const [s, e] = windowOf(m);
      if (cur) {
        const lo = Math.min(cur.startTs, s), hi = Math.max(cur.endTs, e);
        if (cur.markets.length < 100 && (cur.markets.length + 1) * Math.ceil((hi - lo) / (period * 60)) <= MAX_CANDLES) { cur.markets.push(m); cur.startTs = lo; cur.endTs = hi; continue; }
        out.push(cur);
      }
      cur = { period, markets: [m], startTs: s, endTs: e };
    }
    if (cur) out.push(cur);
  }
  return out;
}

export async function deepScan(eng, { days = 45, maxMarkets = 12000, maxPages = 90, onProgress } = {}) {
  const t0 = eng.now();
  const sum = { ts: t0, days, listed: 0, traded: 0, read: 0, snapshots: 0, series: 0, categories: {}, failedBatches: 0, fallback: false };
  const step = (frac, text) => onProgress?.({ frac: Math.max(0, Math.min(1, frac)), text });

  // 1) what settled
  step(0.02, 'Listing Kalshi\'s settled markets…');
  const traded = [];
  // walk the period in 3-day windows (newest first) so one very busy day cannot be the whole sample
  const WIN = 3 * 86_400_000, windows = Math.max(1, Math.ceil((days * 86_400_000) / WIN));
  const perWindow = Math.max(1, Math.floor(maxPages / windows)), want = Math.ceil((maxMarkets * 2) / windows);
  const seen = new Set();
  let failed = null;
  for (let w = 0; w < windows; w++) {
    const params = { status: 'settled', limit: 1000, min_settled_ts: Math.floor((t0 - (w + 1) * WIN) / 1000), max_settled_ts: Math.floor((t0 - w * WIN) / 1000), mve_filter: 'exclude' };
    let kept = 0;
    try {
      for await (const rows of eng.client.paginate('/markets', params, 'markets', { maxPages: perWindow })) {
        sum.listed += rows.length;
        for (const raw of rows) {
          const m = normalizeMarket(raw);
          const vol = raw.volume_fp ?? raw.volume; // skip markets nobody traded (when Kalshi says so)
          if (seen.has(m.ticker) || !(m.result === 'yes' || m.result === 'no') || !m.closeMs || (vol !== undefined && !(Number(vol) > 0))) continue;
          seen.add(m.ticker); traded.push(m); kept++;
        }
        if (kept >= want) break;
      }
    } catch (e) { failed = e; }
    step(0.02 + 0.18 * ((w + 1) / windows), `Listed ${sum.listed.toLocaleString('en-US')} settled markets…`);
  }
  if (!sum.listed && failed) throw failed;
  sum.traded = traded.length;
  const known = new Set((await eng.store.entries('hist')).map(([k]) => k.split('|')[0]));
  const pick = sampleMarkets(traded.filter((m) => !known.has(m.ticker)), maxMarkets);
  sum.series = new Set(pick.map((m) => m.series)).size;
  if (!pick.length) { sum.snapshots = known.size; step(1, 'Everything recent is already learned.'); return sum; }
  await eng.loadSeriesMeta(pick.slice(0, 400)).catch(() => {});

  // 2) their prices before they closed
  const rows = [];
  const take = (m, candles) => {
    const closeTs = Math.floor(m.closeMs / 1000), cls = classify(m, eng.seriesMeta.get(m.series));
    let got = false;
    for (const h of pickHorizons(m)) {
      const snap = snapshotAt(candles, closeTs - Math.round(h * HOUR), { maxStaleSec: Math.min(36 * HOUR, Math.max(600, h * HOUR * 0.6)) });
      if (!snap) continue;
      got = true;
      rows.push({ ticker: m.ticker, event: m.event, series: m.series, category: cls.category, h, bid: snap.bid, ask: snap.ask, vol: snap.volume, result: m.result === 'yes' ? 1 : 0, closeTs, approx: !!snap.approx });
    }
    if (got) { sum.read++; sum.categories[cls.category] = (sum.categories[cls.category] || 0) + 1; }
  };
  const batches = planBatches(pick);
  let done = 0, broken = false;
  await pMap(batches, async (b) => {
    if (!broken) {
      try {
        const got = await eng.client.batchCandlesticks({ tickers: b.markets.map((m) => m.ticker), startTs: b.startTs, endTs: b.endTs, period: b.period });
        for (const m of b.markets) take(m, got.get(m.ticker) || []);
      } catch {
        sum.failedBatches++;
        if (sum.failedBatches >= 5 && sum.read === 0) broken = true; // the batch endpoint is not answering at all
      }
    }
    done++;
    step(0.2 + 0.75 * (done / batches.length), `Reading price history · ${sum.read.toLocaleString('en-US')} of ${pick.length.toLocaleString('en-US')} markets`);
  }, 3);

  // 3) last resort: one market at a time, a much smaller sample
  if (!sum.read) {
    sum.fallback = true;
    const few = sampleMarkets(pick, Math.min(800, pick.length), 60);
    let n = 0;
    await pMap(few, async (m) => {
      const [startTs, endTs] = windowOf(m);
      take(m, await getCandles(eng.client, m, startTs, endTs, null, candlePeriod(m)));
      if (++n % 25 === 0) step(0.2 + 0.75 * (n / few.length), `Reading price history · ${n} of ${few.length}`);
    }, 4);
  }
  for (let i = 0; i < rows.length; i += 2000) await eng.store.bulkPut('hist', rows.slice(i, i + 2000).map((r) => [`${r.ticker}|${r.h}`, r]));
  sum.snapshots = rows.length;
  step(1, `Read ${rows.length.toLocaleString('en-US')} price points.`);
  return sum;
}
