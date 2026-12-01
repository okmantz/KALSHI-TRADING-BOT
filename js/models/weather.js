// models/weather.js — daily high/low temperature markets.
// Inputs (all free): Open-Meteo multi-model ensembles (GFS, ECMWF IFS, ICON), NWS hourly forecast,
// NWS station observations (to lock in "max/min so far" on the day itself).
// Output: P(settlement integer °F falls inside the market's strike range) using a kernel-smoothed
// ensemble mixture, optionally replaced by a per-city calibrated Gaussian (from the Backtest tab).
// Kalshi settles on the NWS Daily Climate Report (whole °F) so we work in integer space.

import { normCdf, sum, std, ymd } from '../util.js';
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

const localHour = (ms, tz) => parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date(ms)), 10) % 24;
const dayDiff = (a, b) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
const LEAD_FACTOR = [0.5, 1, 1.3, 1.6, 1.9];

/** shared (per city/date/direction) forecast bundle — cached by the caller */
export async function gatherForecast(city, date, dir, ctx) {
  const now = ctx.now();
  const today = ymd(new Date(now), city.tz);
  const lead = dayDiff(date, today);
  if (lead < 0) return null;
  const hr = localHour(now, city.tz);
  const ext = dir === 'high' ? Math.max : Math.min;
  const pts = [];
  const sources = [];

  const models = ctx.settings.weather.ensembleModels;
  const ens = await Promise.allSettled(models.map((mm) => ctx.sources.ensemble(city.lat, city.lon, city.tz, mm)));
  for (const r of ens) {
    if (r.status !== 'fulfilled') continue;
    const { model, times, members } = r.value;
    const idx = [];
    for (let i = 0; i < times.length; i++) if (times[i].startsWith(date) && (lead > 0 || parseInt(times[i].slice(11, 13), 10) >= hr)) idx.push(i);
    if (!idx.length) continue;
    const vals = [];
    for (const mem of members) {
      const xs = idx.map((i) => mem[i]).filter((v) => v !== null && v !== undefined);
      if (xs.length >= Math.max(1, Math.floor(idx.length * 0.7))) vals.push(xs.reduce((a, b) => ext(a, b)));
    }
    if (!vals.length) continue;
    vals.forEach((x) => pts.push({ x, w: 1 / vals.length }));
    sources.push(`${model}(${vals.length})`);
  }
  try {
    const hourly = await ctx.sources.nwsHourly(city.lat, city.lon);
    const xs = hourly.filter((h) => h.date === date && (lead > 0 || h.hour >= hr)).map((h) => h.tempF);
    if (xs.length) { pts.push({ x: xs.reduce((a, b) => ext(a, b)), w: 1 }); sources.push('NWS'); }
  } catch { /* NWS optional */ }
  if (!pts.length) return null;

  let obsInt = null;
  if (lead === 0) {
    try {
      const obs = (await ctx.sources.nwsObservations(city.station, city.tz)).filter((o) => o.date === date);
      if (obs.length) obsInt = Math.round(obs.map((o) => o.tempF).reduce((a, b) => ext(a, b)));
    } catch { /* obs optional */ }
  }
  const W = sum(pts.map((p) => p.w));
  const mu = sum(pts.map((p) => p.x * p.w)) / W;
  const spread = std(pts.map((p) => p.x));
  return { pts, W, mu, spread, lead, hr, obsInt, sources };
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

export function weatherSigma(fc, dir, settings, cityKey) {
  const cal = settings.weather.cal?.[cityKey];
  const lf = LEAD_FACTOR[Math.min(fc.lead, LEAD_FACTOR.length - 1)];
  let sigma, bias = 0, calibrated = false, single = false;
  if (cal && Number.isFinite(cal.sigma)) {
    // calibrated Gaussian around the weighted-mean forecast; blend in ensemble spread so it can widen
    sigma = Math.max(cal.sigma * lf, 0.7 * (fc.spread || 0));
    bias = cal.bias || 0; calibrated = true; single = true;
  } else {
    const tbl = settings.weather.sigmaByLeadDays;
    sigma = tbl[Math.min(fc.lead, tbl.length - 1)];
  }
  if (fc.lead === 0 && fc.obsInt !== null) {
    const late = dir === 'high' ? fc.hr >= 16 : fc.hr >= 9;
    sigma *= late ? 0.5 : 0.8;
  }
  sigma *= settings.weather.sigmaMult ?? 1; // user-tunable forecast caution (Strategies → Weather)
  return { sigma: Math.max(sigma, 0.45), bias, calibrated, single };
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
  const { sigma, bias, calibrated, single } = weatherSigma(fc, dir, ctx.settings, city.key);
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
    features: { city: city.key, date, dir, lead: fc.lead, ensMean: +fc.mu.toFixed(2), ensSd: +(fc.spread || 0).toFixed(2), sigma: +sigma.toFixed(2), bias, calibrated, obs: fc.obsInt, src: fc.sources.join('+'), station: city.station, stationCheck: sc, lat: city.lat, lon: city.lon },
  };
}
