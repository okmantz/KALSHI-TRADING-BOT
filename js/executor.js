// executor.js — order placement for paper and live modes, exits, settlement, resting-order upkeep.
// Live orders are only sent when ALL of these hold: mode=live, armed this session, kill switch off,
// signer present, model family passed the statistical gate (or the user placed the order manually),
// and the order is under the absolute dollar cap. Everything else is paper.

import { walkBook } from './kalshi.js';
import { feeDollars } from './fees.js';
import { rescaleArb } from './arb.js';
import { num, isNum } from './util.js';
import { buildWhy } from './explain.js';

const cents = (p) => Math.min(99, Math.max(1, Math.round(p * 100)));
const uuid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `kqe-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export function parseOrderFill(o) {
  if (!o) return { count: 0, cost: 0, fees: 0 };
  const count = num(o.fill_count, num(o.fill_count_fp, 0));
  const cost = num(o.taker_fill_cost_dollars, num(o.taker_fill_cost, 0) / 100) + num(o.maker_fill_cost_dollars, num(o.maker_fill_cost, 0) / 100);
  const fees = num(o.taker_fees_dollars, num(o.taker_fees, 0) / 100) + num(o.maker_fees_dollars, num(o.maker_fees, 0) / 100);
  return { count, cost, fees };
}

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
    const meta = { event: cand.event, category: cand.category, family: cand.family, title: cand.title, closeMs: cand.closeMs, p0: cand.pSide, ev0: cand.evCons, why: buildWhy(cand, { avg, fee, count }) };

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
    const body = {
      ticker: cand.ticker, side: cand.side, action: 'buy', count, type: 'limit', client_order_id: uuid(),
      [cand.side === 'yes' ? 'yes_price' : 'no_price']: style === 'maker' ? cents(cand.price) : cents(worst),
    };
    if (style === 'maker') Object.assign(body, { post_only: true, time_in_force: 'good_till_canceled', expiration_ts: Math.floor(Date.now() / 1000) + 300 });
    else body.time_in_force = 'immediate_or_cancel';
    try {
      const r = await client.createOrder(body);
      const o = r.order || r;
      const f = parseOrderFill(o);
      this.orderLog.push({ ts: Date.now(), body, status: o.status, fill: f, id: o.order_id });
      if (f.count > 0) {
        this.ledger.buy({ ticker: cand.ticker, side: cand.side, count: f.count, price: f.cost / f.count, fee: f.fees, meta, ts: this.now() });
        this.log('trade', `LIVE BUY ${cand.side.toUpperCase()} ${f.count}/${count} ${cand.ticker} @ ${((f.cost / f.count) * 100).toFixed(1)}¢`);
      }
      if (o.status === 'resting') this.liveResting.set(o.order_id, { cand, filled: f.count, meta });
      return { ok: true, live: true, order: o, count: f.count };
    } catch (e) {
      return this._fail(`exchange error: ${e.message}`);
    }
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
    const client = this.getClient();
    const done = [];
    for (const l of arb.legs) {
      try {
        const r = await client.createOrder({ ticker: l.ticker, side: l.side, action: 'buy', count: arb.n, type: 'limit', time_in_force: 'immediate_or_cancel', client_order_id: uuid(), [l.side === 'yes' ? 'yes_price' : 'no_price']: cents(Math.min(0.99, l.price + 0.01)) });
        const f = parseOrderFill(r.order || r);
        if (f.count < arb.n) { this.log('error', `ARB leg ${l.ticker} filled ${f.count}/${arb.n} — basket is now PARTIAL, review positions`); if (f.count) this.ledger.buy({ ticker: l.ticker, side: l.side, count: f.count, price: f.cost / f.count, fee: f.fees, meta: meta(l) }); return { ok: false, reason: 'partial basket', done }; }
        this.ledger.buy({ ticker: l.ticker, side: l.side, count: f.count, price: f.cost / f.count, fee: f.fees, meta: meta(l) });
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
        const f = parseOrderFill(o);
        if (f.count > st.filled) {
          const d = f.count - st.filled;
          this.ledger.buy({ ticker: st.cand.ticker, side: st.cand.side, count: d, price: f.cost / f.count, fee: f.fees * (d / f.count), meta: st.meta });
          st.filled = f.count;
        }
        if (o.status !== 'resting') this.liveResting.delete(id);
      } catch { /* retry next cycle */ }
    }
  }

  /** sell positions the market now overpays relative to our (lower-bound) fair value */
  async manageExits(marketsByTicker, predByTicker) {
    const s = this.getSettings();
    const live = s.mode === 'live';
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
      if (!live) {
        this.ledger.sell({ ticker: p.ticker, side: p.side, count: p.count, price: exitPx, fee, reason: 'exit:overpriced', ts: this.now() });
        this.log('trade', `PAPER SELL ${p.side.toUpperCase()} ${p.ticker} @ ${(exitPx * 100).toFixed(0)}¢ (fair ${(pSide * 100).toFixed(0)}¢)`);
      } else if (s.liveArmed && !this.risk.kill.on) {
        try {
          const r = await this.getClient().createOrder({ ticker: p.ticker, side: p.side, action: 'sell', count: p.count, type: 'limit', time_in_force: 'immediate_or_cancel', client_order_id: uuid(), [p.side === 'yes' ? 'yes_price' : 'no_price']: cents(exitPx) });
          const o = r.order || r;
          const f = parseOrderFill(o);
          if (f.count > 0) this.ledger.sell({ ticker: p.ticker, side: p.side, count: f.count, price: f.cost / f.count, fee: f.fees, reason: 'exit:overpriced', ts: this.now() });
        } catch (e) { this.log('warn', `exit failed ${p.ticker}: ${e.message}`); }
      }
    }
  }

  settleFromMarkets(markets) {
    for (const m of markets) {
      if ((m.result === 'yes' || m.result === 'no') && (this.ledger.positions.has(`${m.ticker}|yes`) || this.ledger.positions.has(`${m.ticker}|no`))) {
        for (const c of this.ledger.settle(m.ticker, m.result, this.now())) this.log('trade', `SETTLED ${c.ticker} ${c.side.toUpperCase()} → ${c.reason} pnl ${c.pnl >= 0 ? '+' : ''}$${c.pnl.toFixed(2)}`);
      }
    }
  }

  async syncLive() {
    const c = this.getClient();
    if (!c.signer) return null;
    const b = await c.balance();
    const bal = num(b.balance_dollars, num(b.balance, 0) / 100);
    this.ledger.cash = bal;
    return { balance: bal, portfolioValue: num(b.portfolio_value, 0) / 100 };
  }
}
