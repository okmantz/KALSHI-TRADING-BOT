// kalshi.js — Kalshi REST client + normalisation of markets / order books.
// Public market-data endpoints need no auth. Trading endpoints are signed (see auth.js).
// Prices in the current API are dollar strings ("0.5600"); legacy integer-cent fields are also understood.

import { num, sleep, isNum } from './util.js';

export const ENVS = {
  prod: 'https://external-api.kalshi.com/trade-api/v2',
  prod_legacy: 'https://api.elections.kalshi.com/trade-api/v2',
  demo: 'https://external-api.demo.kalshi.co/trade-api/v2',
  demo_legacy: 'https://demo-api.kalshi.co/trade-api/v2',
};

export class KalshiError extends Error {
  constructor(msg, status, body) { super(msg); this.status = status; this.body = body; }
}

export class KalshiClient {
  constructor({ env = 'prod', proxy = '', signer = null, fetchImpl = null, rps = 8 } = {}) {
    this.env = env;
    this.proxy = (proxy || '').replace(/\/+$/, '');
    this.signer = signer;
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.minGap = 1000 / rps;
    this._next = 0;
    this.stats = { requests: 0, errors: 0, last: null, lastError: null };
  }
  get isDemo() { return this.env.startsWith('demo'); }
  get base() { return ENVS[this.env] || ENVS.prod; }
  get basePath() { return new URL(this.base).pathname; } // /trade-api/v2
  get root() { return this.proxy ? this.proxy + (this.isDemo ? '/demo' : '') + this.basePath : this.base; }

  async _throttle() {
    const now = Date.now();
    const at = Math.max(now, this._next);
    this._next = at + this.minGap;
    if (at > now) await sleep(at - now);
  }

  async request(method, path, { params, body, auth = false, retries = 3 } = {}) {
    const qs = params ? Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
    const url = this.root + path + (qs ? '?' + qs : '');
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (auth) {
      if (!this.signer) throw new KalshiError('Not signed in: add an API key ID and private key in Settings', 401);
      Object.assign(headers, await this.signer.sign(method, this.basePath + path));
    }
    let attempt = 0;
    while (true) {
      await this._throttle();
      this.stats.requests++;
      let res;
      try {
        res = await this.fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
      } catch (e) {
        this.stats.errors++;
        this.stats.lastError = String(e);
        throw new KalshiError(
          `Network/CORS failure calling ${new URL(url).host}. If this is a browser CORS block, deploy worker/cors-proxy.js and set it as Proxy URL in Settings. (${e})`,
          0,
        );
      }
      this.stats.last = Date.now();
      if (res.status === 429 && attempt < retries) { attempt++; await sleep(800 * attempt * attempt); continue; }
      if (res.status >= 500 && attempt < 1) { attempt++; await sleep(600); continue; }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      if (!res.ok) {
        this.stats.errors++;
        const detail = json?.error?.message || json?.message || text.slice(0, 200);
        this.stats.lastError = `${res.status} ${detail}`;
        throw new KalshiError(`Kalshi ${method} ${path} → ${res.status}: ${detail}`, res.status, json || text);
      }
      return json;
    }
  }
  get(path, params, opts = {}) { return this.request('GET', path, { params, ...opts }); }

  async *paginate(path, params, key, { maxPages = 10 } = {}) {
    let cursor = '';
    for (let i = 0; i < maxPages; i++) {
      const r = await this.get(path, { ...params, cursor: cursor || undefined });
      yield r[key] || [];
      cursor = r.cursor;
      if (!cursor) return;
    }
  }
  async listAll(path, params, key, opts) {
    const out = [];
    for await (const page of this.paginate(path, params, key, opts)) out.push(...page);
    return out;
  }

  // ----- public market data -----
  openMarkets({ maxPages = 4, minCloseTs, maxCloseTs, mve = 'exclude' } = {}) {
    return this.listAll('/markets', { status: 'open', limit: 1000, mve_filter: mve || undefined, min_close_ts: minCloseTs, max_close_ts: maxCloseTs }, 'markets', { maxPages });
  }
  /** every market closing inside [fromTs, toTs] (unix s) — better than status=open for short-dated focus */
  closingBetween({ fromTs, toTs, maxPages = 6, mve = 'exclude' }) {
    return this.listAll('/markets', { min_close_ts: fromTs, max_close_ts: toTs, limit: 1000, mve_filter: mve || undefined }, 'markets', { maxPages });
  }
  order(id) { return this.get(`/portfolio/orders/${encodeURIComponent(id)}`, null, { auth: true }).then((r) => r.order); }
  marketsByTickers(tickers) {
    return this.get('/markets', { tickers: tickers.join(','), limit: 1000 }).then((r) => r.markets || []);
  }
  market(ticker) { return this.get(`/markets/${encodeURIComponent(ticker)}`).then((r) => r.market); }
  orderbook(ticker, depth = 25) { return this.get(`/markets/${encodeURIComponent(ticker)}/orderbook`, { depth }).then(normalizeOrderbook); }
  series(ticker) { return this.get(`/series/${encodeURIComponent(ticker)}`).then((r) => r.series); }
  event(ticker) { return this.get(`/events/${encodeURIComponent(ticker)}`); }
  historicalCutoff() { return this.get('/historical/cutoff'); }
  settledMarkets({ series, maxPages = 5, minCloseTs, maxCloseTs, historical = false }) {
    return this.listAll(historical ? '/historical/markets' : '/markets', historical ? { series_ticker: series, limit: 1000 } : { status: 'settled', series_ticker: series, limit: 1000, min_close_ts: minCloseTs, max_close_ts: maxCloseTs }, 'markets', { maxPages });
  }
  candlesticks({ series, ticker, startTs, endTs, period = 60, historical = false }) {
    const path = historical ? `/historical/markets/${encodeURIComponent(ticker)}/candlesticks` : `/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(ticker)}/candlesticks`;
    return this.get(path, { start_ts: startTs, end_ts: endTs, period_interval: period }).then((r) => r.candlesticks || []);
  }

  // ----- signed endpoints -----
  balance() { return this.get('/portfolio/balance', null, { auth: true }); }
  positions() { return this.get('/portfolio/positions', { limit: 1000 }, { auth: true }); }
  orders(params = { status: 'resting' }) { return this.get('/portfolio/orders', params, { auth: true }); }
  fills(params = {}) { return this.get('/portfolio/fills', params, { auth: true }); }
  createOrder(o) { return this.request('POST', '/portfolio/orders', { body: o, auth: true, retries: 0 }); }
  cancelOrder(id) { return this.request('DELETE', `/portfolio/orders/${encodeURIComponent(id)}`, { auth: true, retries: 0 }); }
}

// ---------- normalisation ----------

/** dollar value from the first usable candidate (strings are dollars; bare integers > 1 are cents) */
function dollarsFrom(...cands) {
  for (const c of cands) {
    if (c === undefined || c === null || c === '') continue;
    const n = num(c);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}
const centsFrom = (v) => { const n = num(v); return Number.isFinite(n) ? n / 100 : NaN; };

export function parseTickerDate(ticker) {
  // e.g. KXHIGHNY-25NOV29-B45.5 -> 2025-11-29
  const m = /-(\d{2})([A-Z]{3})(\d{2})(?:[A-Z0-9]*)?(?:-|$)/.exec(ticker || '');
  if (!m) return null;
  const mon = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'].indexOf(m[2]);
  if (mon < 0) return null;
  return `20${m[1]}-${String(mon + 1).padStart(2, '0')}-${m[3]}`;
}

export function normalizeMarket(m) {
  const bid = dollarsFrom(m.yes_bid_dollars, centsFrom(m.yes_bid));
  const ask = dollarsFrom(m.yes_ask_dollars, centsFrom(m.yes_ask));
  const nbid = dollarsFrom(m.no_bid_dollars, centsFrom(m.no_bid));
  const nask = dollarsFrom(m.no_ask_dollars, centsFrom(m.no_ask));
  const yesBid = isNum(bid) && bid > 0 ? bid : (isNum(nask) && nask < 1 ? 1 - nask : null);
  const yesAsk = isNum(ask) && ask > 0 && ask < 1 ? ask : (isNum(nbid) && nbid > 0 ? 1 - nbid : null);
  const eventTicker = m.event_ticker || '';
  const series = m.series_ticker || eventTicker.split('-')[0] || (m.ticker || '').split('-')[0];
  const closeMs = Date.parse(m.close_time || m.expiration_time || m.latest_expiration_time || '');
  return {
    ticker: m.ticker,
    event: eventTicker,
    series,
    title: m.title || '',
    subtitle: m.subtitle || '',
    yesSub: m.yes_sub_title || '',
    noSub: m.no_sub_title || '',
    rules: m.rules_primary || '',
    status: m.status,
    closeMs: Number.isFinite(closeMs) ? closeMs : null,
    openMs: Date.parse(m.open_time || '') || null,
    strikeType: m.strike_type || null,
    floor: isNum(num(m.floor_strike)) ? num(m.floor_strike) : null,
    cap: isNum(num(m.cap_strike)) ? num(m.cap_strike) : null,
    bid: yesBid,
    ask: yesAsk,
    bidSize: num(m.yes_bid_size_fp, num(m.yes_bid_size, NaN)),
    askSize: num(m.yes_ask_size_fp, num(m.yes_ask_size, NaN)),
    last: dollarsFrom(m.last_price_dollars, centsFrom(m.last_price)),
    volume: num(m.volume_fp, num(m.volume, 0)),
    volume24h: num(m.volume_24h_fp, num(m.volume_24h, 0)),
    openInterest: num(m.open_interest_fp, num(m.open_interest, 0)),
    result: m.result || '',
    expirationValue: m.expiration_value ?? null,
    marketType: m.market_type || 'binary',
    mve: !!(m.mve_collection_ticker || m.mve_selected_legs),
    ts: Date.now(),
  };
}

export function normalizeOrderbook(resp) {
  const ob = resp?.orderbook_fp || {};
  const legacy = resp?.orderbook || {};
  const parse = (dollarsArr, centsArr) => {
    const rows = (dollarsArr && dollarsArr.length ? dollarsArr.map(([p, q]) => [num(p), num(q)]) : (centsArr || []).map(([p, q]) => [num(p) / 100, num(q)]));
    return rows.filter(([p, q]) => isNum(p) && q > 0).sort((a, b) => b[0] - a[0]); // best (highest) bid first
  };
  const yesBids = parse(ob.yes_dollars, legacy.yes);
  const noBids = parse(ob.no_dollars, legacy.no);
  return {
    yesBids, noBids,
    bestYesBid: yesBids[0]?.[0] ?? null,
    bestNoBid: noBids[0]?.[0] ?? null,
    bestYesAsk: noBids.length ? 1 - noBids[0][0] : null,
    bestNoAsk: yesBids.length ? 1 - yesBids[0][0] : null,
    yesAskSize: noBids[0]?.[1] ?? 0,
    noAskSize: yesBids[0]?.[1] ?? 0,
  };
}

/** Walk the book to buy `count` contracts of `side`. Returns VWAP, worst price and filled quantity. */
export function walkBook(ob, side, count) {
  const levels = (side === 'yes' ? ob.noBids : ob.yesBids).map(([p, q]) => [1 - p, q]); // asks, ascending
  let remaining = count, cost = 0, worst = null;
  for (const [p, q] of levels) {
    if (remaining <= 0) break;
    const take = Math.min(q, remaining);
    cost += take * p; remaining -= take; worst = p;
  }
  const filled = count - remaining;
  return { filled, avg: filled ? cost / filled : null, worst, cost };
}
