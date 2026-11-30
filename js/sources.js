// sources.js — free data sources, all CORS-enabled public endpoints (verified by docs/design, not from this sandbox):
//   Open-Meteo ensemble + previous-runs APIs   (weather model ensembles, archived forecasts)
//   api.weather.gov (NWS)                      (hourly forecast, station observations — settlement source family)
//   ESPN public scoreboard JSON                (live scores, clock, pregame odds)
//   Coinbase Exchange public API, Kraken       (crypto spot + candles)
// Every call goes through Sources.json() so we get caching, timeouts and a health table for the UI.

import { num, ymd } from './util.js';

const KRAKEN = { BTC: 'XBTUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', XRP: 'XRPUSD', DOGE: 'XDGUSD' };

export class Sources {
  constructor({ fetchImpl = null, now = () => Date.now(), maxTtlMs = Infinity } = {}) {
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.now = now;
    this.maxTtlMs = maxTtlMs; // demo worlds cap cache lifetime so simulated forecasts never go stale
    this.cache = new Map();
    this.health = {};
  }

  async json(name, url, ttlMs = 60_000, { timeoutMs = 12_000, headers } = {}) {
    ttlMs = Math.min(ttlMs, this.maxTtlMs);
    const hit = this.cache.get(url);
    if (hit && this.now() - hit.t < ttlMs) return hit.v;
    if (hit && hit.p) return hit.p; // de-dupe in-flight
    const p = (async () => {
      const t0 = this.now();
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const to = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      try {
        const res = await this.fetch(url, { headers: { Accept: 'application/json', ...(headers || {}) }, signal: ctl?.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const v = await res.json();
        this.cache.set(url, { t: this.now(), v });
        this.health[name] = { ok: true, ms: this.now() - t0, ts: this.now() };
        return v;
      } catch (e) {
        this.cache.delete(url);
        this.health[name] = { ok: false, err: String(e?.message || e), ts: this.now() };
        throw e;
      } finally { if (to) clearTimeout(to); }
    })();
    this.cache.set(url, { t: 0, p });
    p.catch(() => {});
    return p;
  }

  // ---------- weather ----------
  async ensemble(lat, lon, tz, model) {
    const url = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&models=${encodeURIComponent(model)}&forecast_days=4&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}`;
    const j = await this.json('open-meteo-ensemble', url, 20 * 60_000);
    const h = j.hourly || {};
    const unitC = /C/.test(j.hourly_units?.temperature_2m || '');
    const members = Object.keys(h).filter((k) => k.startsWith('temperature_2m')).map((k) => h[k].map((v) => (v === null ? null : unitC ? v * 1.8 + 32 : v)));
    return { model, times: h.time || [], members };
  }
  async nwsHourly(lat, lon) {
    const pt = await this.json('nws', `https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, 24 * 3600_000);
    const url = pt?.properties?.forecastHourly;
    if (!url) throw new Error('NWS: no forecastHourly');
    const j = await this.json('nws', url, 20 * 60_000);
    return (j.properties?.periods || []).map((p) => ({ date: p.startTime.slice(0, 10), hour: parseInt(p.startTime.slice(11, 13), 10), tempF: p.temperatureUnit === 'C' ? p.temperature * 1.8 + 32 : p.temperature }));
  }
  async nwsObservations(station, tz) {
    const since = new Date(this.now() - 36 * 3600_000).toISOString();
    const j = await this.json('nws-obs', `https://api.weather.gov/stations/${station}/observations?start=${encodeURIComponent(since)}&limit=250`, 4 * 60_000);
    return (j.features || [])
      .map((f) => {
        const p = f.properties || {};
        const c = p.temperature?.value;
        if (c === null || c === undefined) return null;
        const ts = Date.parse(p.timestamp);
        return { ts, tempF: c * 1.8 + 32, date: ymd(new Date(ts), tz) };
      })
      .filter(Boolean);
  }
  /** historical forecast vs. realised, for calibration backtests. Returns per local day: {date, fcstMaxF, fcstMinF} */
  async previousRunsDaily(lat, lon, tz, pastDays = 60, lead = 1) {
    const v = lead === 0 ? 'temperature_2m' : `temperature_2m_previous_day${lead}`;
    const url = `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${v}&past_days=${pastDays}&forecast_days=1&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}`;
    const j = await this.json('open-meteo-prev', url, 3600_000, { timeoutMs: 30_000 });
    const t = j.hourly?.time || [], x = j.hourly?.[v] || [];
    const unitC = /C/.test(j.hourly_units?.[v] || '');
    const days = new Map();
    for (let i = 0; i < t.length; i++) {
      if (x[i] === null || x[i] === undefined) continue;
      const val = unitC ? x[i] * 1.8 + 32 : x[i];
      const d = t[i].slice(0, 10);
      const o = days.get(d) || { date: d, n: 0, max: -Infinity, min: Infinity };
      o.n++; o.max = Math.max(o.max, val); o.min = Math.min(o.min, val);
      days.set(d, o);
    }
    return [...days.values()].filter((d) => d.n >= 22).map((d) => ({ date: d.date, fcstMaxF: d.max, fcstMinF: d.min }));
  }

  // ---------- sports ----------
  async espnScoreboard(path, q = '') {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard${q ? '?' + q : ''}`;
    const j = await this.json('espn', url, 8_000);
    return (j.events || []).map(parseEspnEvent).filter(Boolean);
  }

  // ---------- crypto ----------
  async spot(coin) {
    try {
      const j = await this.json('coinbase', `https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, 3_000);
      return { price: num(j.price), ts: Date.parse(j.time) || this.now(), src: 'coinbase' };
    } catch (e) {
      const pair = KRAKEN[coin];
      if (!pair) throw e;
      const j = await this.json('kraken', `https://api.kraken.com/0/public/Ticker?pair=${pair}`, 3_000);
      const r = Object.values(j.result || {})[0];
      return { price: num(r?.c?.[0]), ts: this.now(), src: 'kraken' };
    }
  }
  /** closes oldest→newest for the requested granularity (seconds) */
  async closes(coin, granularity = 300) {
    try {
      const j = await this.json('coinbase', `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=${granularity}`, 60_000);
      return j.slice().sort((a, b) => a[0] - b[0]).map((r) => r[4]);
    } catch (e) {
      const pair = KRAKEN[coin];
      if (!pair) throw e;
      const j = await this.json('kraken', `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${Math.max(1, granularity / 60)}`, 60_000);
      const rows = Object.entries(j.result || {}).find(([k]) => k !== 'last')?.[1] || [];
      return rows.map((r) => num(r[4]));
    }
  }
}

export function parseEspnEvent(ev) {
  const comp = ev.competitions?.[0];
  if (!comp) return null;
  const mk = (c) => ({
    name: c.team?.name || '', displayName: c.team?.displayName || '', short: c.team?.shortDisplayName || '',
    abbr: c.team?.abbreviation || '', loc: c.team?.location || '', score: num(c.score, 0), homeAway: c.homeAway,
  });
  const cs = comp.competitors || [];
  const home = cs.find((c) => c.homeAway === 'home'), away = cs.find((c) => c.homeAway === 'away');
  if (!home || !away) return null;
  const st = ev.status || comp.status || {};
  const odds = comp.odds?.[0] || {};
  const ml = (side) => {
    const o = side === 'home' ? odds.homeTeamOdds : odds.awayTeamOdds;
    const v = o?.moneyLine ?? (side === 'home' ? odds.moneyline?.home?.close?.odds : odds.moneyline?.away?.close?.odds);
    return num(v);
  };
  return {
    id: ev.id, start: Date.parse(ev.date), state: st.type?.state, completed: !!st.type?.completed, period: st.period || 0,
    clockSec: num(st.clock, NaN), displayClock: st.displayClock || '', detail: st.type?.detail || st.type?.shortDetail || '',
    home: mk(home), away: mk(away),
    odds: { details: odds.details || '', spread: num(odds.spread), overUnder: num(odds.overUnder), homeML: ml('home'), awayML: ml('away'), homeFav: odds.homeTeamOdds?.favorite === true, awayFav: odds.awayTeamOdds?.favorite === true },
    situation: comp.situation ? { outs: num(comp.situation.outs, NaN) } : null,
  };
}
