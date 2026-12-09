// sources.js — free data sources, all CORS-enabled public endpoints (verified by docs/design, not from this sandbox):
//   Open-Meteo ensemble + previous-runs APIs   (weather model ensembles, archived forecasts)
//   Open-Meteo forecast API                    (NOAA National Blend of Models + HRRR: high-resolution US systems, bias-tracked per city)
//   api.weather.gov (NWS)                      (hourly forecast, station observations — settlement source family)
//   ESPN public scoreboard JSON                (live scores, clock, pregame odds)
//   Coinbase Exchange, Kraken, Bitstamp, Gemini, Crypto.com, Bullish (crypto spot: six of the seven CME CF BRTI constituent exchanges — the
//                                              index Kalshi settles on — as a median consensus; LMAX Digital has no public API; candles from Coinbase/Kraken)
//   Deribit public API                         (BTC/ETH implied volatility index — what the options market expects)
//   The Odds API (optional, needs a free key)  (sportsbook consensus moneylines, de-vigged)
//   Yahoo Finance chart endpoint               (S&P 500 / Nasdaq / Dow / oil / gold + VIX-type implied-vol indices; runner only — no browser CORS)
//   ESPN season scoreboard / injuries / tennis / rankings   (team-strength history, injury & lineup adjustments, tennis match state)
//   PandaScore (optional key)                  (esports match state + history)
//   Polymarket Gamma public search             (independent crowd price for politics / sports cross-checks)
//   VoteHub polls API, Federal Register API, GovTrack API, Congress.gov (optional key)   (polls, executive orders & official documents, bill status)
//   GDELT DOC API + RSS                        (news flow: information velocity, event detection, source reliability)
// Every call goes through Sources.json() so we get caching, timeouts and a health table for the UI.

import { num, ymd, lstDate, sleep } from './util.js';

/**
 * Open-Meteo has renamed some ensemble model identifiers over time, and a wrong identifier is an HTTP 400 for that model only — the other
 * systems keep answering, so the loss would be silent (the forecast just loses a voter). Each configured name is therefore tried first and then
 * its known aliases; the first one the API accepts is remembered for the rest of the process. Network errors, 429 and 5xx are never
 * treated as "wrong name" and are never retried under another name.
 */
export const ENSEMBLE_ALIASES = {
  icon_seamless_eps: ['dwd_icon_seamless_eps', 'icon_seamless'],
  gfs025: ['ncep_gefs025', 'gfs_seamless'],
  ecmwf_ifs025: ['ecmwf_ifs025_ensemble'],
  ecmwf_aifs025: ['ecmwf_aifs025_ensemble'],
};
/**
 * High-resolution US deterministic systems from Open-Meteo's forecast API, each one more independent "voter" for the weather model:
 *   ncep_nbm_conus  — NOAA National Blend of Models (hourly updates, the statistically calibrated blend NWS forecasters start from)
 *   ncep_hrrr_conus — HRRR 3 km, hourly updates, 18–48 h horizon (the best same-day system for US highs/lows)
 * Same alias rule as the ensembles: a rejected name is retried under known aliases; an outage is never mistaken for a wrong name.
 */
export const DETERMINISTIC_ALIASES = {
  ncep_nbm_conus: ['nbm_conus', 'gfs_nbm'],
  ncep_hrrr_conus: ['gfs_hrrr', 'hrrr_conus'],
};
/** short, stable names for the per-city bias tracker and the explanation text */
export const DETERMINISTIC_LABEL = { ncep_nbm_conus: 'NBM', ncep_hrrr_conus: 'HRRR', gem_seamless: 'GEM', ukmo_seamless: 'UKMO' };

/**
 * How this device can reach Yahoo Finance (it sends no CORS headers, so an ordinary web page cannot call it):
 * 'relay' = through the desktop program, 'direct' = Android app / 24/7 runner, 'blocked' = the website.
 */
export function yahooRoute(g = globalThis) {
  if (g.KQE_DESKTOP) return 'relay';
  if (typeof g.window === 'undefined' || g.Capacitor?.isNativePlatform?.()) return 'direct';
  return 'blocked';
}

const isBadName = (e) => /HTTP (400|404|422)\b/.test(String(e?.message || e));

const KRAKEN = { BTC: 'XBTUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', XRP: 'XRPUSD', DOGE: 'XDGUSD', ADA: 'ADAUSD', LINK: 'LINKUSD', AVAX: 'AVAXUSD', LTC: 'LTCUSD', DOT: 'DOTUSD' };

export class Sources {
  constructor({ fetchImpl = null, now = () => Date.now(), maxTtlMs = Infinity } = {}) {
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.now = now;
    this.maxTtlMs = maxTtlMs; // demo worlds cap cache lifetime so simulated forecasts never go stale
    this.cache = new Map();
    this.good = new Map(); // last good answer per URL, for feeds that opted into stale-if-error
    this.health = {};
    this.stats = { staleServed: 0 };
  }

  /**
   * GET a JSON document with a cache, in-flight de-duplication and a timeout.
   * v6.7 connection hardening:
   *   • a dropped connection is retried once (as before); an HTTP 5xx is now also retried ONCE after a short pause, and a 429 once
   *     when its Retry-After is 3 s or less (a used-up quota is reported at once). These are all reads, so a retry can never double anything.
   *   • stale-if-error (opt-in per call with `staleMs`): when a SLOW-MOVING feed (forecast grids, station metadata, injury lists,
   *     implied-vol history) fails, its last good answer is reused for up to `staleMs`, the health table shows it as "stale", and
   *     the feed is asked again within a minute. Live prices, scoreboards, odds and observations never use this (staleMs 0).
   */
  async json(name, url, ttlMs = 60_000, { timeoutMs = 12_000, headers, quiet = false, staleMs = 0 } = {}) {
    ttlMs = Math.min(ttlMs, this.maxTtlMs);
    staleMs = Math.min(staleMs, this.maxTtlMs);
    const hit = this.cache.get(url);
    if (hit && this.now() - hit.t < ttlMs) return hit.v;
    if (hit && hit.p) return hit.p; // de-dupe in-flight
    const p = (async () => {
      const t0 = this.now();
      const once = async () => {
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const to = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
        try {
          const res = await this.fetch(url, { headers: { Accept: 'application/json', ...(headers || {}) }, signal: ctl?.signal });
          if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; e.retryAfter = Number(res.headers?.get?.('retry-after')); throw e; }
          return await res.json();
        } finally { if (to) clearTimeout(to); }
      };
      try {
        const v = await once().catch(async (e) => {
          if (e instanceof TypeError) { await sleep(300); return once(); } // the connection itself dropped
          const ra = Number.isFinite(e?.retryAfter) && e.retryAfter > 0 ? e.retryAfter : null;
          // a server error gets one more try; a rate limit only when the server says the wait is short (a used-up quota is reported at once)
          if (e?.status >= 500 || (e?.status === 429 && ra !== null && ra <= 3)) { await sleep(ra !== null ? Math.min(ra, 3) * 1000 : 600); return once(); }
          throw e;
        });
        this.cache.set(url, { t: this.now(), v });
        if (staleMs > 0) { this.good.set(url, { t: this.now(), v }); if (this.good.size > 2000) this.good.delete(this.good.keys().next().value); }
        this.health[name] = { ok: true, ms: this.now() - t0, ts: this.now() };
        return v;
      } catch (e) {
        this.cache.delete(url);
        const last = staleMs > 0 ? this.good.get(url) : null;
        if (last && this.now() - last.t <= ttlMs + staleMs) {
          // reuse the last good answer, and ask again in at most a minute (not at every call)
          this.cache.set(url, { t: this.now() - ttlMs + Math.min(60_000, ttlMs / 2), v: last.v });
          this.health[name] = { ok: true, stale: true, ageMs: this.now() - last.t, err: String(e?.message || e), ts: this.now() };
          this.stats.staleServed++;
          return last.v;
        }
        if (!quiet) this.health[name] = { ok: false, err: String(e?.message || e), ts: this.now() };
        throw e;
      }
    })();
    this.cache.set(url, { t: 0, p });
    p.catch(() => {});
    return p;
  }

  // ---------- weather ----------
  /** one Open-Meteo ensemble request for `model`, trying its aliases if (and only if) the API rejects the name — see ENSEMBLE_ALIASES */
  async ensembleJson(model, buildUrl, { health = 'open-meteo-ensemble', aliases = ENSEMBLE_ALIASES, ttlMs = 20 * 60_000 } = {}) {
    this.modelAlias = this.modelAlias || {};
    const names = [...new Set([this.modelAlias[model] || model, model, ...(aliases[model] || [])])];
    let lastErr;
    for (let i = 0; i < names.length; i++) {
      try {
        const j = await this.json(health, buildUrl(names[i]), ttlMs, { quiet: true, staleMs: ttlMs });
        if (!this.health[health]?.stale) this.health[health] = { ok: true, ms: 0, ts: this.now() }; // a reused old answer stays marked stale
        if (names[i] !== model && this.modelAlias[model] !== names[i]) this.modelAlias[model] = names[i];
        return j;
      } catch (e) {
        lastErr = e;
        // an outage, a 5xx or a rate limit is not a wrong name: report it (health table) and stop — never try another name for it
        if (!isBadName(e) || i === names.length - 1) { this.health[health] = { ok: false, err: String(e?.message || e), ts: this.now() }; if (!isBadName(e)) throw e; }
      }
    }
    throw lastErr;
  }
  async ensemble(lat, lon, tz, model) {
    const j = await this.ensembleJson(model, (mm) => `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&models=${encodeURIComponent(mm)}&forecast_days=4&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}`);
    const h = j.hourly || {};
    const unitC = /C/.test(j.hourly_units?.temperature_2m || '');
    const members = Object.keys(h).filter((k) => k.startsWith('temperature_2m')).map((k) => h[k].map((v) => (v === null ? null : unitC ? v * 1.8 + 32 : v)));
    return { model, times: h.time || [], members };
  }
  /**
   * One deterministic high-resolution run (NBM / HRRR) as hourly °F on local time — same shape as ensemble() with a single member.
   * Hours beyond the model's horizon come back as null; the weather model only uses a system that covers the climate-day window it needs.
   * Refreshed every 15 min (both systems update hourly).
   */
  async deterministic(lat, lon, tz, model) {
    const j = await this.ensembleJson(model, (mm) => `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&models=${encodeURIComponent(mm)}&forecast_days=3&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}`,
      { health: 'open-meteo-hires', aliases: DETERMINISTIC_ALIASES, ttlMs: 15 * 60_000 });
    const h = j.hourly || {};
    const key = Object.keys(h).find((k) => k === 'temperature_2m') || Object.keys(h).find((k) => k.startsWith('temperature_2m'));
    if (!key) throw new Error(`${model}: no temperature_2m in the answer`);
    const unitC = /C/.test(j.hourly_units?.[key] || '');
    const vals = (h[key] || []).map((v) => (v === null || v === undefined || !Number.isFinite(+v) ? null : unitC ? v * 1.8 + 32 : +v));
    return { model, label: DETERMINISTIC_LABEL[model] || model, times: h.time || [], members: [vals] };
  }
  /**
   * v6.10 — the four deterministic systems of the validated overnight profile (models/lean.js) in ONE request, as the backtest and the paper
   * runner fetch them: GFS, ECMWF IFS, ICON and GEM. kind 'temp' → °F; 'precip' → millimetres (as Open-Meteo reports them).
   * Returns { times, rows: { model: [values|null] } } on local wall-clock time. Refreshed every 15 min; a reused old answer is marked stale
   * for at most an hour (a forecast older than that is not used to open a position — see overnight.js).
   */
  async leanForecast(lat, lon, tz, kind = 'temp', models = ['gfs_seamless', 'ecmwf_ifs025', 'icon_seamless', 'gem_seamless']) {
    const v = kind === 'precip' ? 'precipitation' : 'temperature_2m';
    const unit = kind === 'precip' ? '' : '&temperature_unit=fahrenheit';
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${v}&models=${models.join(',')}&forecast_days=4${unit}&timezone=${encodeURIComponent(tz)}`;
    const j = await this.json('open-meteo-lean', url, 15 * 60_000, { staleMs: 60 * 60_000 });
    const h = j.hourly || {};
    const rows = {};
    for (const mm of models) {
      const k = `${v}_${mm}`;
      if (!Array.isArray(h[k])) continue;
      const c = kind !== 'precip' && /C/.test(j.hourly_units?.[k] || '');
      rows[mm] = h[k].map((x) => (x === null || x === undefined || !Number.isFinite(+x) ? null : c ? +x * 1.8 + 32 : +x));
    }
    return { times: h.time || [], rows };
  }
  /** hourly precipitation (inches) for every ensemble member — same shape as ensemble() */
  async ensemblePrecip(lat, lon, tz, model) {
    const j = await this.ensembleJson(model, (mm) => `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}&hourly=precipitation&models=${encodeURIComponent(mm)}&forecast_days=4&precipitation_unit=inch&timezone=${encodeURIComponent(tz)}`);
    const h = j.hourly || {};
    const mm = /mm/.test(j.hourly_units?.precipitation || '');
    const members = Object.keys(h).filter((k) => k.startsWith('precipitation')).map((k) => h[k].map((v) => (v === null ? null : mm ? v / 25.4 : v)));
    return { model, times: h.time || [], members };
  }
  /** hourly snowfall (inches) for every ensemble member — same shape as ensemble() */
  async ensembleSnow(lat, lon, tz, model) {
    const j = await this.ensembleJson(model, (mm) => `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}&hourly=snowfall&models=${encodeURIComponent(mm)}&forecast_days=4&timezone=${encodeURIComponent(tz)}`);
    const h = j.hourly || {};
    const cm = !/(inch|in$)/.test(j.hourly_units?.snowfall || 'cm'); // Open-Meteo reports snowfall in cm unless asked otherwise
    const members = Object.keys(h).filter((k) => k.startsWith('snowfall')).map((k) => h[k].map((v) => (v === null ? null : cm ? v / 2.54 : v)));
    return { model, times: h.time || [], members };
  }
  async nwsHourly(lat, lon, tz = 'America/New_York') {
    const pt = await this.json('nws', `https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, 24 * 3600_000, { staleMs: 7 * 86_400_000 });
    const url = pt?.properties?.forecastHourly;
    if (!url) throw new Error('NWS: no forecastHourly');
    const j = await this.json('nws', url, 20 * 60_000, { staleMs: 20 * 60_000 });
    return (j.properties?.periods || []).map((p) => { const ts = Date.parse(p.startTime); return { date: p.startTime.slice(0, 10), hour: parseInt(p.startTime.slice(11, 13), 10), ts, lst: Number.isFinite(ts) ? lstDate(ts, tz) : p.startTime.slice(0, 10), tempF: p.temperatureUnit === 'C' ? p.temperature * 1.8 + 32 : p.temperature }; });
  }
  async nwsObservations(station, tz) {
    const since = new Date(this.now() - 36 * 3600_000).toISOString();
    const j = await this.json('nws-obs', `https://api.weather.gov/stations/${station}/observations?start=${encodeURIComponent(since)}&limit=250`, 4 * 60_000);
    return (j.features || [])
      .map((f) => {
        const p = f.properties || {};
        const c = p.temperature?.value;
        const ts = Date.parse(p.timestamp);
        const pr = p.precipitationLastHour?.value; // mm, often null
        if ((c === null || c === undefined) && !Number.isFinite(pr)) return null;
        return { ts, tempF: c === null || c === undefined ? NaN : c * 1.8 + 32, date: ymd(new Date(ts), tz), lst: lstDate(ts, tz), precipMm: Number.isFinite(pr) ? pr : null };
      })
      .filter(Boolean);
  }
  /** historical forecast vs. realised, for calibration backtests. Returns per local day: {date, fcstMaxF, fcstMinF} */
  async previousRunsDaily(lat, lon, tz, pastDays = 60, lead = 1) {
    const v = lead === 0 ? 'temperature_2m' : `temperature_2m_previous_day${lead}`;
    const url = `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${v}&past_days=${pastDays}&forecast_days=1&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}`;
    const j = await this.json('open-meteo-prev', url, 3600_000, { timeoutMs: 30_000, staleMs: 6 * 3600_000 });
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

  /** plain-text fetch (RSS / XML) with the same cache + health table as json() */
  async text(name, url, ttlMs = 60_000, { timeoutMs = 12_000, headers } = {}) {
    ttlMs = Math.min(ttlMs, this.maxTtlMs);
    const hit = this.cache.get(url);
    if (hit && this.now() - hit.t < ttlMs && hit.v !== undefined) return hit.v;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const to = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    const t0 = this.now();
    try {
      const res = await this.fetch(url, { headers: { Accept: 'application/rss+xml, application/xml, text/xml, */*', ...(headers || {}) }, signal: ctl?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const v = await res.text();
      this.cache.set(url, { t: this.now(), v });
      this.health[name] = { ok: true, ms: this.now() - t0, ts: this.now() };
      return v;
    } catch (e) { this.health[name] = { ok: false, err: String(e?.message || e), ts: this.now() }; throw e; } finally { if (to) clearTimeout(to); }
  }

  /** cache a DERIVED object (a rating fit, a parsed table …) across scans — the engine clears its per-scan cache every full scan */
  async memo(key, ttlMs, fn) {
    this._memo = this._memo || new Map();
    const hit = this._memo.get(key);
    if (hit && this.now() - hit.t < Math.min(ttlMs, this.maxTtlMs)) return hit.v;
    if (hit?.p) return hit.p;
    const p = Promise.resolve().then(fn);
    this._memo.set(key, { t: 0, p });
    try { const v = await p; this._memo.set(key, { t: this.now(), v }); return v; } catch (e) { this._memo.delete(key); throw e; }
  }

  // ---------- sports: history, injuries, tennis, esports ----------
  /** finished games in a date window (YYYYMMDD) → [{home, away, hs, as, ts, season}] with ESPN team abbreviations as keys */
  async espnSeason(path, startYmd, endYmd, q = '') {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${startYmd}-${endYmd}&limit=1000${q ? '&' + q : ''}`;
    const j = await this.json('espn-history', url, 6 * 3600_000, { timeoutMs: 25_000, staleMs: 18 * 3600_000 });
    const out = [];
    for (const ev of j.events || []) {
      const g = parseEspnEvent(ev);
      if (!g || !(g.completed || g.state === 'post')) continue;
      out.push({ home: g.home.abbr.toUpperCase(), away: g.away.abbr.toUpperCase(), hs: g.home.score, as: g.away.score, ts: g.start, season: ev.season?.year ?? null, neutral: !!ev.competitions?.[0]?.neutralSite });
    }
    return out.sort((a, b) => a.ts - b.ts);
  }
  /** injury report → Map(TEAM_ABBR → [{ name, pos, status }]). Shape is tolerant: ESPN has changed this payload before. */
  async espnInjuries(path) {
    const j = await this.json('espn-injuries', `https://site.api.espn.com/apis/site/v2/sports/${path}/injuries`, 10 * 60_000, { staleMs: 20 * 60_000 });
    const out = new Map();
    for (const t of j.injuries || j.teams || []) {
      const abbr = String(t.team?.abbreviation || t.abbreviation || '').toUpperCase();
      if (!abbr) continue;
      const rows = (t.injuries || []).map((x) => ({ name: x.athlete?.displayName || x.athlete?.fullName || x.displayName || '', pos: x.athlete?.position?.abbreviation || x.position?.abbreviation || x.athlete?.position || '', status: x.status || x.type?.description || x.type?.name || '' })).filter((x) => x.status);
      out.set(abbr, rows);
    }
    return out;
  }
  /** tennis scoreboard (tour = 'atp' | 'wta') → matches [{ id, state, completed, a:{name,rank}, b:{name,rank}, sets:[[ga,gb]…], start, round }] */
  async espnTennis(tour) {
    const j = await this.json('espn-tennis', `https://site.api.espn.com/apis/site/v2/sports/tennis/${tour}/scoreboard`, 15_000);
    return parseEspnTennis(j);
  }
  /** esports (PandaScore, needs the user's own free key). kind: 'running' | 'upcoming' | 'past' */
  async pandaMatches(kind, key, game = '') {
    if (!key) return null;
    const url = `https://api.pandascore.co/${game ? game + '/' : ''}matches/${kind}?per_page=100&token=${encodeURIComponent(key)}${kind === 'past' ? '&sort=-scheduled_at' : ''}`;
    const j = await this.json('pandascore', url, kind === 'past' ? 3600_000 : 20_000);
    return (Array.isArray(j) ? j : []).map(parsePandaMatch).filter(Boolean);
  }

  // ---------- politics & public events ----------
  /** Polymarket public search — independent crowd probabilities. → [{ title, question, p, volume, liquidity, endMs, url }] */
  async polymarket(query) {
    const url = `https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(query)}&limit_per_type=8&events_status=active`;
    const j = await this.json('polymarket', url, 90_000);
    return parsePolymarket(j);
  }
  /** VoteHub poll feed. params: { type:'approval'|'generic-ballot'|'presidential'|'senate'|'governor', subject, state, since } */
  async votehubPolls({ type, subject = '', state = '', since = '' }) {
    const q = new URLSearchParams({ poll_type: type });
    if (subject) q.set('subject', subject);
    if (state) q.set('state', state);
    if (since) q.set('min_created_at', since);
    const j = await this.json('votehub', `https://api.votehub.com/polls?${q}`, 10 * 60_000, { timeoutMs: 20_000 });
    return parseVotehub(j);
  }
  /** Federal Register: presidential documents by type in a date window (official, near-real-time). → [{ number, date, title, type }] */
  async federalRegisterPresidential(type, fromYmd, toYmd) {
    const q = new URLSearchParams();
    q.append('conditions[type][]', 'PRESDOCU');
    q.append('conditions[presidential_document_type][]', type);
    q.set('conditions[signing_date][gte]', fromYmd); if (toYmd) q.set('conditions[signing_date][lte]', toYmd);
    q.set('per_page', '1000'); q.set('order', 'newest');
    for (const f of ['document_number', 'signing_date', 'publication_date', 'title', 'executive_order_number']) q.append('fields[]', f);
    const j = await this.json('federal-register', `https://www.federalregister.gov/api/v1/documents.json?${q}`, 5 * 60_000, { timeoutMs: 20_000 });
    return (j.results || []).map((r) => ({ number: r.executive_order_number || r.document_number, date: r.signing_date || r.publication_date, title: r.title || '', type }));
  }
  /** GovTrack bill status (free, no key). → [{ id, title, status, statusDate, introduced, alive, chamber }] */
  async govtrackBills(query, congress = '') {
    const u = `https://www.govtrack.us/api/v2/bill?q=${encodeURIComponent(query)}&order_by=-current_status_date&limit=8${congress ? '&congress=' + congress : ''}`;
    const j = await this.json('govtrack', u, 10 * 60_000, { timeoutMs: 20_000 });
    return (j.objects || []).map((b) => ({ id: b.display_number || `${b.bill_type}${b.number}`, title: b.title_without_number || b.title || '', status: b.current_status || '', statusLabel: b.current_status_label || '', statusDate: b.current_status_date || '', introduced: b.introduced_date || '', alive: b.is_alive !== false, congress: b.congress }));
  }
  /** GDELT DOC 2.0 article search — free, global, ~15-minute latency. → [{ url, title, domain, ts, lang }] newest first */
  async gdelt(query, timespan = '6h', max = 60) {
    const u = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=ArtList&format=json&maxrecords=${max}&timespan=${timespan}&sort=DateDesc`;
    const j = await this.json('gdelt', u, 4 * 60_000, { timeoutMs: 20_000 });
    return (j.articles || []).map((a) => ({ url: a.url, title: a.title || '', domain: String(a.domain || '').toLowerCase(), ts: parseGdeltDate(a.seendate), lang: a.language || '' })).filter((a) => a.title && a.ts);
  }
  /** an RSS / Atom feed → [{ title, link, ts, source }] */
  async rss(url, source = '') {
    const x = await this.text('rss', url, 3 * 60_000);
    return parseRss(x, source || new URL(url).hostname);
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
      // BRTI constituents added since 2024 (Bullish from Dec 2024, Crypto.com from Mar 2025). Optional voters: a response we cannot read yields no
      // price (dropped and backed off for 10 min); a price that is wrong is out-voted by the 0.5% median rule below, so neither can block trading.
      ['cryptocom', false, async () => { const j = await this.json('cryptocom', `https://api.crypto.com/exchange/v1/public/get-tickers?instrument_name=${coin}_USD`, 3_000, { quiet: true }); return parseCryptoCom(j, coin, t); }],
      ['bullish', false, async () => {
        let j;
        try { j = await this.json('bullish', `https://api.exchange.bullish.com/trading-api/v1/markets/${coin}USD/tick`, 3_000, { quiet: true }); }
        catch { j = await this.json('bullish', `https://api.exchange.bullish.com/trading-api/v1/markets/${coin}USDC/tick`, 3_000, { quiet: true }); } // some coins list only against USDC
        return parseBullish(j, t);
      }],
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
    const j = await this.json('deribit', `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${coin}&start_timestamp=${start}&end_timestamp=${end}&resolution=3600`, 10 * 60_000, { staleMs: 20 * 60_000 });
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
    const route = yahooRoute();
    if (route === 'blocked') {
      this.health.yahoo = { ok: false, na: true, ts: this.now(), err: 'Web browsers cannot call Yahoo. It works in the desktop app, the Android app and the 24/7 runner.' };
      throw new Error('Yahoo Finance is not reachable from a web page');
    }
    const base = route === 'relay' ? `${globalThis.location?.origin || ''}/data/yahoo` : 'https://query1.finance.yahoo.com';
    const url = `${base}/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&range=${range}&includePrePost=false`;
    const headers = typeof window === 'undefined' ? { 'User-Agent': 'Mozilla/5.0 (compatible; kalshi-quant-engine)' } : undefined;
    const j = await this.json('yahoo', url, interval === '1d' ? 30 * 60_000 : 60_000, { headers });
    const r = j?.chart?.result?.[0];
    if (!r) throw new Error('Yahoo: ' + (j?.chart?.error?.description || 'no data'));
    const q = r.indicators?.quote?.[0] || {}, ts = r.timestamp || [];
    const bars = ts.map((t, i) => ({ t: t * 1000, c: q.close?.[i] })).filter((b) => Number.isFinite(b.c));
    const price = num(r.meta?.regularMarketPrice, bars.length ? bars[bars.length - 1].c : NaN);
    return { price, ts: (r.meta?.regularMarketTime || 0) * 1000 || (bars.length ? bars[bars.length - 1].t : 0), bars };
  }
  /** timestamped bars [{ t (ms), c }] oldest→newest — used to score volatility forecasts against what happened next */
  async bars(coin, granularity = 300) {
    try {
      const j = await this.json('coinbase', `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=${granularity}`, 60_000);
      return j.slice().sort((a, b) => a[0] - b[0]).map((r) => ({ t: r[0] * 1000, c: num(r[4]) })).filter((b) => Number.isFinite(b.c));
    } catch (e) {
      const pair = KRAKEN[coin];
      if (!pair) throw e;
      const j = await this.json('kraken', `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${Math.max(1, granularity / 60)}`, 60_000);
      const rows = Object.entries(j.result || {}).find(([k]) => k !== 'last')?.[1] || [];
      return rows.map((r) => ({ t: num(r[0]) * 1000, c: num(r[4]) })).filter((b) => Number.isFinite(b.c));
    }
  }
  /**
   * timestamped bars [{ t (bar start, ms), c }] covering [startMs, endMs], oldest→newest — for Quick Learn's replays.
   * Coinbase returns at most 300 candles per call, so the range is read in chunks (Kraken fallback: its last 720 bars).
   */
  async barsRange(coin, granularity, startMs, endMs) {
    const step = 300 * granularity * 1000, out = new Map();
    try {
      for (let a = startMs; a < endMs; a += step) {
        const b = Math.min(endMs, a + step);
        const url = `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=${granularity}&start=${new Date(a).toISOString()}&end=${new Date(b).toISOString()}`;
        const j = await this.json('coinbase', url, 3600_000, { timeoutMs: 20_000 });
        for (const r of Array.isArray(j) ? j : []) { const c = num(r[4]); if (Number.isFinite(c)) out.set(r[0] * 1000, c); }
      }
    } catch (e) {
      const pair = KRAKEN[coin];
      if (!pair) throw e;
      const j = await this.json('kraken', `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${Math.max(1, granularity / 60)}&since=${Math.floor(startMs / 1000)}`, 3600_000);
      const rows = Object.entries(j.result || {}).find(([k]) => k !== 'last')?.[1] || [];
      for (const r of rows) { const c = num(r[4]); if (Number.isFinite(c)) out.set(num(r[0]) * 1000, c); }
    }
    return [...out.entries()].filter(([t]) => t >= startMs - granularity * 1000 && t <= endMs).sort((a, b) => a[0] - b[0]).map(([t, c]) => ({ t, c }));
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
    abbr: c.team?.abbreviation || '', loc: c.team?.location || '', score: num(c.score, 0), homeAway: c.homeAway, id: c.team?.id || c.id || '',
    pitcher: (() => { const pr = c.probables?.[0]; if (!pr) return null; const st = (pr.statistics || []).find((x) => /^era$/i.test(x.name || x.abbreviation || '')); const ip = (pr.statistics || []).find((x) => /^(ip|inningspitched)$/i.test(x.name || x.abbreviation || '')); return { name: pr.athlete?.displayName || '', era: num(st?.displayValue ?? st?.value, NaN), ip: num(ip?.displayValue ?? ip?.value, NaN) }; })(),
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
    situation: comp.situation ? { outs: num(comp.situation.outs, NaN), onFirst: !!comp.situation.onFirst, onSecond: !!comp.situation.onSecond, onThird: !!comp.situation.onThird, down: num(comp.situation.down, NaN), distance: num(comp.situation.distance, NaN), yardLine: num(comp.situation.yardLine, NaN), possession: comp.situation.possession ?? null, isRedZone: !!comp.situation.isRedZone } : null,
    season: ev.season?.year ?? null, neutral: !!comp.neutralSite,
  };
}


/** tolerant ESPN tennis scoreboard parser */
export function parseEspnTennis(j) {
  const out = [];
  for (const ev of j?.events || []) {
    const comps = [...(ev.competitions || []), ...(ev.groupings || []).flatMap((g) => g.competitions || [])];
    for (const c of comps) {
      const cs = c.competitors || [];
      if (cs.length !== 2) continue;
      const mk = (x) => ({ name: x.athlete?.displayName || x.athlete?.fullName || x.team?.displayName || '', short: x.athlete?.shortName || '', rank: num(x.curatedRank?.current ?? x.athlete?.rank ?? x.rank, NaN), id: x.id || x.athlete?.id, sets: (x.linescores || []).map((l) => num(l.value, 0)), winner: !!x.winner });
      const a = mk(cs[0]), b = mk(cs[1]);
      if (!a.name || !b.name) continue;
      const st = c.status || ev.status || {};
      const n = Math.min(a.sets.length, b.sets.length);
      out.push({
        id: c.id || ev.id, state: st.type?.state || 'pre', completed: !!st.type?.completed, detail: st.type?.detail || '', start: Date.parse(c.date || c.startDate || ev.date) || 0,
        round: c.round?.displayName || '', bestOf: num(c.format?.regulation?.periods, NaN) || (/grand slam|australian|roland|wimbledon|us open/i.test(`${ev.name} ${ev.shortName}`) && /atp|men/i.test(`${ev.name} ${ev.shortName} ${j?.leagues?.[0]?.name || ''}`) ? 5 : 3),
        a, b, sets: Array.from({ length: n }, (_, i) => [a.sets[i], b.sets[i]]),
      });
    }
  }
  return out;
}

export function parsePandaMatch(m) {
  const op = m.opponents || [];
  if (op.length !== 2) return null;
  const t = (o) => ({ id: o.opponent?.id, name: o.opponent?.name || '', acronym: o.opponent?.acronym || '' });
  const a = t(op[0]), b = t(op[1]);
  const score = (id) => num((m.results || []).find((r) => r.team_id === id)?.score, 0);
  return { id: m.id, state: m.status === 'running' ? 'in' : m.status === 'finished' ? 'post' : 'pre', completed: m.status === 'finished', start: Date.parse(m.begin_at || m.scheduled_at) || 0, bestOf: num(m.number_of_games, 3), game: m.videogame?.slug || m.videogame?.name || '', a, b, scoreA: score(a.id), scoreB: score(b.id), winnerId: m.winner_id ?? m.winner?.id ?? null };
}

export function parsePolymarket(j) {
  const out = [];
  for (const ev of j?.events || []) {
    for (const mk of ev.markets || []) {
      let prices = mk.outcomePrices, outcomes = mk.outcomes;
      try { if (typeof prices === 'string') prices = JSON.parse(prices); if (typeof outcomes === 'string') outcomes = JSON.parse(outcomes); } catch { continue; }
      if (!Array.isArray(prices) || prices.length < 2) continue;
      const iy = Array.isArray(outcomes) ? Math.max(0, outcomes.findIndex((o) => /^yes$/i.test(o))) : 0;
      const p = num(prices[iy], NaN);
      if (!(p >= 0 && p <= 1)) continue;
      out.push({ title: ev.title || '', question: mk.question || ev.title || '', p, volume: num(mk.volumeNum ?? mk.volume, 0), liquidity: num(mk.liquidityNum ?? mk.liquidity, 0), endMs: Date.parse(mk.endDate || ev.endDate) || null, closed: !!mk.closed, url: ev.slug ? `https://polymarket.com/event/${ev.slug}` : '' });
    }
  }
  return out;
}

export function parseVotehub(j) {
  const rows = Array.isArray(j) ? j : j?.polls || j?.data || [];
  return rows.map((p) => ({
    id: p.id, pollster: p.pollster || p.display_name || '', type: p.poll_type, subject: p.subject || '', start: Date.parse(p.start_date) || 0, end: Date.parse(p.end_date) || 0, n: num(p.sample_size, NaN), pop: p.population || '',
    answers: (p.answers || []).map((a) => ({ choice: a.choice, pct: num(a.pct, NaN) })).filter((a) => a.choice && Number.isFinite(a.pct)),
  })).filter((p) => p.answers.length && p.end);
}

export function parseGdeltDate(s) { const m = /^(\d{4})(\d{2})(\d{2})T?(\d{2})(\d{2})(\d{2})Z?$/.exec(String(s || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0; }

/** minimal RSS 2.0 / Atom reader (no DOM needed, so it runs in Node and the browser) */
export function parseRss(xml, source = '') {
  const items = [];
  const tag = (blk, t) => { const m = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i').exec(blk); return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim() : ''; };
  const blocks = String(xml || '').match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks) {
    const title = tag(b, 'title'), ts = Date.parse(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || '');
    const link = tag(b, 'link') || (/<link[^>]*href="([^"]+)"/i.exec(b)?.[1] ?? '');
    if (title && Number.isFinite(ts)) items.push({ title, link, ts, source });
  }
  return items.sort((a, b) => b.ts - a.ts);
}

// ---------- venue parsers (exported for tests) ----------
/** mid of a sane bid/ask if both are present (less noisy than the last trade), else the last trade; NaN if neither is usable */
function midOrLast(bid, ask, last) {
  const b = num(bid, NaN), a = num(ask, NaN), l = num(last, NaN);
  if (Number.isFinite(b) && Number.isFinite(a) && b > 0 && a >= b && (a - b) / a < 0.002) return (a + b) / 2;
  return Number.isFinite(l) && l > 0 ? l : NaN;
}
/** Crypto.com Exchange v1 public/get-tickers: { result: { data: [{ i, b (bid), k (ask), a (last), t (ms) }] } } */
export function parseCryptoCom(j, coin, now) {
  const rows = j?.result?.data || [];
  const r = rows.find((x) => String(x.i || x.instrument_name || '').toUpperCase() === `${coin}_USD`) || rows[0];
  if (!r) return { price: NaN, ts: now };
  return { price: midOrLast(r.b, r.k, r.a), ts: num(r.t, 0) || now };
}
/** Bullish /v1/markets/{symbol}/tick: { last, bestBid, bestAsk, createdAtTimestamp (ms, string) } */
export function parseBullish(j, now) {
  if (!j || typeof j !== 'object') return { price: NaN, ts: now };
  return { price: midOrLast(j.bestBid, j.bestAsk, j.last ?? j.lastPrice), ts: num(j.createdAtTimestamp, 0) || Date.parse(j.createdAtDatetime || '') || now };
}
