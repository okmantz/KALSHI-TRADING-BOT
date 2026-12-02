// executor.js — order placement for paper and live modes, exits, settlement, resting-order upkeep.
// Live orders are only sent when ALL of these hold: mode=live, armed this session, kill switch off,
// signer present, model family passed the statistical gate (or the user placed the order manually),
// and the order is under the absolute dollar cap. Everything else is paper.

import { walkBook, parseFill } from './kalshi.js';
import { feeDollars } from './fees.js';
import { rescaleArb } from './arb.js';
import { num, isNum } from './util.js';
import { buildWhy } from './explain.js';

const uuid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `kqe-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export const parseOrderFill = parseFill; // kept for older callers

export class Executor {
  constructor({ getClient, ledger, risk, getSettings, getFeeMeta, log = () => {}, getMarkets, now = () => Date.now() }) {
    this.now = now;
    this.getClient = getClient;
    this.ledger = ledger;
    this.risk = risk;
    this.getSettings = getSettings;
    this.getFeeMeta = getFeeMeta;
    this.log = log;
    this.getMarkets = getMarkets || (() => new Map());
    this.liveResting = new Map(); // order_id -> {cand, filled}
    this.orderLog = [];
    this.deployed = { day: '', usd: 0 }; // dollars sent to the exchange today (unattended-safety cap)
    this._ex = null;
    this.lastReconcile = null;
  }

  snapshot() { return this.ledger.snapshot(this.getMarkets()); }
  _fail(reason, extra = {}) { this.log('warn', `order rejected: ${reason}`); return { ok: false, reason, ...extra }; }

  async submit(cand, { manual = false, gatePass = true } = {}) {
    const s = this.getSettings();
    const live = s.mode === 'live';
    const snap = this.snapshot();
    const sys = this.risk.checkSystem(snap);
    if (!sys.ok) return this._fail(sys.reason);
    if (live) {
      if (!s.liveArmed) return this._fail('live trading is not armed');
      if (!this.getClient().signer) return this._fail('no API key loaded');
      if (!manual && s.edge.requireGate && !gatePass) return this._fail(`${cand.family} model has not passed the statistical gate`);
      const gate = await this.liveGate();
      if (!gate.ok) return this._fail(gate.reason);
    }
    const client = this.getClient();
    let count = cand.count;
    if (!(count > 0)) return this._fail('size is zero');
    let ob = null;
    try { ob = await client.orderbook(cand.ticker, 25); } catch (e) { if (live) return this._fail('could not read order book: ' + e.message); }

    const style = s.exec.style;
    let avg = cand.price, worst = cand.price;
    if (ob && style === 'taker') {
      const w = walkBook(ob, cand.side, count);
      if (w.filled <= 0) return this._fail('no liquidity at execution time');
      count = w.filled; avg = w.avg; worst = w.worst;
    }
    const role = style === 'maker' ? 'maker' : 'taker';
    const feeMeta = this.getFeeMeta(cand.series);
    const fee = feeDollars({ price: avg, count, role, ...feeMeta });
    const evNow = cand.lcb - (avg + fee / count);
    if (evNow < s.edge.minEdge * 0.75) return this._fail(`edge decayed at execution (${(evNow * 100).toFixed(1)}¢)`, { evNow });
    const notional = count * avg + fee;
    if (live && notional > s.risk.maxOrderUsd + 1e-9) return this._fail(`order $${notional.toFixed(2)} exceeds absolute cap $${s.risk.maxOrderUsd}`);
    const meta = { event: cand.event, category: cand.category, family: cand.family, cluster: cand.cluster, title: cand.title, closeMs: cand.closeMs, p0: cand.pSide, ev0: cand.evCons, c0: isNum(cand.price) ? cand.price + (cand.fee1 || 0) : undefined, q0: cand.q, sub0: cand.sub, why: buildWhy(cand, { avg, fee, count }) };

    if (!live) {
      if (style === 'maker') {
        this.ledger.resting.push({ id: uuid(), ticker: cand.ticker, side: cand.side, count, price: cand.price, ts: this.now(), ttl: 300_000, meta, series: cand.series });
        this.log('info', `PAPER maker order resting: ${cand.side.toUpperCase()} ${count} ${cand.ticker} @ ${(cand.price * 100).toFixed(0)}¢`);
        return { ok: true, resting: true, count, price: cand.price };
      }
      this.ledger.buy({ ticker: cand.ticker, side: cand.side, count, price: avg, fee, meta, ts: this.now() });
      this.log('trade', `PAPER BUY ${cand.side.toUpperCase()} ${count} ${cand.ticker} @ ${(avg * 100).toFixed(1)}¢ fee $${fee.toFixed(2)} (edge ${(evNow * 100).toFixed(1)}¢)`);
      return { ok: true, count, price: avg, fee };
    }

    // ---- live ----
    const dep = this._deployCheck(notional, snap, s);
    if (!dep.ok) return this._fail(dep.reason);
    const maker = style === 'maker';
    try {
      const { res, f } = await this._placeLive({
        ticker: cand.ticker, side: cand.side, action: 'buy', count, price: maker ? cand.price : worst,
        tif: maker ? 'gtc' : 'ioc', postOnly: maker, expiresAtS: maker ? Math.floor(Date.now() / 1000) + 300 : null, ranges: this.getMarkets().get(cand.ticker)?.priceRanges,
      });
      this._deployAdd(f.count ? f.cost + f.fees : maker ? count * cand.price : 0);
      if (f.count > 0) {
        this.ledger.buy({ ticker: cand.ticker, side: cand.side, count: f.count, price: f.cost / f.count, fee: f.fees, meta, ts: this.now() });
        this.log('trade', `LIVE BUY ${cand.side.toUpperCase()} ${f.count}/${count} ${cand.ticker} @ ${((f.cost / f.count) * 100).toFixed(1)}¢ fee $${f.fees.toFixed(2)}`);
      } else if (!maker) this.log('info', `LIVE order for ${cand.ticker} did not fill (price moved) — nothing was bought`);
      if (maker && res.remaining > 0 && res.orderId) { this.liveResting.set(res.orderId, { cand, filled: f.count, meta, ticker: cand.ticker }); this.log('info', `LIVE maker order resting: ${cand.side.toUpperCase()} ${count} ${cand.ticker} @ ${(cand.price * 100).toFixed(0)}¢`); }
      return { ok: true, live: true, order: res.raw, count: f.count, resting: maker && res.remaining > 0 };
    } catch (e) {
      return this._fail(`exchange error: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------ live plumbing
  /** one place that talks to the exchange. Returns { res, f } where f = authoritative fills { count, cost, fees } */
  async _placeLive(o) {
    const client = this.getClient();
    let res;
    try { res = await client.placeOrder(o); } catch (e) {
      // A timeout / 5xx means we do NOT know whether the order exists — never guess; re-read the account.
      if (!(e.status > 0 && e.status < 500)) {
        this.log('warn', `order outcome unknown (${e.message}) — re-reading your Kalshi account before doing anything else`);
        await this.reconcileLive().catch((er) => this.log('warn', 'reconcile failed: ' + er.message));
      }
      throw e;
    }
    let f = { count: res.filled, cost: res.filled * (isNum(res.avgPrice) ? res.avgPrice : o.price), fees: res.fee || 0 };
    if (res.filled > 0 && res.orderId) {
      try { const g = parseFill(await client.order(res.orderId)); if (g.count > 0 && g.cost / g.count > 0 && g.cost / g.count < 1) f = g; } catch { /* use the create response */ }
    }
    if (f.count > 0 && !(f.cost / f.count > 0 && f.cost / f.count < 1)) f = { count: f.count, cost: f.count * o.price, fees: f.fees }; // implausible price → fall back to our limit (conservative)
    this.orderLog.push({ ts: Date.now(), body: { ticker: o.ticker, side: o.side, action: o.action, count: o.count, price: o.price }, status: res.remaining > 0 && o.tif === 'gtc' ? 'resting' : 'done', fill: f, id: res.orderId, api: res.api });
    if (this.orderLog.length > 300) this.orderLog.shift();
    return { res, f };
  }

  /** exchange open? clock sane? — checked (cached) before every live order */
  async liveGate() {
    const t = this.now();
    const c = this.getClient();
    if (Math.abs(c.skewMs ?? 0) > 25_000) return { ok: false, reason: `this computer's clock is ${Math.round(Math.abs(c.skewMs) / 1000)}s off — Kalshi rejects signatures more than 30s out; fix the clock` };
    if (this._ex && t - this._ex.t < 30_000) return this._ex.v;
    let v = { ok: true };
    try {
      const r = await c.exchangeStatus();
      if (r && (r.exchange_active === false || r.trading_active === false)) v = { ok: false, reason: `Kalshi trading is paused right now${r.exchange_estimated_resume_time ? ' (expected back ~' + r.exchange_estimated_resume_time + ')' : ''}` };
    } catch { /* status unreachable → let the order itself decide */ }
    this._ex = { t, v };
    return v;
  }

  _deployCheck(notional, snap, s) {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.deployed.day !== day) this.deployed = { day, usd: 0 };
    const cap = (s.risk.maxDailyDeployPct ?? 1) * Math.max(snap.dayStart || snap.equity, 0);
    if (this.deployed.usd + notional > cap + 1e-9) return { ok: false, reason: `daily deployment limit reached ($${this.deployed.usd.toFixed(0)} of $${cap.toFixed(0)} sent today)` };
    return { ok: true };
  }
  _deployAdd(usd) { this.deployed.usd += usd; }

  /**
   * Make our books match Kalshi's: cash from the balance, positions from /portfolio/positions.
   * Positions we do not know about (opened by hand, or by a previous run) are adopted and held to settlement.
   */
  async reconcileLive() {
    const c = this.getClient();
    if (!c.signer) return null;
    const [b, pos] = await Promise.all([c.balance(), c.positionsAll()]);
    const cash = num(b.balance_dollars, num(b.balance, 0) / 100);
    const L = this.ledger;
    const out = { cash, portfolioValue: num(b.portfolio_value, 0) / 100, adopted: [], adjusted: [], dropped: [], at: this.now() };
    const markets = this.getMarkets();
    const seen = new Set();
    for (const p of pos) {
      const key = `${p.ticker}|${p.side}`;
      seen.add(key);
      const mine = L.positions.get(key);
      if (!mine) {
        const m = markets.get(p.ticker);
        L.positions.set(key, {
          ticker: p.ticker, side: p.side, count: p.count, cost: p.exposure, fees: p.fees, openedAt: this.now(), event: m?.event || p.ticker.split('-').slice(0, 2).join('-'), category: m?.cls?.category || 'Other',
          family: m?.cls?.family || 'other', title: m?.title || p.ticker, closeMs: m?.closeMs ?? null, mode: 'live', adopted: true,
          why: { headline: 'Found on your Kalshi account', text: 'This position was already on your account (opened by hand or by an earlier run). The bot holds it to settlement and counts it in risk limits.', features: {}, family: 'other' },
        });
        out.adopted.push(key);
      } else if (Math.abs(mine.count - p.count) > 1e-6) {
        const k = mine.count > 0 ? p.count / mine.count : 1;
        mine.cost *= k; mine.fees *= k; mine.count = p.count;
        out.adjusted.push(key);
      }
    }
    for (const [key, mine] of [...L.positions]) {
      if (seen.has(key)) continue;
      const m = markets.get(mine.ticker);
      if (m && (m.result === 'yes' || m.result === 'no')) continue; // settlement bookkeeping handles it
      L.positions.delete(key); out.dropped.push(key);
    }
    L.cash = cash;
    this.lastReconcile = out;
    if (out.adopted.length || out.adjusted.length || out.dropped.length) this.log('warn', `reconciled with Kalshi: ${out.adopted.length} adopted, ${out.adjusted.length} resized, ${out.dropped.length} no longer held`);
    return out;
  }

  /** close a live position now (IOC sell at the bid, reduce-only so it can never flip us into the other side) */
  async closeLive(ticker, side, { reason = 'manual-close' } = {}) {
    const p = this.ledger.positions.get(`${ticker}|${side}`);
    const m = this.getMarkets().get(ticker);
    if (!p || !m) return this._fail('position/market not found');
    const bid = side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
    if (!isNum(bid) || bid <= 0.01) return this._fail('no bid to sell into');
    const s = this.getSettings();
    if (!s.liveArmed) return this._fail('live trading is not armed');
    const gate = await this.liveGate();
    if (!gate.ok) return this._fail(gate.reason);
    try {
      const { f } = await this._placeLive({ ticker, side, action: 'sell', count: p.count, price: Math.max(0.01, bid - 0.01), tif: 'ioc', reduceOnly: true, ranges: m.priceRanges });
      if (f.count > 0) { this.ledger.sell({ ticker, side, count: f.count, price: f.cost / f.count, fee: f.fees, reason, ts: this.now() }); this.log('trade', `LIVE SELL ${side.toUpperCase()} ${f.count} ${ticker} @ ${((f.cost / f.count) * 100).toFixed(0)}¢`); }
      return { ok: f.count > 0, count: f.count, reason: f.count ? '' : 'no fill (the bid moved)' };
    } catch (e) { return this._fail(`exchange error: ${e.message}`); }
  }

  async submitArb(arb) {
    const s = this.getSettings();
    const live = s.mode === 'live';
    const snap = this.snapshot();
    const sys = this.risk.checkSystem(snap);
    if (!sys.ok) return this._fail(sys.reason);
    const basket = `bk-${arb.event}-${this.now().toString(36)}`;
    const meta = (l) => ({ event: arb.event, category: 'Arbitrage', family: 'arb', title: `${arb.kind} ${l.ticker}`, p0: null, ev0: arb.profit / arb.n, basket, closeMs: l.closeMs, why: buildWhy({ family: 'arb', side: l.side, price: l.price, note: `Basket of ${arb.legs.length} related markets (${arb.kind}); together they pay at least ${arb.n} contracts' worth for less than they cost — expected profit $${arb.profit.toFixed(2)} after fees.`, evPoint: arb.profit / arb.n, evCons: arb.profit / arb.n }) });
    // baskets are hedged but still tie up capital: respect cash, total-exposure and open-position limits (shrinking the basket if needed)
    const r = s.risk;
    if (snap.openCount + arb.legs.length > r.maxOpenPositions) return this._fail('max open positions');
    if (arb.legs.some((l) => this.ledger.positions.has(`${l.ticker}|yes`) || this.ledger.positions.has(`${l.ticker}|no`))) return this._fail('already holding one of this basket\'s markets');
    const room = Math.min(snap.cash, r.maxTotalPct * Math.max(snap.equity, 0) - snap.exposure.total);
    if (arb.cost + arb.fees > room) {
      const small = rescaleArb(arb, room);
      if (!small) return this._fail('exposure/cash limits leave no room for this basket');
      arb = small;
    }
    if (!live) {
      for (const l of arb.legs) {
        const fee = feeDollars({ price: l.price, count: arb.n, ...l.feeMeta });
        this.ledger.buy({ ticker: l.ticker, side: l.side, count: arb.n, price: l.price, fee, meta: meta(l), ts: this.now() });
      }
      this.log('trade', `PAPER ARB ${arb.kind} ${arb.event} ×${arb.n}: expected +$${arb.profit.toFixed(2)}`);
      return { ok: true, n: arb.n, profit: arb.profit };
    }
    if (!s.exec.allowMultiLeg) return this._fail('multi-leg live execution disabled in Settings');
    if (!s.liveArmed) return this._fail('live trading is not armed');
    if (arb.cost + arb.fees > s.risk.maxOrderUsd * arb.legs.length) return this._fail('basket exceeds the absolute order cap');
    const gate = await this.liveGate();
    if (!gate.ok) return this._fail(gate.reason);
    const dep = this._deployCheck(arb.cost + arb.fees, snap, s);
    if (!dep.ok) return this._fail(dep.reason);
    const done = [];
    const markets = this.getMarkets();
    // thinnest leg first: if the hardest leg will not fill we find out before committing to the easy ones
    const order = [...arb.legs].sort((x, y) => (x.size ?? 0) - (y.size ?? 0));
    for (const l of order) {
      try {
        const { f } = await this._placeLive({ ticker: l.ticker, side: l.side, action: 'buy', count: arb.n, price: Math.min(0.99, l.price + 0.01), tif: 'ioc', ranges: markets.get(l.ticker)?.priceRanges });
        this._deployAdd(f.cost + f.fees);
        if (f.count > 0) this.ledger.buy({ ticker: l.ticker, side: l.side, count: f.count, price: f.cost / f.count, fee: f.fees, meta: meta(l) });
        if (f.count < arb.n) { this.log('error', `ARB leg ${l.ticker} filled ${f.count}/${arb.n} — basket is now PARTIAL, review positions`); return { ok: false, reason: 'partial basket', done }; }
        done.push(l.ticker);
      } catch (e) { this.log('error', `ARB leg failed: ${e.message}`); return { ok: false, reason: e.message, done }; }
    }
    return { ok: true, done };
  }

  /** resting paper makers fill only if the market later trades through our price (conservative) */
  tickResting(marketsByTicker) {
    const keep = [];
    const now = this.now();
    for (const o of this.ledger.resting) {
      const m = marketsByTicker.get(o.ticker);
      const ask = m ? (o.side === 'yes' ? m.ask : isNum(m.bid) ? 1 - m.bid : null) : null;
      if (isNum(ask) && ask <= o.price + 1e-9) {
        const fee = feeDollars({ price: o.price, count: o.count, role: 'maker', ...this.getFeeMeta(o.series) });
        this.ledger.buy({ ticker: o.ticker, side: o.side, count: o.count, price: o.price, fee, meta: o.meta, ts: now });
        this.log('trade', `PAPER maker filled ${o.side.toUpperCase()} ${o.count} ${o.ticker} @ ${(o.price * 100).toFixed(0)}¢`);
      } else if (now - o.ts < o.ttl) keep.push(o);
    }
    this.ledger.resting = keep;
  }

  async pollLiveResting() {
    if (!this.liveResting.size) return;
    const client = this.getClient();
    for (const [id, st] of [...this.liveResting]) {
      try {
        const o = await client.order(id);
        const f = parseFill(o);
        if (f.count > st.filled) {
          const d = f.count - st.filled;
          this.ledger.buy({ ticker: st.cand.ticker, side: st.cand.side, count: d, price: f.cost / f.count, fee: f.fees * (d / f.count), meta: st.meta });
          this.log('trade', `LIVE maker filled ${st.cand.side.toUpperCase()} ${d} ${st.cand.ticker}`);
          st.filled = f.count;
        }
        if (o.status !== 'resting') this.liveResting.delete(id);
      } catch (e) { if (e.status === 404) this.liveResting.delete(id); /* else retry next cycle */ }
    }
  }

  /** cancel every resting live order (used by the kill switch and Stop-and-flatten) */
  async cancelAllLive() {
    const client = this.getClient();
    let n = 0;
    for (const [id, st] of [...this.liveResting]) {
      try { await client.cancelOrder(id, st.ticker); n++; } catch (e) { if (e.status !== 404) this.log('warn', `cancel ${id} failed: ${e.message}`); }
      this.liveResting.delete(id);
    }
    if (n) this.log('warn', `cancelled ${n} resting live order(s)`);
    return n;
  }

  /** sell positions the market now overpays relative to our (lower-bound) fair value */
  async manageExits(marketsByTicker, predByTicker) {
    const s = this.getSettings();
    for (const p of [...this.ledger.positions.values()]) {
      const m = marketsByTicker.get(p.ticker), pr = predByTicker.get(p.ticker);
      if (!m || !pr) continue;
      if (p.basket) continue; // never break up a hedged basket — its legs only make sense together
      if (this.now() - (p.openedAt || 0) < (s.exec.minHoldSec ?? 0) * 1000) continue; // let a fresh position breathe — quote jitter is not information
      const exitPx = p.side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
      if (!isNum(exitPx) || exitPx <= 0.02) continue;
      const pSide = p.side === 'yes' ? pr.p : 1 - pr.p;
      const fee = feeDollars({ price: exitPx, count: p.count, ...this.getFeeMeta(m.series) });
      if (exitPx - fee / p.count < pSide + s.exec.exitMargin) continue;
      await this.exitPosition(p, m, 'exit:overpriced', pSide);
    }
  }

  /** sell a whole position at the bid (paper: simulated fill; live: reduce-only IOC). Returns true if it sold. */
  async exitPosition(p, m, reason = 'exit', fair = null) {
    const s = this.getSettings();
    const exitPx = p.side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null;
    if (!isNum(exitPx) || exitPx <= 0.02) return false;
    if (s.mode !== 'live') {
      const fee = feeDollars({ price: exitPx, count: p.count, ...this.getFeeMeta(m.series) });
      this.ledger.sell({ ticker: p.ticker, side: p.side, count: p.count, price: exitPx, fee, reason, ts: this.now() });
      this.log('trade', `PAPER SELL ${p.side.toUpperCase()} ${p.ticker} @ ${(exitPx * 100).toFixed(0)}¢${isNum(fair) ? ` (fair ${(fair * 100).toFixed(0)}¢)` : ` (${reason.replace('exit:', '')})`}`);
      return true;
    }
    if (s.liveArmed && !this.risk.kill.on) { const r = await this.closeLive(p.ticker, p.side, { reason }); return !!r.ok; }
    return false;
  }

  settleFromMarkets(markets) {
    for (const m of markets) {
      if ((m.result === 'yes' || m.result === 'no') && (this.ledger.positions.has(`${m.ticker}|yes`) || this.ledger.positions.has(`${m.ticker}|no`))) {
        for (const c of this.ledger.settle(m.ticker, m.result, this.now())) this.log('trade', `SETTLED ${c.ticker} ${c.side.toUpperCase()} → ${c.reason} pnl ${c.pnl >= 0 ? '+' : ''}$${c.pnl.toFixed(2)}`);
      }
    }
  }

  /** back-compat: balance + positions from Kalshi */
  async syncLive() {
    const r = await this.reconcileLive();
    return r ? { balance: r.cash, portfolioValue: r.portfolioValue } : null;
  }
}
