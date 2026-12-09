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
  /** Kalshi's machine-readable error code (e.g. `insufficient_balance`, `order_already_exists`), '' if none */
  get code() { const b = this.body; return (b && typeof b === 'object' ? b.error?.code || b.code : '') || ''; }
  /**
   * True when we cannot tell whether a WRITE took effect: no response at all (network failure / timeout), HTTP 408, or any 5xx.
   * Kalshi's order-error guide: "the exchange may have processed the request — don't assume rejection and don't resubmit blindly".
   */
  get unknownOutcome() { return !(this.status > 0) || this.status === 408 || this.status >= 500; }
}

/** every order id we create starts with this, so a stray resting order of ours can be told apart from one the user placed by hand (≤64 chars; letters, digits and - are allowed) */
export const CID_PREFIX = 'kqe-';

export class KalshiClient {
  constructor({ env = 'prod', proxy = '', signer = null, fetchImpl = null, rps = 8, orderApi = 'auto', timeoutMs = null, stats = null } = {}) {
    this.timeoutMs = timeoutMs; // null = 20 s for reads, 15 s for writes
    this.env = env;
    this.orderApi = orderApi; // 'auto' (V2, fall back to legacy only if V2 does not exist) | 'v2' | 'legacy'
    this.skewMs = null; // our clock minus Kalshi's, learned from the Date header when the host exposes it
    this.proxy = (proxy || '').replace(/\/+$/, '');
    this.signer = signer;
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.minGap = 1000 / rps;
    this._next = 0;
    this.stats = stats || { requests: 0, errors: 0, last: null, lastError: null, lastOk: null, lastFail: null, ms: null };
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
    if (auth && !this.signer) throw new KalshiError('Not signed in: add an API key ID and private key in Settings', 401);
    let attempt = 0, netTries = 0;
    const timeoutMs = this.timeoutMs ?? (method === 'GET' ? 20_000 : 15_000); // a hung connection must never freeze the bot; a timed-out WRITE is an "unknown outcome" (see KalshiError)
    while (true) {
      await this._throttle();
      if (auth) Object.assign(headers, await this.signer.sign(method, this.basePath + path)); // signed per attempt: Kalshi rejects a timestamp more than ~30 s old
      this.stats.requests++;
      const t0 = Date.now();
      let res, text;
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      try {
        res = await this.fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctl?.signal });
        text = await res.text(); // read inside the timer: a stalled body is as bad as a stalled connection
      } catch (e) {
        this.stats.errors++;
        this.stats.lastError = String(e);
        this.stats.lastFail = Date.now();
        // A READ that was dropped on the way (flaky Wi-Fi, a reset connection) is asked again: twice for a dropped connection, once for a timeout.
        // Writes are never re-sent — a lost answer does not mean a lost order.
        if (method === 'GET' && retries > 0 && netTries < (e?.name === 'AbortError' ? 1 : 2)) { netTries++; await sleep(250 * netTries * netTries); continue; }
        const why = e?.name === 'AbortError' ? `no answer after ${timeoutMs / 1000}s` : String(e);
        throw new KalshiError(
          `Network failure calling ${new URL(url).host}.${typeof window !== 'undefined' && globalThis.KQE_DESKTOP && this.proxy ? ' Could not reach the Kalshi Quant desktop program — make sure it is still running on your computer (and, on a phone, that you are on the same Wi-Fi or Tailscale is on).' : typeof window !== 'undefined' && !globalThis.Capacitor?.isNativePlatform?.() ? (auth && !this.proxy ? ' Web browsers are not allowed to send signed requests to Kalshi — use the desktop app or the Android app (no setup), or a relay (Settings → Connection).' : ' Check your internet connection.') : ' Check this device\'s internet connection and that outbound HTTPS is allowed.'} (${why})`,
          0,
        );
      } finally { if (timer) clearTimeout(timer); }
      this.stats.last = Date.now();
      try { const d = Date.parse(res.headers?.get?.('date') || ''); if (Number.isFinite(d)) this.skewMs = Date.now() - d; } catch { /* header not exposed */ }
      if (res.status === 429 && attempt < retries) {
        attempt++;
        const ra = Number(res.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 20) * 1000 : 800 * attempt * attempt);
        continue;
      }
      // Retry a server error ONCE, but only for reads. Re-sending an order (or a cancel) after a 5xx can double-fill it: the first attempt may
      // already have matched, and Kalshi's duplicate-client-id protection ends as soon as an IOC order closes.
      if (res.status >= 500 && attempt < 1 && method === 'GET') { attempt++; await sleep(600); continue; }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      if (!res.ok) {
        this.stats.errors++;
        const detail = json?.error?.message || json?.message || text.slice(0, 200);
        this.stats.lastError = `${res.status} ${detail}`;
        if (res.status !== 404) this.stats.lastFail = Date.now();
        throw new KalshiError(`Kalshi ${method} ${path} → ${res.status}: ${detail}`, res.status, json || text);
      }
      this.stats.lastOk = Date.now(); this.stats.ms = this.stats.lastOk - t0;
      return json;
    }
  }
  get(path, params, opts = {}) { return this.request('GET', path, { params, ...opts }); }

  async *paginate(path, params, key, { maxPages = 10, auth = false } = {}) {
    let cursor = '';
    for (let i = 0; i < maxPages; i++) {
      const r = await this.get(path, { ...params, cursor: cursor || undefined }, { auth });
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
  /** every series Kalshi lists, with its category and fee schedule — one request (GET /series). `category` narrows it ("Climate and Weather", "Crypto", …) */
  seriesList(category) { return this.get('/series', category ? { category } : {}).then((r) => r.series || []); }
  /**
   * Every OPEN market of ONE series (GET /markets?series_ticker=…&status=open). The general scan reads a fixed number of pages of whatever
   * closes soon, and on a busy sports day those pages fill up with props and never reach the temperature / crypto / index series the bot's
   * real models cover — so those series are asked for by name. (Only `status` is sent as a filter: Kalshi accepts the close-time filters only
   * with some statuses, so the caller keeps the close-time window itself.)
   */
  openMarketsBySeries(series, { maxPages = 2 } = {}) {
    return this.listAll('/markets', { series_ticker: series, status: 'open', limit: 1000 }, 'markets', { maxPages });
  }
  /** a settled market that has been moved to the archive (older than Kalshi's historical cutoff) */
  historicalMarket(ticker) { return this.get(`/historical/markets/${encodeURIComponent(ticker)}`).then((r) => r.market || null); }
  /**
   * Settled markets, newest settlement first when a settlement-time filter is used (Kalshi sorts those by settlement time, latest first).
   * `series` is optional: without it this lists the most recently settled markets of the WHOLE exchange — Quick Learn uses that to find what
   * to learn from without needing a scan first. `minSettledTs`/`maxSettledTs` are unix seconds (Kalshi: valid with status=settled).
   */
  settledMarkets({ series, maxPages = 5, minSettledTs, maxSettledTs, minCloseTs, maxCloseTs, historical = false, mve = 'exclude' }) {
    const lo = minSettledTs ?? minCloseTs, hi = maxSettledTs ?? maxCloseTs; // (older callers passed the close-time names)
    return this.listAll(historical ? '/historical/markets' : '/markets', historical ? { series_ticker: series, limit: 1000 } : { status: 'settled', series_ticker: series, limit: 1000, min_settled_ts: lo, max_settled_ts: hi, mve_filter: !series ? mve || undefined : undefined }, 'markets', { maxPages });
  }
  /** trades on one market up to `maxTs` (unix s). The newest-first order is not documented, so callers pick the latest by time themselves. */
  trades({ ticker, minTs, maxTs, limit = 100, maxPages = 1 }) {
    return this.listAll('/markets/trades', { ticker, min_ts: minTs, max_ts: maxTs, limit }, 'trades', { maxPages });
  }
  candlesticks({ series, ticker, startTs, endTs, period = 60, historical = false }) {
    const path = historical ? `/historical/markets/${encodeURIComponent(ticker)}/candlesticks` : `/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(ticker)}/candlesticks`;
    return this.get(path, { start_ts: startTs, end_ts: endTs, period_interval: period }).then((r) => r.candlesticks || []);
  }

  /** candles for up to 100 markets in ONE request (GET /markets/candlesticks; at most 10,000 candles in the answer) → Map ticker → candles */
  batchCandlesticks({ tickers, startTs, endTs, period = 60 }) {
    return this.get('/markets/candlesticks', { market_tickers: tickers.join(','), start_ts: startTs, end_ts: endTs, period_interval: period })
      .then((r) => new Map((r.markets || []).map((m) => [m.market_ticker || m.ticker, m.candlesticks || []])));
  }

  // ----- exchange state (public) -----
  /** { exchange_active, trading_active } — false means no orders can be matched right now */
  exchangeStatus() { return this.get('/exchange/status'); }

  // ----- signed endpoints -----
  balance() { return this.get('/portfolio/balance', null, { auth: true }); }
  /**
   * Move cash between exchange shards of the SAME account (primary subaccount). Kalshi keeps a separate balance per shard (crypto and
   * commodities on 2, tennis/baseball/basketball on 3, most other things on 0) and, unlike its own app, does NOT fund an API order from
   * the other balances. `amount` is in centicents (10000 = $1). The transfer is asynchronous. Never retried: the id guards a duplicate.
   */
  shardTransfer({ from, to, usd }) {
    const amount = Math.floor(usd * 10_000 + 1e-6);
    if (!(amount > 0) || from === to) throw new KalshiError('nothing to transfer', 400);
    const body = { source: 'event_contract', destination: 'event_contract', source_exchange_shard: from, destination_exchange_shard: to, amount, client_transfer_id: globalThis.crypto?.randomUUID?.() };
    return this.request('POST', '/portfolio/intra_exchange_instance_transfer', { body, auth: true, retries: 0 });
  }
  positions(params = {}) { return this.get('/portfolio/positions', { limit: 1000, ...params }, { auth: true }); }
  /** every unsettled position, paged */
  async positionsAll() {
    const out = [];
    let cursor = '';
    for (let i = 0; i < 10; i++) {
      const r = await this.positions({ cursor: cursor || undefined });
      out.push(...normalizePositions(r));
      cursor = r.cursor;
      if (!cursor) break;
    }
    return out;
  }
  orders(params = { status: 'resting' }) { return this.get('/portfolio/orders', params, { auth: true }); }
  fills(params = {}) { return this.get('/portfolio/fills', params, { auth: true }); }
  /** every resting order on the account (paged) */
  restingOrders() { return this.listAll('/portfolio/orders', { status: 'resting', limit: 1000 }, 'orders', { auth: true }); }
  /**
   * What an order really did, from the fills ledger: GET /portfolio/fills?order_id=… carries BOTH `yes_price_dollars` and `no_price_dollars`
   * for every fill, so the price on the side we trade is unambiguous (the order object's cost fields do not say which side they quote).
   * Returns { count, cost, fees, avg, rows, incomplete } — see aggregateFills.
   */
  async orderFills(orderId, side) {
    const rows = await this.listAll('/portfolio/fills', { order_id: orderId, limit: 1000 }, 'fills', { auth: true, maxPages: 3 });
    return aggregateFills(rows, side);
  }
  /** deposits / withdrawals that have been applied to the balance (amount_cents, status 'applied') — used to keep P&L and drawdown limits free of cash movements */
  deposits() { return this.listAll('/portfolio/deposits', { limit: 500 }, 'deposits', { auth: true, maxPages: 4 }); }
  withdrawals() { return this.listAll('/portfolio/withdrawals', { limit: 500 }, 'withdrawals', { auth: true, maxPages: 4 }); }

  /**
   * Place a limit order for `count` contracts of `side` ('yes'|'no') at `price` (that side's own price, dollars).
   * action: 'buy' | 'sell'. tif: 'ioc' | 'gtc'. Uses Kalshi's V2 order endpoint (the legacy one was retired in 2026);
   * a YES bid/ask is the only thing the V2 book knows, so NO orders are expressed from the YES side:
   *   buy YES = bid @p · sell YES = ask @p · buy NO @p = ask @(1-p) · sell NO @p = bid @(1-p)
   * Returns a normalised result { orderId, clientOrderId, filled, remaining, avgPrice (this side), fee, raw, api }.
   */
  async placeOrder({ ticker, side, action = 'buy', count, price, tif = 'ioc', postOnly = false, reduceOnly = false, expiresAtS = null, clientOrderId, ranges = null }) {
    const n = Math.floor(count);
    if (!(n >= 1)) throw new KalshiError('order count must be at least 1', 400);
    if (!(price > 0 && price < 1)) throw new KalshiError('order price must be between 0 and 1', 400);
    const cid = clientOrderId || newClientId();
    const useV2 = this.orderApi !== 'legacy' && this._v2 !== false;
    if (useV2) {
      const bidSide = (action === 'buy') === (side === 'yes');
      const yesPx = side === 'yes' ? price : 1 - price;
      const px = snapPrice(yesPx, ranges, bidSide ? 'down' : 'up'); // never pay more / sell for less than asked
      const body = {
        ticker, side: bidSide ? 'bid' : 'ask', count: n.toFixed(2), price: px.toFixed(4),
        time_in_force: tif === 'gtc' ? 'good_till_canceled' : 'immediate_or_cancel',
        self_trade_prevention_type: 'taker_at_cross', client_order_id: cid,
      };
      if (postOnly) body.post_only = true;
      if (reduceOnly && tif !== 'gtc') body.reduce_only = true;
      if (tif === 'gtc' && expiresAtS) body.expiration_time = Math.floor(expiresAtS);
      try {
        const r = await this.request('POST', '/portfolio/events/orders', { body, auth: true, retries: 0 });
        return normalizeV2Order(r, { side, yesPx: px, cid });
      } catch (e) {
        if (!(e instanceof KalshiError) || this.orderApi !== 'auto' || !v2RouteMissing(e)) throw e;
        this._v2 = false; // this host has no V2 orders — use the legacy shape from now on
      }
    }
    const body = { ticker, side, action, count: n, type: 'limit', client_order_id: cid, [side === 'yes' ? 'yes_price' : 'no_price']: Math.min(99, Math.max(1, Math.round(price * 100))) };
    if (tif === 'gtc') { body.time_in_force = 'good_till_canceled'; if (expiresAtS) body.expiration_ts = Math.floor(expiresAtS); } else body.time_in_force = 'immediate_or_cancel';
    if (postOnly) body.post_only = true;
    if (reduceOnly) body.reduce_only = true;
    let r;
    try { r = await this.request('POST', '/portfolio/orders', { body, auth: true, retries: 0 }); } catch (e) {
      // Kalshi answers the retired endpoint with 410 deprecated_v1_order_endpoint: the V2 path is the right one after all (a host that
      // wrongly looked "V2-less" must not be stuck on the legacy endpoint for the rest of the session)
      if (e instanceof KalshiError && e.status === 410 && this.orderApi === 'auto') this._v2 = undefined;
      throw e;
    }
    return normalizeLegacyOrder(r.order || r, cid);
  }
  /** back-compat shim: raw legacy-shaped body → normalised result */
  createOrder(o) {
    const side = o.side, price = (side === 'yes' ? o.yes_price : o.no_price) / 100;
    return this.placeOrder({ ticker: o.ticker, side, action: o.action || 'buy', count: o.count, price, tif: o.time_in_force === 'good_till_canceled' ? 'gtc' : 'ioc', postOnly: !!o.post_only, expiresAtS: o.expiration_ts, clientOrderId: o.client_order_id });
  }
  cancelOrder(id, ticker) {
    if (this.orderApi !== 'legacy' && this._v2 !== false) return this.request('DELETE', `/portfolio/events/orders/${encodeURIComponent(id)}`, { params: ticker ? { market_ticker: ticker } : undefined, auth: true, retries: 0 });
    return this.request('DELETE', `/portfolio/orders/${encodeURIComponent(id)}`, { auth: true, retries: 0 });
  }
}

/**
 * Does this error from POST /portfolio/events/orders mean "this host has no such route" (→ legacy endpoint), as opposed to a real answer from
 * the V2 exchange? A V2 404 usually IS a real answer (`market_not_found`, `order_group_not_found`, `insufficient_shard_balance`, `not_found`):
 * treating it as a missing route would send every later order to the retired legacy endpoint. Only a 405/501, or a 404 that carries no
 * Kalshi error code at all (a bare gateway/route 404), counts as "missing".
 */
export function v2RouteMissing(e) {
  if (e?.status === 405 || e?.status === 501) return true;
  if (e?.status === 404) return !e.code;
  return false;
}

export const newClientId = () => CID_PREFIX + (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

/**
 * Valid prices on a market form a grid (Market.price_ranges = [{start,end,step}] in dollars). Snap to it without ever
 * moving the price in the direction that would cost us money: 'down' for bids, 'up' for asks. Cent grid if unknown.
 */
export function snapPrice(p, ranges, dir = 'nearest') {
  const EPS = 1e-9;
  let step = 0.01, start = 0;
  if (Array.isArray(ranges) && ranges.length) {
    const r = ranges.find((x) => p >= num(x.start) - EPS && p <= num(x.end) + EPS) || ranges[0];
    if (isNum(num(r.step)) && num(r.step) > 0) { step = num(r.step); start = num(r.start, 0) || 0; }
  }
  const k = (p - start) / step;
  const f = dir === 'down' ? Math.floor(k + EPS) : dir === 'up' ? Math.ceil(k - EPS) : Math.round(k);
  const out = start + f * step;
  return Math.min(0.99, Math.max(0.01, +out.toFixed(4)));
}

/** V2 create response → normalised. average_fill_price is quoted from the YES side, so a NO fill converts. */
export function normalizeV2Order(r, { side, yesPx, cid }) {
  const filled = num(r.fill_count, 0), remaining = num(r.remaining_count, 0);
  const avgYes = num(r.average_fill_price, NaN);
  const avgPrice = isNum(avgYes) ? (side === 'yes' ? avgYes : 1 - avgYes) : null;
  const feePer = num(r.average_fee_paid, NaN);
  return { orderId: r.order_id, clientOrderId: r.client_order_id || cid, filled, remaining, avgPrice, fee: isNum(feePer) ? feePer * filled : (filled > 0 ? null : 0), raw: r, api: 'v2', limitYes: yesPx };
}
export function normalizeLegacyOrder(o, cid) {
  const f = parseFill(o);
  return { orderId: o.order_id, clientOrderId: o.client_order_id || cid, filled: f.count, remaining: num(o.remaining_count_fp, num(o.remaining_count, 0)), avgPrice: f.count ? f.cost / f.count : null, fee: f.fees, raw: o, api: 'legacy', status: o.status };
}
/** fill count / cost / fees from a GET-order object (authoritative; works for both sides) */
export function parseFill(o) {
  if (!o) return { count: 0, cost: 0, fees: 0 };
  const count = num(o.fill_count_fp, num(o.fill_count, 0));
  const cost = num(o.taker_fill_cost_dollars, num(o.taker_fill_cost, 0) / 100) + num(o.maker_fill_cost_dollars, num(o.maker_fill_cost, 0) / 100);
  const fees = num(o.taker_fees_dollars, num(o.taker_fees, 0) / 100) + num(o.maker_fees_dollars, num(o.maker_fees, 0) / 100);
  return { count, cost, fees };
}

/**
 * Sum a list of fill records (GET /portfolio/fills) into the count, cost and fees on ONE side of the market. A fill carries the YES and the
 * NO price, and buying or selling the side we hold trades at that side's own price, so cost = Σ count × (yes|no)_price_dollars.
 * `incomplete` is true if any fill could not be priced — callers then fall back to the order-creation response.
 */
export function aggregateFills(rows, side) {
  let count = 0, cost = 0, fees = 0, incomplete = false;
  for (const r of rows || []) {
    const n = num(r.count_fp, num(r.count, 0));
    if (!(n > 0)) continue;
    let p = num(side === 'yes' ? r.yes_price_dollars : r.no_price_dollars, NaN);
    if (!isNum(p)) { const c = num(side === 'yes' ? r.yes_price : r.no_price, NaN); p = isNum(c) ? c / 100 : NaN; }
    if (!(p > 0 && p < 1)) { incomplete = true; continue; }
    count += n; cost += n * p; fees += num(r.fee_cost, 0);
  }
  return { count, cost, fees, avg: count > 0 ? cost / count : null, rows: (rows || []).length, incomplete };
}

/** GET /portfolio/balance `balance_breakdown` → Map shard → dollars (null when Kalshi does not send one) */
export function shardBalances(b) {
  if (!Array.isArray(b?.balance_breakdown) || !b.balance_breakdown.length) return null;
  const out = new Map();
  for (const r of b.balance_breakdown) {
    const i = num(r.exchange_index, NaN), usd = num(r.balance, NaN);
    if (isNum(i) && isNum(usd)) out.set(i, usd);
  }
  return out.size ? out : null;
}

/** /portfolio/positions → [{ ticker, side, count, exposure, fees, realized }]  (position_fp > 0 = YES, < 0 = NO) */
export function normalizePositions(resp) {
  const out = [];
  for (const p of resp?.market_positions || []) {
    const pos = num(p.position_fp, num(p.position, 0));
    if (!pos) continue;
    const side = p.side ? p.side : pos > 0 ? 'yes' : 'no';
    out.push({ ticker: p.ticker, side, count: Math.abs(pos), exposure: num(p.market_exposure_dollars, num(p.market_exposure, 0) / 100), fees: num(p.fees_paid_dollars, num(p.fees_paid, 0) / 100), realized: num(p.realized_pnl_dollars, num(p.realized_pnl, 0) / 100) });
  }
  return out;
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
  const eventTicker = String(m.event_ticker ?? '');
  const series = m.series_ticker || eventTicker.split('-')[0] || String(m.ticker ?? '').split('-')[0];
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
    priceRanges: Array.isArray(m.price_ranges) ? m.price_ranges.map((r) => ({ start: num(r.start), end: num(r.end), step: num(r.step) })) : null,
    result: m.result || '',
    exchangeIndex: Number.isInteger(num(m.exchange_index, NaN)) ? num(m.exchange_index) : null,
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
