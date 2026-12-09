// overnight.js — the validated "hiwin" overnight weather profile (REPORT-V3 / patch P11-P13), as an engine strategy.
//
// WHAT WAS VALIDATED: daily-HIGH temperature ladders (24 US cities) and KXRAIN any-precipitation binaries (41 stations), priced by the lean
// proxy in models/lean.js, decided hourly between 00:00 and 08:00 UTC on markets whose climate day is today's UTC date, only when the
// posterior win chance is ≥ 75% and the lower-bound edge after fees is ≥ 4¢. Earliest firing hour wins per market. On held-out data
// (Nov 1 – Dec 7 2026, selection on October only): n=118, win 76.3%, +10.3¢ a contract after fees (95% range +2.7¢ to +18.0¢).
// Daily-LOW ladders are excluded: negative in the October selection window and on test.
//
// WHAT THAT DOES NOT PROVE: it was not pre-registered (one subfamily rule was chosen during the run), the win-rate range reaches down to 67.8%,
// December was weaker (n=19, win 73.7%), and the backtest used archived day-before forecasts while the live bot reads the current run.
// So the strategy starts as a PAPER strategy and only trades real money after its own forward record re-confirms the bars (strategies.js):
// at least 50 settled trades, win rate ≥ 75%, expectancy after fees > 0 with its 95% range above 0.

import { parseTickerDate } from './kalshi.js';
import { lstOfLocal } from './util.js';
import { RAIN_STATIONS } from './models/rain.js';
import { leanHigh, leanRain, hiwinDecision, HIWIN } from './models/lean.js';

/** daily-HIGH series → [lat, lon, Open-Meteo time zone] — the 24 series of the validated universe, with the forecast coordinates the backtest used */
export const LEAN_HIGH = {
  KXHIGHNY: [40.78, -73.97, 'America/New_York'], KXHIGHCHI: [41.79, -87.75, 'America/Chicago'], KXHIGHMIA: [25.79, -80.32, 'America/New_York'],
  KXHIGHLAX: [33.94, -118.41, 'America/Los_Angeles'], KXHIGHDEN: [39.86, -104.67, 'America/Denver'], KXHIGHAUS: [30.19, -97.67, 'America/Chicago'],
  KXHIGHPHIL: [39.87, -75.24, 'America/New_York'], KXHIGHTATL: [33.64, -84.43, 'America/New_York'], KXHIGHTBOS: [42.36, -71.01, 'America/New_York'],
  KXHIGHTDAL: [32.85, -96.85, 'America/Chicago'], KXHIGHTDC: [38.85, -77.04, 'America/New_York'], KXHIGHTEWR: [40.69, -74.17, 'America/New_York'],
  KXHIGHTHOU: [29.65, -95.28, 'America/Chicago'], KXHIGHTLV: [36.08, -115.15, 'America/Los_Angeles'], KXHIGHTMIN: [44.88, -93.22, 'America/Chicago'],
  KXHIGHTNOLA: [29.99, -90.26, 'America/Chicago'], KXHIGHTOKC: [35.39, -97.6, 'America/Chicago'], KXHIGHTPHX: [33.44, -112.07, 'America/Phoenix'],
  KXHIGHTSAN: [32.73, -117.19, 'America/Los_Angeles'], KXHIGHTSATX: [29.53, -98.47, 'America/Chicago'], KXHIGHTSDF: [38.17, -85.74, 'America/New_York'],
  KXHIGHTSEA: [47.45, -122.31, 'America/Los_Angeles'], KXHIGHTSFO: [37.62, -122.38, 'America/Los_Angeles'], KXHIGHTTTN: [40.22, -74.75, 'America/New_York'],
};

/** UTC decision window. → { inWindow, day (UTC date, YYYY-MM-DD), hour } */
export function overnightWindow(nowMs, { startHourUtc = 0, endHourUtc = 8 } = {}) {
  const d = new Date(nowMs), hour = d.getUTCHours();
  return { inWindow: hour >= startHourUtc && hour <= endHourUtc, day: d.toISOString().slice(0, 10), hour };
}

/** what the validated profile covers: { kind: 'hi'|'rain', lat, lon, tz, code } or null. Lows and every other series are not covered. */
export function overnightSpec(m) {
  const ser = String(m?.series || '').toUpperCase();
  const hi = LEAN_HIGH[ser];
  if (hi) return { kind: 'hi', lat: hi[0], lon: hi[1], tz: hi[2], code: ser };
  if (ser === 'KXRAIN') {
    const code = String(m.ticker || '').toUpperCase().split('-').pop(), st = RAIN_STATIONS[code];
    if (st) return { kind: 'rain', lat: st[0], lon: st[1], tz: st[2], code };
  }
  return null;
}

/**
 * One member value per forecast system for the climate day `date`: the day's highest hourly temperature, or the day's precipitation in inches.
 * Only hours at which ALL four systems have a value are used (as in the backtest); null when the day is not covered.
 */
export function leanMembers(fc, date, tz, kind) {
  const models = Object.keys(fc?.rows || {});
  if (models.length < 4) return null;
  const rows = [];
  for (let i = 0; i < fc.times.length; i++) {
    if (lstOfLocal(fc.times[i], tz) !== date) continue;
    const row = models.map((mm) => fc.rows[mm][i]);
    if (row.every((v) => v !== null && v !== undefined)) rows.push(row);
  }
  if (!rows.length) return null;
  const cols = models.map((_, j) => rows.map((r) => r[j]));
  return kind === 'hi' ? cols.map((c) => Math.max(...c)) : cols.map((c) => c.reduce((a, b) => a + b, 0) / 25.4);
}

/**
 * Evaluate one market under the validated profile. ctx: { sources, cache, now }. Returns
 *   { reason } when it is out of scope / out of window / no data, or
 *   { pred, spec, date, decision } where decision is hiwinDecision()'s answer (null = no bet).
 */
export async function overnightEvaluate(m, ctx, cfg = HIWIN, feeMeta = {}, win = overnightWindow(ctx.now())) {
  const spec = overnightSpec(m);
  if (!spec) return { reason: 'not covered by the overnight profile' };
  if (!win.inWindow) return { reason: 'outside the 00:00–08:00 UTC window' };
  const date = parseTickerDate(m.event) || parseTickerDate(m.ticker);
  if (date !== win.day) return { reason: 'not today\'s climate day' };
  const key = `lean|${spec.kind}|${spec.lat}|${spec.lon}|${Math.floor(ctx.now() / 900_000)}`; // a new forecast request every 15 minutes
  let pending = ctx.cache.get(key);
  if (pending === undefined) {
    pending = ctx.sources.leanForecast(spec.lat, spec.lon, spec.tz, spec.kind === 'hi' ? 'temp' : 'precip').catch(() => null);
    ctx.cache.set(key, pending);
  }
  const fc = await pending;
  const members = fc ? leanMembers(fc, date, spec.tz, spec.kind) : null;
  if (!members) return { reason: 'no forecast for this day' };
  const pred = spec.kind === 'hi' ? leanHigh(m, members) : leanRain(members);
  if (!pred) return { reason: 'strike not readable' };
  return { pred, spec, date, members, decision: hiwinDecision(m, pred, cfg, feeMeta) };
}
