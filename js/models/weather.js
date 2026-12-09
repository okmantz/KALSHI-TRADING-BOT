// models/weather.js — daily high/low temperature markets.
// Inputs (all free): Open-Meteo multi-model ensembles (GFS, ECMWF IFS/AIFS, ICON), NOAA NBM + HRRR (high-resolution, bias-tracked), NWS hourly forecast,
// NWS station observations (to lock in "max/min so far" on the day itself).
// Output: P(settlement integer °F falls inside the market's strike range) using a kernel-smoothed
// ensemble mixture, optionally replaced by a per-city calibrated Gaussian (from the Backtest tab).
// Kalshi settles on the NWS Daily Climate Report (whole °F) so we work in integer space.

import { normCdf, sum, std, ymd, lstDate, lstOfLocal, climateDayWindow, isNum } from '../util.js';
import { priorSigma, hoursToExtreme, disagreement, nowcastShift, revisionPenalty } from './wxplus.js';
import { parseTickerDate } from '../kalshi.js';
import { strikeToIntRange } from '../classify.js';

export const CITIES = {
  NYC: { name: 'New York City (Central Park)', lat: 40.7794, lon: -73.9692, station: 'KNYC', tz: 'America/New_York', verified: true, codes: ['NY', 'NYC'], words: ['new york', 'nyc', 'central park'] },
  CHI: { name: 'Chicago (Midway)', lat: 41.7868, lon: -87.7522, station: 'KMDW', tz: 'America/Chicago', verified: true, codes: ['CHI'], words: ['chicago'] },
  MIA: { name: 'Miami (MIA)', lat: 25.7959, lon: -80.287, station: 'KMIA', tz: 'America/New_York', verified: true, codes: ['MIA'], words: ['miami'] },
  AUS: { name: 'Austin (Bergstrom)', lat: 30.1945, lon: -97.6699, station: 'KAUS', tz: 'America/Chicago', verified: true, codes: ['AUS'], words: ['austin'] },
  LAX: { name: 'Los Angeles (LAX)', lat: 33.9425, lon: -118.4081, station: 'KLAX', tz: 'America/Los_Angeles', verified: true, codes: ['LAX', 'LA'], words: ['los angeles'] },
  DEN: { name: 'Denver (DEN)', lat: 39.8561, lon: -104.6737, station: 'KDEN', tz: 'America/Denver', verified: true, codes: ['DEN'], words: ['denver'] },
  PHIL: { name: 'Philadelphia (PHL)', lat: 39.8744, lon: -75.2424, station: 'KPHL', tz: 'America/New_York', verified: true, codes: ['PHIL', 'PHI'], words: ['philadelphia'] },
  // Stations below are best guesses at the NWS climate site Kalshi uses — read each market's rules before enabling.
  HOU: { name: 'Houston', lat: 29.6454, lon: -95.2789, station: 'KHOU', tz: 'America/Chicago', verified: false, codes: ['HOU'], words: ['houston'] },
  DC: { name: 'Washington DC', lat: 38.8521, lon: -77.0377, station: 'KDCA', tz: 'America/New_York', verified: false, codes: ['DC'], words: ['washington'] },
  ATL: { name: 'Atlanta', lat: 33.6407, lon: -84.4277, station: 'KATL', tz: 'America/New_York', verified: false, codes: ['ATL'], words: ['atlanta'] },
  BOS: { name: 'Boston', lat: 42.3656, lon: -71.0096, station: 'KBOS', tz: 'America/New_York', verified: false, codes: ['BOS'], words: ['boston'] },
  SEA: { name: 'Seattle', lat: 47.4502, lon: -122.3088, station: 'KSEA', tz: 'America/Los_Angeles', verified: false, codes: ['SEA'], words: ['seattle'] },
  SFO: { name: 'San Francisco', lat: 37.6213, lon: -122.379, station: 'KSFO', tz: 'America/Los_Angeles', verified: false, codes: ['SFO', 'SF'], words: ['san francisco'] },
  LV: { name: 'Las Vegas', lat: 36.084, lon: -115.1537, station: 'KLAS', tz: 'America/Los_Angeles', verified: false, codes: ['LV', 'LAS'], words: ['las vegas'] },
  PHX: { name: 'Phoenix', lat: 33.4373, lon: -112.0078, station: 'KPHX', tz: 'America/Phoenix', verified: false, codes: ['PHX'], words: ['phoenix'] },
  NOLA: { name: 'New Orleans', lat: 29.9934, lon: -90.258, station: 'KMSY', tz: 'America/Chicago', verified: false, codes: ['NOLA', 'MSY'], words: ['new orleans'] },
  OKC: { name: 'Oklahoma City', lat: 35.3931, lon: -97.6008, station: 'KOKC', tz: 'America/Chicago', verified: false, codes: ['OKC'], words: ['oklahoma'] },
  SATX: { name: 'San Antonio', lat: 29.5337, lon: -98.4698, station: 'KSAT', tz: 'America/Chicago', verified: false, codes: ['SATX', 'SAT'], words: ['san antonio'] },
  MSP: { name: 'Minneapolis', lat: 44.8848, lon: -93.2223, station: 'KMSP', tz: 'America/Chicago', verified: false, codes: ['MIN', 'MSP'], words: ['minneapolis'] },
  DAL: { name: 'Dallas', lat: 32.8998, lon: -97.0403, station: 'KDFW', tz: 'America/Chicago', verified: false, codes: ['DAL', 'DFW'], words: ['dallas'] },
  // v6.10: the four daily-high series REPORT-V3's universe has beyond the original twenty (KXHIGHTEWR / KXHIGHTSAN / KXHIGHTSDF / KXHIGHTTTN).
  // Their settlement stations are not confirmed by a market's rules text yet, so they stay research-only for the nine-system model until a rules
  // text names the station; the validated overnight profile (models/lean.js) trades them from its own table (overnight.js).
  EWR: { name: 'Newark', lat: 40.6895, lon: -74.1745, station: 'KEWR', tz: 'America/New_York', verified: false, codes: ['EWR'], words: ['newark'] },
  SAN: { name: 'San Diego', lat: 32.7338, lon: -117.1933, station: 'KSAN', tz: 'America/Los_Angeles', verified: false, codes: ['SAN'], words: ['san diego'] },
  SDF: { name: 'Louisville', lat: 38.1741, lon: -85.736, station: 'KSDF', tz: 'America/New_York', verified: false, codes: ['SDF'], words: ['louisville'] },
  TTN: { name: 'Trenton', lat: 40.2767, lon: -74.8135, station: 'KTTN', tz: 'America/New_York', verified: false, codes: ['TTN', 'TTTN'], words: ['trenton'] },
};

/**
 * Kalshi settles each temperature market on ONE named NWS station, and the same city often has several airports
 * (Chicago: Midway vs O'Hare; New York: Central Park vs LaGuardia vs JFK). Trading the wrong station is a guaranteed bias,
 * so every market's own rules text is checked: it must name the station we model (match), must not name a different one
 * (mismatch → research only), and if it names neither we fall back to the city's `verified` flag (unknown).
 */
const STATION_WORDS = {
  NYC: { yes: ['central park', 'knyc'], no: ['laguardia', 'la guardia', 'kjfk', 'jfk', 'klga'] },
  CHI: { yes: ['midway', 'kmdw'], no: ["o'hare", 'ohare', 'kord'] },
  MIA: { yes: ['miami international', 'kmia'], no: ['opa-locka', 'fort lauderdale'] },
  AUS: { yes: ['bergstrom', 'kaus'], no: [] },
  LAX: { yes: ['los angeles international', 'klax', 'lax'], no: ['downtown los angeles', 'burbank', 'long beach'] },
  DEN: { yes: ['denver international', 'kden'], no: ['centennial', 'boulder'] },
  PHIL: { yes: ['philadelphia international', 'kphl'], no: [] },
  HOU: { yes: ['hobby', 'khou'], no: ['bush intercontinental', 'kiah'] },
  DC: { yes: ['reagan', 'kdca'], no: ['dulles', 'kiad', 'baltimore'] },
  ATL: { yes: ['hartsfield', 'katl'], no: [] },
  BOS: { yes: ['logan', 'kbos'], no: [] },
  SEA: { yes: ['seattle-tacoma', 'sea-tac', 'ksea'], no: ['boeing field'] },
  SFO: { yes: ['san francisco international', 'ksfo'], no: ['downtown san francisco', 'oakland'] },
  LV: { yes: ['harry reid', 'mccarran', 'klas'], no: [] },
  PHX: { yes: ['sky harbor', 'kphx'], no: [] },
  NOLA: { yes: ['armstrong', 'kmsy'], no: [] },
  OKC: { yes: ['will rogers', 'kokc'], no: [] },
  SATX: { yes: ['san antonio international', 'ksat'], no: [] },
  MSP: { yes: ['minneapolis', 'st. paul', 'kmsp'], no: [] },
  DAL: { yes: ['dallas/fort worth', 'dallas-fort worth', 'dfw', 'kdfw'], no: ['love field', 'kdal'] },
};
export function stationCheck(m, city) {
  const w = STATION_WORDS[city.key] || { yes: [city.station.toLowerCase()], no: [] };
  const t = ` ${m.rules || ''} ${m.subtitle || ''} ${m.title || ''} `.toLowerCase();
  if (w.no.some((x) => t.includes(x))) return 'mismatch';
  if (w.yes.some((x) => t.includes(x))) return 'match';
  return 'unknown';
}

export function findCity(m) {
  const code = (m.series || '').toUpperCase().replace(/^KX(HIGH|LOW)T?/, '');
  for (const [k, c] of Object.entries(CITIES)) if (c.codes.includes(code)) return { key: k, ...c };
  const t = `${m.title} ${m.subtitle} ${m.rules}`.toLowerCase();
  for (const [k, c] of Object.entries(CITIES)) if (c.words.some((w) => t.includes(w))) return { key: k, ...c };
  return null;
}

/**
 * The station's official high/low is in whole °F, but most readings in the NWS feed (the 5-minute ones) arrive as WHOLE °C, converted from a °F value
 * that was rounded to get there: 21 °C may have been 69 °F or 70 °F. Locking in "the high is already at least 70" from such a reading writes off an
 * outcome that can still happen. Returns the whole °F values a reading can stand for → [lowest, highest]. Readings with tenths are precise.
 */
export function obsBoundsF(tempF) {
  const c = (tempF - 32) / 1.8;
  if (Math.abs(c - Math.round(c)) > 0.02) return [Math.round(tempF), Math.round(tempF)];
  const fits = [];
  for (let f = Math.floor(tempF) - 2; f <= Math.ceil(tempF) + 2; f++) if (Math.round((f - 32) / 1.8) === Math.round(c)) fits.push(f);
  return fits.length ? [fits[0], fits[fits.length - 1]] : [Math.round(tempF), Math.round(tempF)];
}

const dayDiff = (a, b) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
/** wall-clock hour string 'YYYY-MM-DDTHH:00' for `ms` in `tz` — comparable with Open-Meteo's local time strings */
const localHourStr = (ms, tz) => { const d = ymd(new Date(ms), tz); const h = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date(ms)); return `${d}T${String(parseInt(h, 10) % 24).padStart(2, '0')}:00`; };
const DEFAULT_SIG_TABLE = [1.0, 2.0, 2.8, 3.5, 4.2];

/**
 * shared (per city / climate day / direction) forecast bundle — cached by the caller.
 * Everything is on the NWS CLIMATE DAY (local standard time), per-system bias is removed using the tracker, and the bundle carries
 * the quantities the sigma model needs: hours to the extreme, inter-system disagreement, revisions, and a nowcast shift.
 */
export async function gatherForecast(city, date, dir, ctx) {
  const now = ctx.now();
  const lstToday = lstDate(now, city.tz);
  const lead = dayDiff(date, lstToday);
  if (lead < 0) return null;
  const nowLocal = localHourStr(now, city.tz);
  const [w0] = climateDayWindow(date, city.tz);
  const ext = dir === 'high' ? Math.max : Math.min;
  const pts = [];
  const sources = [];
  const sysMeans = {}; // raw (un-corrected) mean extreme per model system — what the tracker scores
  const fcT = ctx.fc || null;

  const models = ctx.settings.weather.ensembleModels;
  const ens = await Promise.allSettled(models.map((mm) => ctx.sources.ensemble(city.lat, city.lon, city.tz, mm)));
  for (const r of ens) {
    if (r.status !== 'fulfilled') continue;
    const { model, times, members } = r.value;
    const idx = [];
    for (let i = 0; i < times.length; i++) if (lstOfLocal(times[i], city.tz) === date && (lead > 0 || times[i] >= nowLocal)) idx.push(i);
    if (!idx.length) continue;
    const vals = [];
    for (const mem of members) {
      const xs = idx.map((i) => mem[i]).filter((v) => v !== null && v !== undefined);
      if (xs.length >= Math.max(1, Math.floor(idx.length * 0.7))) vals.push(xs.reduce((a, b) => ext(a, b)));
    }
    if (!vals.length) continue;
    const raw = vals.reduce((a, b) => a + b, 0) / vals.length;
    sysMeans[model] = raw;
    const bias = fcT ? fcT.biasOf(city.key, model).bias : 0;
    vals.forEach((x) => pts.push({ x: x + bias, w: 1 / vals.length, sys: model }));
    sources.push(`${model}(${vals.length})`);
  }
  // High-resolution deterministic systems (NBM, HRRR): one voter each, weight 1 like NWS, with their own per-city bias learned on settlement.
  // A system must cover ≥90% of the hours it is asked about AND reach the end of the climate day — HRRR's 18–48 h horizon often stops short
  // of tomorrow's afternoon, and a "maximum" over a truncated window would be biased low (never used that way).
  const hires = ctx.settings.weather.deterministicModels || [];
  if (hires.length && ctx.sources.deterministic) {
    const det = await Promise.allSettled(hires.map((mm) => ctx.sources.deterministic(city.lat, city.lon, city.tz, mm)));
    for (const r of det) {
      if (r.status !== 'fulfilled') continue;
      const { label, times, members } = r.value;
      const vals = members[0] || [];
      const idx = [];
      for (let i = 0; i < times.length; i++) if (lstOfLocal(times[i], city.tz) === date && (lead > 0 || times[i] >= nowLocal)) idx.push(i);
      if (!idx.length) continue;
      const xs = idx.map((i) => vals[i]).filter((v) => v !== null && v !== undefined && Number.isFinite(v));
      const lastIdx = idx[idx.length - 1];
      const reachesEnd = vals[lastIdx] !== null && vals[lastIdx] !== undefined && lstOfLocal(times[Math.min(times.length - 1, lastIdx + 1)], city.tz) !== date;
      if (xs.length < Math.ceil(idx.length * 0.9) || !reachesEnd) continue;
      const raw = xs.reduce((a, b) => ext(a, b));
      sysMeans[label] = raw;
      const bias = fcT ? fcT.biasOf(city.key, label).bias : 0;
      pts.push({ x: raw + bias, w: 1, sys: label }); sources.push(label);
    }
  }
  let nwsNow = null;
  try {
    const hourly = await ctx.sources.nwsHourly(city.lat, city.lon, city.tz);
    const mine = hourly.filter((h) => (h.lst ?? h.date) === date && (lead > 0 || h.ts === undefined || h.ts >= now - 1800_000));
    const xs = mine.map((h) => h.tempF);
    if (xs.length) {
      const raw = xs.reduce((a, b) => ext(a, b));
      sysMeans.NWS = raw;
      const bias = fcT ? fcT.biasOf(city.key, 'NWS').bias : 0;
      pts.push({ x: raw + bias, w: 1, sys: 'NWS' }); sources.push('NWS');
    }
    if (lead === 0) { const cur = hourly.find((h) => h.ts !== undefined && Math.abs(h.ts - now) < 3600_000); nwsNow = cur ? cur.tempF : null; }
  } catch { /* NWS optional */ }
  if (!pts.length) return null;

  let obsInt = null, obsLatest = null;
  if (lead === 0) {
    try {
      const obs = (await ctx.sources.nwsObservations(city.station, city.tz)).filter((o) => (o.lst ?? o.date) === date && isNum(o.tempF));
      if (obs.length) {
        // only what is CERTAIN is locked in: a high is at least the lowest value each reading can stand for, a low at most the highest
        obsInt = obs.map((o) => obsBoundsF(o.tempF)[dir === 'high' ? 0 : 1]).reduce((a, b) => ext(a, b));
        obsLatest = obs.reduce((a, b) => (b.ts > a.ts ? b : a));
      }
    } catch { /* obs optional */ }
  }
  const h = hoursToExtreme(date, dir, now, w0);
  let nowShift = 0;
  if (lead === 0 && h > 0 && obsLatest && isNum(nwsNow) && now - obsLatest.ts < 2 * 3600_000) {
    nowShift = nowcastShift(obsLatest.tempF, nwsNow, h);
    if (nowShift) for (const p of pts) p.x += nowShift;
  }
  // v6.7: systems that have been more accurate at this lead time (in this city, else everywhere) count for more — learned on settled days
  const skill = fcT?.skillWeights && ctx.settings.weather.skillWeights !== false ? fcT.skillWeights(city.key, Object.keys(sysMeans), h) : null;
  if (skill) for (const p of pts) if (p.sys && isNum(skill[p.sys])) p.w *= skill[p.sys];
  const W = sum(pts.map((p) => p.w));
  const mu = sum(pts.map((p) => p.x * p.w)) / W;
  const spread = std(pts.map((p) => p.x));
  const disagree = disagreement(sysMeans);
  fcT?.record(city.key, date, dir, { ts: now, mu, spread, models: sysMeans, h, station: city.station, tz: city.tz });
  const rev = fcT ? fcT.revisions(city.key, date, dir, now) : { d1: 0, d6: 0, d24: 0, vol: 0, n: 0 };
  return { pts, W, mu, spread, lead, hr: parseInt(nowLocal.slice(11, 13), 10), obsInt, sources, h, disagree, rev, nowShift, sysMeans, skill, lst: date };
}

export function intCdf(fc, sigma, bias, dir) {
  return (k) => {
    if (k === Infinity) return 1;
    if (k === -Infinity) return 0;
    if (fc.obsInt !== null) {
      if (dir === 'high' && k < fc.obsInt) return 0;
      if (dir === 'low' && k >= fc.obsInt) return 1;
    }
    let s = 0;
    for (const { x, w } of fc.pts) s += w * normCdf((k + 0.5 - (x + bias)) / sigma);
    return s / fc.W;
  };
}

export function probRange(F, [kLo, kHi]) { return Math.min(1, Math.max(0, F(kHi) - F(kLo - 1))); }

export function weatherSigma(fc, dir, settings, cityKey, tracker = null) {
  const cal = settings.weather.cal?.[cityKey];
  const h = isNum(fc.h) ? fc.h : [12, 24, 48, 72, 96][Math.min(fc.lead, 4)];
  const L = tracker ? tracker.sigmaAt(cityKey, h) : { sigma: priorSigma(h), learned: false, n: 0 };
  // the user's own per-lead-day table (Strategies → Weather) still scales the curve if they changed it from the default
  const tbl = settings.weather.sigmaByLeadDays, li = Math.min(fc.lead, DEFAULT_SIG_TABLE.length - 1);
  const user = tbl && isNum(tbl[li]) ? tbl[li] / DEFAULT_SIG_TABLE[li] : 1;
  let sigma, bias = 0, calibrated = false, single = false;
  if (cal && Number.isFinite(cal.sigma)) {
    // backtest-calibrated Gaussian (fitted at ~1-day lead) rescaled to THIS lead time; the ensemble spread can still widen it
    sigma = Math.max(cal.sigma * (L.sigma / priorSigma(24)), 0.7 * (fc.spread || 0));
    bias = cal.bias || 0; calibrated = true; single = true;
  } else sigma = L.sigma * user;
  // independent model systems that disagree make the day harder; forecasts that keep being revised are less settled
  if (fc.disagree > 0) sigma = Math.sqrt(sigma * sigma + (0.5 * fc.disagree) ** 2);
  const pen = fc.rev ? revisionPenalty(fc.rev, sigma) : 0;
  sigma *= 1 + pen;
  sigma *= settings.weather.sigmaMult ?? 1; // user-tunable forecast caution (Strategies → Weather)
  return { sigma: Math.max(sigma, 0.45), bias, calibrated, single, learned: L.learned, learnedN: L.n, revPenalty: pen };
}

export async function predictWeather(m, cls, ctx) {
  const city = findCity(m);
  if (!city) return null;
  const date = parseTickerDate(m.event) || parseTickerDate(m.ticker);
  const range = strikeToIntRange(m);
  if (!date || !range) return null;
  const dir = cls.dir;
  const cacheKey = `wx|${city.key}|${date}|${dir}`;
  let pending = ctx.cache.get(cacheKey);
  if (pending === undefined) {
    pending = gatherForecast(city, date, dir, ctx).catch(() => null); // cache the promise so concurrent brackets share one fetch
    ctx.cache.set(cacheKey, pending);
  }
  const fc = await pending;
  if (!fc) return null;
  const { sigma, bias, calibrated, single, learned, revPenalty } = weatherSigma(fc, dir, ctx.settings, city.key, ctx.fc);
  const fcUse = single ? { ...fc, pts: [{ x: fc.mu, w: 1 }], W: 1 } : fc;
  const p = probRange(intCdf(fcUse, sigma, bias, dir), range);
  // parameter-uncertainty band → standard error
  const variants = [];
  for (const sg of [0.75, 1.4]) for (const sh of [-0.8, 0.8]) variants.push(probRange(intCdf(fcUse, sigma * sg, bias + sh, dir), range));
  const se = Math.max(0.02, (Math.max(p, ...variants) - Math.min(p, ...variants)) / 3);
  const sc = stationCheck(m, city);
  const tradeable = sc !== 'mismatch' && (sc === 'match' || city.verified || ctx.settings.weather.allowUnverifiedStations);
  return {
    family: 'weather', p, se, tradeable,
    note: tradeable ? '' : sc === 'mismatch' ? `This market's rules name a different station than the one we model for ${city.name} — research only` : `Station for ${city.name} not confirmed by this market's rules — research only`,
    features: { city: city.key, date, dir, lead: fc.lead, hrsToExtreme: +fc.h.toFixed(1), ensMean: +fc.mu.toFixed(2), ensSd: +(fc.spread || 0).toFixed(2), modelGap: +(fc.disagree || 0).toFixed(2), rev6h: +(fc.rev?.d6 || 0).toFixed(2), revPenalty: +(revPenalty || 0).toFixed(3), nowcast: +(fc.nowShift || 0).toFixed(2), sigma: +sigma.toFixed(2), sigmaLearned: !!learned, skillW: fc.skill && Object.values(fc.skill).some((w) => w !== 1) ? fc.skill : null, bias, calibrated, obs: fc.obsInt, src: fc.sources.join('+'), station: city.station, stationCheck: sc, lat: city.lat, lon: city.lon },
  };
}
