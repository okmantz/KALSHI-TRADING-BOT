// models/rain.js — daily "will it rain?" markets.
// P(rain) = share of the pooled ensemble members (GFS + ECMWF + ICON, ~100 runs) whose local-day precipitation total
// reaches the market's threshold (default 0.01 in = NWS "measurable"), with a +½ pseudo-count so no member count ever
// gives a flat 0% or 100%. Raw ensemble rain probabilities are known to be over-confident, so the standard error is kept
// wide and the engine's learn/trust layer scales the model by its own track record against the market.
// Settlement semantics differ per series, so a market is only tradeable if its own rules text confirms the definition.

import { parseTickerDate } from '../kalshi.js';
import { CITIES } from './weather.js';
import { isNum, clamp, lstOfLocal, lstDate, climateDayWindow } from '../util.js';

const RAIN_LATLON = { CHI: { lat: 41.9742, lon: -87.9073, note: "Chicago rain markets settle at O'Hare (temperature uses Midway)" } };

/**
 * KXRAIN — the single "any precipitation today?" series (REPORT-V3 §4): the station is the LAST part of the ticker (KXRAIN-26DEC09-NYC).
 * suffix → [lat, lon, Open-Meteo time zone] of its settlement station, the 41 stations the validated overnight profile trades (see overnight.js).
 */
export const RAIN_STATIONS = {
  ABQ: [35.03, -106.6, 'America/Denver'], ATL: [33.63, -84.42, 'America/New_York'], AUS: [30.19, -97.66, 'America/Chicago'],
  BOS: [42.36, -71.03, 'America/New_York'], CHI: [41.98, -87.93, 'America/Chicago'], CLE: [41.41, -81.84, 'America/New_York'],
  CLL: [30.58, -96.36, 'America/Chicago'], CMH: [39.99, -82.91, 'America/New_York'], DAL: [32.89, -97.03, 'America/Chicago'],
  DC: [38.84, -77.04, 'America/New_York'], DEN: [39.85, -104.68, 'America/Denver'], DET: [42.22, -83.35, 'America/New_York'],
  DTW: [42.22, -83.35, 'America/New_York'], EWR: [40.69, -74.18, 'America/New_York'], HOU: [29.66, -95.27, 'America/Chicago'],
  IND: [39.73, -86.29, 'America/New_York'], LAX: [33.95, -118.4, 'America/Los_Angeles'], LEX: [38.03, -84.62, 'America/New_York'],
  LV: [36.08, -115.16, 'America/Los_Angeles'], MIA: [25.79, -80.31, 'America/New_York'], MIN: [44.89, -93.23, 'America/Chicago'],
  MKE: [42.95, -87.9, 'America/Chicago'], NOLA: [30.0, -90.26, 'America/Chicago'], NYC: [40.79, -73.97, 'America/New_York'],
  OKC: [35.4, -97.61, 'America/Chicago'], ORL: [28.54, -81.32, 'America/New_York'], PHIL: [39.87, -75.26, 'America/New_York'],
  PHX: [33.44, -112.06, 'America/Phoenix'], PIT: [40.48, -80.25, 'America/New_York'], PVD: [41.72, -71.43, 'America/New_York'],
  SAN: [32.74, -117.19, 'America/Los_Angeles'], SATX: [29.52, -98.46, 'America/Chicago'], SDF: [38.18, -85.74, 'America/New_York'],
  SEA: [47.46, -122.31, 'America/Los_Angeles'], SFO: [37.63, -122.4, 'America/Los_Angeles'], SGF: [37.24, -93.41, 'America/Chicago'],
  STL: [38.74, -90.37, 'America/Chicago'], TAM: [27.97, -82.53, 'America/New_York'], TPA: [27.97, -82.53, 'America/New_York'],
  TTN: [40.22, -74.75, 'America/New_York'], WPB: [26.67, -80.1, 'America/New_York'],
};

/** the station code of a rain market: the series suffix (KXRAINNYC → NYC), or the last ticker part for the single KXRAIN series */
export function rainCode(m) {
  const ser = String(m.series || '').toUpperCase();
  const code = ser.replace(/^KXRAIN/, '');
  if (code) return code;
  return ser === 'KXRAIN' ? String(m.ticker || '').toUpperCase().split('-').pop() : '';
}

export function findRainCity(m) {
  const code = rainCode(m);
  const st = RAIN_STATIONS[code];
  for (const [k, c] of Object.entries(CITIES)) if (c.codes.includes(code)) return { key: k, ...c, ...(RAIN_LATLON[k] || {}), ...(st && m.series === 'KXRAIN' ? { lat: st[0], lon: st[1], tz: st[2] } : {}) };
  if (st) return { key: code, name: code, lat: st[0], lon: st[1], tz: st[2], station: null, verified: false, codes: [code], words: [] };
  const t = `${m.title} ${m.subtitle} ${m.rules}`.toLowerCase();
  for (const [k, c] of Object.entries(CITIES)) if (c.words.some((w) => t.includes(w))) return { key: k, ...c, ...(RAIN_LATLON[k] || {}) };
  return null;
}

/** pure: pooled member day-totals → probability + standard error */
export function rainProbability(totals, thr, hoursAhead = 24) {
  const N = totals.length;
  if (!N) return null;
  const k = totals.filter((x) => x >= thr - 1e-9).length;
  const p = (k + 0.5) / (N + 1);
  // ensemble rain probabilities are least reliable several days out and sharpest within hours of the event: the error floor follows the lead time
  const floor = clamp(0.045 + 0.0011 * hoursAhead, 0.045, 0.11);
  const se = Math.max(floor, Math.sqrt((p * (1 - p)) / Math.max(4, Math.min(N, 40) / 2)));
  return { p, se, k, N };
}

export async function predictRain(m, cls, ctx) {
  if (cls.rainKind !== 'daily') return null;
  const city = findRainCity(m);
  const date = parseTickerDate(m.event) || parseTickerDate(m.ticker);
  if (!city || !date) return null;
  const thr = isNum(m.floor) ? Math.max(0.01, m.strikeType === 'greater' ? m.floor + 0.005 : m.floor) : 0.01;
  const key = `rain|${city.key}|${date}`;
  let pending = ctx.cache.get(key);
  if (pending === undefined) {
    pending = (async () => {
      const models = ctx.settings.weather.ensembleModels;
      const res = await Promise.allSettled(models.map((mm) => ctx.sources.ensemblePrecip(city.lat, city.lon, city.tz, mm)));
      const totals = [], used = [];
      for (const r of res) {
        if (r.status !== 'fulfilled') continue;
        const { model, times, members } = r.value;
        const idx = times.map((t, i) => (lstOfLocal(t, city.tz) === date ? i : -1)).filter((i) => i >= 0); // NWS climate day (local standard time)
        if (idx.length < 18) continue;
        let n = 0;
        for (const mem of members) {
          const xs = idx.map((i) => mem[i]).filter((v) => isNum(v));
          if (xs.length >= idx.length * 0.7) { totals.push(xs.reduce((a, b) => a + b, 0)); n++; }
        }
        if (n) used.push(`${model}(${n})`);
      }
      return totals.length >= 10 ? { totals, used } : null;
    })().catch(() => null);
    ctx.cache.set(key, pending);
  }
  const ens = await pending;
  if (!ens) return null;
  const now = ctx.now(), [w0] = climateDayWindow(date, city.tz);
  const hoursAhead = Math.max(0, (w0 + 12 * 3_600_000 - now) / 3_600_000);
  const r = rainProbability(ens.totals, thr, hoursAhead);
  // lock-in: if the station has already reported measurable rain today, the outcome is decided (settlement = day total ≥ threshold)
  let locked = null;
  if (city.station && lstDate(now, city.tz) === date && thr <= 0.0101) {
    try {
      // a "last hour" total reported in the day's first hour reaches back into the previous day — it must not decide this one
      const obs = (await ctx.sources.nwsObservations(city.station, city.tz)).filter((o) => (o.lst ?? o.date) === date && (!isNum(o.ts) || o.ts >= w0 + 3_600_000));
      const mm = obs.reduce((a, o) => a + (isNum(o.precipMm) ? o.precipMm : 0), 0);
      if (mm / 25.4 >= 0.0105) locked = mm / 25.4;
    } catch { /* obs optional */ }
  }
  const rules = `${m.rules} ${m.title} ${m.subtitle}`.toLowerCase();
  const defined = /0\.01|measurable/.test(rules) && /rain|precip/.test(rules);
  if (locked !== null && defined) return { family: 'rain', p: 0.995, se: 0.012, tradeable: true, note: 'measurable rain already reported at the station', features: { city: city.key, date, thr, observed: +locked.toFixed(3), hrsAhead: +hoursAhead.toFixed(1), lat: city.lat, lon: city.lon } };
  return {
    family: 'rain', p: clamp(r.p, 0.01, 0.99), se: r.se, tradeable: defined,
    note: defined ? '' : "This market's rules do not state the 0.01-inch measurable-rain definition we model — research only",
    features: { city: city.key, date, thr, members: r.N, wet: r.k, hrsAhead: +hoursAhead.toFixed(1), src: ens.used.join('+'), lat: city.lat, lon: city.lon },
  };
}
