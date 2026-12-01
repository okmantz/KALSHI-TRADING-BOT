// sources.js — free data sources, all CORS-enabled public endpoints (verified by docs/design, not from this sandbox):
//   Open-Meteo ensemble + previous-runs APIs   (weather model ensembles, archived forecasts)
//   api.weather.gov (NWS)                      (hourly forecast, station observations — settlement source family)
//   ESPN public scoreboard JSON                (live scores, clock, pregame odds)
//   Coinbase Exchange, Kraken, Bitstamp, Gemini (crypto spot: a multi-venue consensus, like the index Kalshi settles on; candles from Coinbase/Kraken)
//   Deribit public API                         (BTC/ETH implied volatility index — what the options market expects)
//   The Odds API (optional, needs a free key)  (sportsbook consensus moneylines, de-vigged)
//   Yahoo Finance chart endpoint               (S&P 500 / Nasdaq / Dow / oil / gold + VIX-type implied-vol indices; runner only — no browser CORS)
// Every call goes through Sources.json() so we get caching, timeouts and a health table for the UI.

import { num, ymd } from './util.js';

const KRAKEN = { BTC: 'XBTUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', XRP: 'XRPUSD', DOGE: 'XDGUSD', ADA: 'ADAUSD', LINK: 'LINKUSD', AVAX: 'AVAXUSD', LTC: 'LTCUSD', DOT: 'DOTUSD' };

export class Sources {
  constructor({ fetchImpl = null, now = () => Date.now(), maxTtlMs = Infinity } = {}) {
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.now = now;
    this.maxTtlMs = maxTtlMs; // demo worlds cap cache lifetime so simulated forecasts never go stale
    this.cache = new Map();
    this.health = {};
  }

  async json(name, url, ttlMs = 60_000, { timeoutMs = 12_000, headers, quiet = false } = {}) {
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
        if (!quiet) this.health[name] = { ok: false, err: String(e?.message || e), ts: this.now() };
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
  /** hourly precipitation (inches) for every ensemble member — same shape as ensemble() */
  async ensemblePrecip(lat, lon, tz, model) {
    const url = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}&hourly=precipitation&models=${encodeURIComponent(model)}&forecast_days=4&precipitation_unit=inch&timezone=${encodeURIComponent(tz)}`;
    const j = await this.json('open-meteo-ensemble', url, 20 * 60_000);
    const h = j.hourly || {};
    const mm = /mm/.test(j.hourly_units?.precipitation || '');
    const members = Object.keys(h).filter((k) => k.startsWith('precipitation')).map((k) => h[k].map((v) => (v === null ? null : mm ? v / 25.4 : v)));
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

  /**
   * Sportsbook consensus for one league: average implied probability across bookmakers, with the bookmakers' margin
   * removed, per game. Returns [{ home, away, homeP, awayP, drawP, books, start }]. Needs the user's own Odds API key.
   */
  async oddsConsensus(sportKey, apiKey, ttlMin = 20) {
    if (!apiKey) return null;
    const url = `https://api.the-odds-api.com/v4/sports/${encodeURIComponent(sportKey)}/odds/?regions=us&markets=h2h&oddsFormat=decimal&apiKey=${encodeURIComponent(apiKey)}`;
    const j = await this.json('odds-api', url, Math.max(5, ttlMin) * 60_000);
    return (Array.isArray(j) ? j : []).map(parseOddsEvent).filter(Boolean);
  }

  // ---------- crypto ----------
  /**
   * Spot price as a CONSENSUS of several venues. Kalshi settles crypto markets on a composite index of several exchanges
   * (a ~60 s average), so the median of Coinbase / Kraken / Bitstamp / Gemini tracks the settlement price better than any single
   * exchange — and a venue that is stale, glitching or down is out-voted instead of trusted. `dispersion` = (max − min) / median across
   * the venues that answered; the crypto model refuses to trade when the venues disagree. Extra venues are best-effort: a venue that
   * does not list the coin is remembered for 10 minutes instead of being asked every scan, and never turns the health table red.
   */
  async spot(coin) {
    const t = this.now();
    this._down = this._down || new Map();
    const lo = coin.toLowerCase();
    const jobs = [
      ['coinbase', true, async () => { const j = await this.json('coinbase', `https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, 3_000); return { price: num(j.price), ts: Date.parse(j.time) || t }; }],
    ];
    if (KRAKEN[coin]) jobs.push(['kraken', true, async () => { const j = await this.json('kraken', `https://api.kraken.com/0/public/Ticker?pair=${KRAKEN[coin]}`, 3_000); const r = Object.values(j.result || {})[0]; return { price: num(r?.c?.[0]), ts: t }; }]);
    jobs.push(
      ['bitstamp', false, async () => { const j = await this.json('bitstamp', `https://www.bitstamp.net/api/v2/ticker/${lo}usd/`, 3_000, { quiet: true }); return { price: num(j.last), ts: (num(j.timestamp, 0) * 1000) || t }; }],
      ['gemini', false, async () => { const j = await this.json('gemini', `https://api.gemini.com/v1/pubticker/${lo}usd`, 3_000, { quiet: true }); return { price: num(j.last), ts: num(j.volume?.timestamp, 0) || t }; }],
    );
    const live = jobs.filter(([name, core]) => core || (this._down.get(`${name}|${coin}`) || 0) < t);
    const res = await Promise.allSettled(live.map(([, , f]) => f()));
    const venues = [];
    let firstErr = null;
    res.forEach((r, i) => {
      const name = live[i][0];
      if (r.status === 'fulfilled' && Number.isFinite(r.value.price) && r.value.price > 0) venues.push({ src: name, price: r.value.price, ts: r.value.ts });
      else { firstErr = firstErr || r.reason || new Error(`${name}: no price`); if (!live[i][1]) this._down.set(`${name}|${coin}`, t + 10 * 60_000); }
    });
    if (!venues.length) throw firstErr || new Error('no venue returned a price');
    const med = (a) => { const b = a.slice().sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
    let use = venues;
    if (venues.length >= 3) { const m0 = med(venues.map((v) => v.price)); use = venues.filter((v) => Math.abs(v.price / m0 - 1) <= 0.005); if (use.length < 2) use = venues; } // out-vote a venue that is off by >0.5%
    const price = med(use.map((v) => v.price));
    const prices = use.map((v) => v.price);
    const dispersion = use.length > 1 ? (Math.max(...prices) - Math.min(...prices)) / price : 0;
    const cb = use.find((v) => v.src === 'coinbase');
    return { price, ts: cb ? cb.ts : Math.max(...use.map((v) => v.ts)), src: use.length > 1 ? 'composite' : use[0].src, venues: use.map((v) => v.src), dispersion, n: use.length };
  }
  /** Deribit DVOL (30-day implied vol index) as an annualised decimal, e.g. 0.52. BTC and ETH only. Units are normalised defensively. */
  async impliedVol(coin) {
    if (!['BTC', 'ETH'].includes(coin)) return null;
    const end = this.now(), start = end - 6 * 3600_000;
    const j = await this.json('deribit', `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${coin}&start_timestamp=${start}&end_timestamp=${end}&resolution=3600`, 10 * 60_000);
    const rows = j?.result?.data || [];
    const last = rows[rows.length - 1];
    let v = num(last?.[4], NaN);
    if (!Number.isFinite(v) || v <= 0) return null;
    if (v > 3) v /= 100; // published as percent (e.g. 52) → decimal
    if (v < 0.05 || v > 5) return null; // implausible → ignore rather than trade on it
    return { iv: v, ts: Number(last[0]) || end, src: 'deribit-dvol' };
  }
  // ---------- stock indices / commodities (free Yahoo Finance chart endpoint; no browser CORS → runner only) ----------
  /** { price, ts, bars:[{t,c}] } for a symbol such as ^GSPC, ^VIX, CL=F */
  async yahooChart(sym, interval = '5m', range = '5d') {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&range=${range}&includePrePost=false`;
    const headers = typeof window === 'undefined' ? { 'User-Agent': 'Mozilla/5.0 (compatible; kalshi-quant-engine)' } : undefined;
    const j = await this.json('yahoo', url, interval === '1d' ? 30 * 60_000 : 60_000, { headers });
    const r = j?.chart?.result?.[0];
    if (!r) throw new Error('Yahoo: ' + (j?.chart?.error?.description || 'no data'));
    const q = r.indicators?.quote?.[0] || {}, ts = r.timestamp || [];
    const bars = ts.map((t, i) => ({ t: t * 1000, c: q.close?.[i] })).filter((b) => Number.isFinite(b.c));
    const price = num(r.meta?.regularMarketPrice, bars.length ? bars[bars.length - 1].c : NaN);
    return { price, ts: (r.meta?.regularMarketTime || 0) * 1000 || (bars.length ? bars[bars.length - 1].t : 0), bars };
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

/** one Odds API event → de-vigged average probabilities. Pure; exported for tests. */
export function parseOddsEvent(ev) {
  const books = [];
  for (const b of ev.bookmakers || []) {
    const m = (b.markets || []).find((x) => x.key === 'h2h');
    if (!m) continue;
    const price = (name) => num((m.outcomes || []).find((o) => o.name === name)?.price, NaN);
    const h = price(ev.home_team), a = price(ev.away_team), d = price('Draw');
    if (!(h > 1) || !(a > 1)) continue;
    const ih = 1 / h, ia = 1 / a, id = d > 1 ? 1 / d : 0, tot = ih + ia + id;
    books.push({ home: ih / tot, away: ia / tot, draw: id / tot });
  }
  if (!books.length) return null;
  const avg = (k) => books.reduce((s, x) => s + x[k], 0) / books.length;
  return { home: ev.home_team, away: ev.away_team, homeP: avg('home'), awayP: avg('away'), drawP: avg('draw'), books: books.length, start: Date.parse(ev.commence_time) };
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
