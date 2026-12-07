// models/snow.js — daily snowfall markets ("more than 2 inches of snow in New York on …").
//
// Snowfall is its own forecasting problem, separate from temperature and from rain/no-rain: the NUMBER of inches depends on
// precipitation amount × snow-to-liquid ratio (5:1 … 25:1 depending on temperature profile), and ensemble members badly under-spread both.
// Approach: for every ensemble member take the climate-day snowfall total (inches); turn each into a small cloud of outcomes by a
// log-normal multiplier whose spread widens with lead time (ratio + placement error); then P(strike) = share of the cloud inside the
// range (+½ pseudo-count at both ends so nothing is ever 0% or 100%). Zero-snow members stay zero — they are not multiplied into snow.
// Standard error is kept wide; the calibrator learns, per lead time, whether the whole thing runs hot or cold.

import { parseTickerDate } from '../kalshi.js';
import { CITIES } from './weather.js';
import { strikeToRange } from '../classify.js';
import { rng, randn, hashSeed } from '../ml.js';
import { lstOfLocal, lstDate, climateDayWindow, isNum, clamp } from '../util.js';

export function findSnowCity(m) {
  const t = `${m.title} ${m.subtitle} ${m.rules}`.toLowerCase();
  for (const [k, c] of Object.entries(CITIES)) if (c.words.some((w) => t.includes(w))) return { key: k, ...c };
  const code = (m.series || '').toUpperCase().replace(/^KX/, '').replace(/SNOW.*$/, '');
  for (const [k, c] of Object.entries(CITIES)) if (c.codes.includes(code)) return { key: k, ...c };
  return null;
}

/** pure: member day-totals (inches) → P(lo ≤ total < hi) with a lead-dependent multiplicative spread */
export function snowProbability(totals, [lo, hi], hoursAhead, { draws = 24, seed = 1 } = {}) {
  if (!totals.length) return null;
  const sd = clamp(0.25 + 0.0042 * hoursAhead, 0.25, 0.6); // ratio + placement uncertainty grows with lead
  const r = rng(seed);
  let inside = 0, n = 0;
  for (const x of totals) {
    for (let d = 0; d < draws; d++) {
      const v = x <= 0.005 ? 0 : x * Math.exp(sd * randn(r) - 0.5 * sd * sd);
      n++;
      const ok = v >= lo - 1e-9 && v < hi - 1e-9;
      if (ok) inside++;
    }
  }
  const p = (inside + 0.5) / (n + 1);
  return { p, n: totals.length, se: Math.max(0.07, Math.sqrt((p * (1 - p)) / Math.max(6, Math.min(totals.length, 40) / 2)) + 0.02) };
}

/** snowfall is reported to 0.1": turn Kalshi's strike wording into bounds on the (continuous) true total, half a tenth either side */
export function snowRange(strikeType, [lo, hi]) {
  const H = 0.05;
  switch (strikeType) {
    case 'greater': return [lo + H, hi];
    case 'greater_or_equal': return [lo - H, hi];
    case 'less': return [lo, hi - H];
    case 'less_or_equal': return [lo, hi + H];
    case 'between': return [lo - H, hi + H];
    default: return [lo, hi];
  }
}

export async function predictSnow(m, cls, ctx) {
  if (cls.snowKind !== 'daily') return null;
  const city = findSnowCity(m);
  const date = parseTickerDate(m.event) || parseTickerDate(m.ticker);
  const range = strikeToRange(m);
  if (!city || !date || !range) return null;
  const now = ctx.now();
  const lead = Math.round((Date.parse(date + 'T00:00:00Z') - Date.parse(lstDate(now, city.tz) + 'T00:00:00Z')) / 86400000);
  if (lead < 0 || lead > 3) return null;
  const key = `snow|${city.key}|${date}`;
  let pending = ctx.cache.get(key);
  if (pending === undefined) {
    pending = (async () => {
      const models = ctx.settings.weather.ensembleModels;
      const res = await Promise.allSettled(models.map((mm) => ctx.sources.ensembleSnow(city.lat, city.lon, city.tz, mm)));
      const totals = [], used = [];
      for (const r of res) {
        if (r.status !== 'fulfilled') continue;
        const { model, times, members } = r.value;
        const idx = times.map((t, i) => (lstOfLocal(t, city.tz) === date ? i : -1)).filter((i) => i >= 0);
        if (idx.length < 18) continue;
        let n = 0;
        for (const mem of members) { const xs = idx.map((i) => mem[i]).filter((v) => isNum(v)); if (xs.length >= idx.length * 0.7) { totals.push(xs.reduce((a, b) => a + b, 0)); n++; } }
        if (n) used.push(`${model}(${n})`);
      }
      return totals.length >= 10 ? { totals, used } : null;
    })().catch(() => null);
    ctx.cache.set(key, pending);
  }
  const ens = await pending;
  if (!ens) return null;
  const [w0] = climateDayWindow(date, city.tz);
  const hoursAhead = Math.max(0, (w0 + 12 * 3_600_000 - now) / 3_600_000);
  const r = snowProbability(ens.totals, snowRange(m.strikeType, range), hoursAhead, { seed: hashSeed(`${m.ticker}|${Math.floor(now / 3_600_000)}`) });
  const rules = `${m.rules} ${m.title} ${m.subtitle}`.toLowerCase();
  const defined = /snow/.test(rules) && /inch/.test(rules);
  const wet = ens.totals.filter((x) => x > 0.05).length;
  return {
    family: 'snow', p: clamp(r.p, 0.01, 0.99), se: r.se, tradeable: defined,
    note: defined ? '' : "This market's rules do not state a snowfall-in-inches definition we model — research only",
    features: { city: city.key, date, lead, lo: range[0], hi: range[1], members: ens.totals.length, snowy: wet, hrsAhead: +hoursAhead.toFixed(1), src: ens.used.join('+'), lat: city.lat, lon: city.lon },
  };
}
