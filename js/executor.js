// executor.js — order placement for paper and live modes, exits, settlement, resting-order upkeep.
// Live orders are only sent when ALL of these hold: mode=live, armed this session, kill switch off,
// signer present, model family passed the statistical gate (or the user placed the order manually),
// and the order is under the absolute dollar cap. Everything else is paper.

import { walkBook, parseFill, CID_PREFIX, shardBalances, KalshiError } from './kalshi.js';
import { normalizeMarket } from './kalshi.js';
import { feeDollars } from './fees.js';
import { rescaleArb } from './arb.js';
import { num, isNum, sleep } from './util.js';
import { buildWhy } from './explain.js';
import { isOutside } from './portfolio.js';

/** an estimate older than this is too old to justify selling a position */
const STALE_EXIT_MS = 15 * 60_000;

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
    this._reconciled = false; // true after the first successful account read (drift is only meaningful from then on)
    this.cashDrift = null; // { at, drift } — what Kalshi's balance differed from the bot's own books by at the last reconcile
    this.audit = { orders: 0, fromFills: 0, mismatches: 0, modelFee: 0, actualFee: 0, slippageUsd: 0, _warnedAt: 0 }; // execution-quality ledger (see _audit)
    this.flowRetryMs = 1500;
    this.shardPollMs = 1200; // Get Balance allows about one call a second on a basic key
    this.opHalt = null; // { until, reason } while the books and the exchange disagree (see reconcileLive)
    this.journal = []; // every order attempt, filled or not, newest last (the engine saves it): what was tried, what Kalshi said, what it cost
    this.onJournal = null; // (entry) => void
  }

  snapshot() { return this.ledger.snapshot(this.getMarkets()); }
  _fail(reason, extra = {}) { this.log('warn', `order rejected: ${reason}`); return { ok: false, reason, ...extra }; }

  /**
   * opts.probation: a real order from a family that has not passed the statistical gate yet — allowed only because the owner left
   *   "learn with small real bets" on; capped at risk.probationMaxUsd. It still needs the full conservative edge like any other bet.
   */
  async submit(cand, opts = {}) {
    let r;
    try { r = await this._submit(cand, opts); } catch (e) { r = { ok: false, reason: 'unexpected error: ' + (e?.message || e) }; this.log('error', `order for ${cand?.ticker} failed unexpectedly: ${e?.message || e}`); }
    this._record(cand, opts, r);
    return r;
  }

  /** one line in the order journal per attempt — including the ones that were refused, so "why did nothing happen?" always has an answer */
  _record(cand, opts, r) {
    const s = this.getSettings();
    const e = {
      ts: this.now(), mode: s.mode === 'live' ? 'live' : 'paper', ticker: cand?.ticker, title: cand?.title || '', family: cand?.family, category: cand?.category, side: cand?.side,
      wantCount: cand?.count, wantPrice: cand?.price, edgeCents: Number.isFinite(cand?.evCons) ? +(cand.evCons * 100).toFixed(2) : null,
      kind: opts.tick ? 'tick floor' : opts.activity ? 'activity' : opts.explore ? 'exploration' : opts.probation ? 'learning' : opts.manual ? 'manual' : 'bot',
      outcome: r.ok ? (r.resting ? 'resting' : r.count > 0 ? 'filled' : 'not filled') : 'refused', reason: r.ok ? '' : r.reason || '', count: r.ok ? r.count ?? 0 : 0, price: r.ok && Number.isFinite(r.price) ? r.price : null, fee: r.ok && Number.isFinite(r.fee) ? r.fee : null,
    };
    this.journal.push(e);
    if (this.journal.length > 1500) this.journal.splice(0, this.journal.length - 1500);
    try { this.onJournal?.(e); } catch { /* best effort */ }
  }

  async _submit(cand, { manual = false, gatePass = true, probation = false, explore = false, activity = false, tick = false, minEv = null, capUsd = null } = {}) {
    const small = explore || activity || tick; // capped bets with their own rules: exploration (finding out), the activity floor (staying active), tick-floor bets — see engine.exploreBets / activityBets / tickFloorBets
    const s = this.getSettings();
    const live = s.mode === 'live';
    const snap = this.snapshot();
    const sys = this.risk.checkSystem(snap, this.now());
    if (!sys.ok) return this._fail(sys.reason);
    if (live) {
      if (!s.liveArmed) return this._fail('live trading is not armed');
      if (!this.getClient().signer) return this._fail('no API key loaded');
      if (this.opHalt && this.opHalt.until > this.now()) return this._fail(this.opHalt.reason);
      if (!manual && !probation && !small && s.edge.requireGate && !gatePass) return this._fail(`${cand.family} model has not passed the statistical gate`);
      const gate = await this.liveGate();
      if (!gate.ok) return this._fail(gate.reason);
    }
    const client = this.getClient();
    let count = cand.count;
    if (!(count > 0)) return this._fail('size is zero');
    // a resting order is not a position yet, so no size limit sees it: never stack a second one on the same market
    if (!tick && s.exec.style === 'maker' && (live ? [...this.liveResting.values()] : this.ledger.resting).some((o) => o.ticker === cand.ticker)) return this._fail('an order is already waiting on this market');
    let ob = null;
    try { ob = await client.orderbook(cand.ticker, 25); } catch (e) { if (live) return this._fail('could not read order book: ' + e.message); }

    const style = tick ? 'taker' : s.exec.style; // a tick-floor order buys at 99¢ against the 1¢ bid; a post-only order there would cross and be refused
    let avg = cand.price, worst = cand.price;
    if (ob && style === 'taker') {
      const w = walkBook(ob, cand.side, count);
      if (w.filled <= 0) return this._fail('no liquidity at execution time');
      count = w.filled; avg = w.avg; worst = w.worst;
    }
    if (tick && Math.abs(avg - cand.price) > 1e-6) return this._fail(`the 1¢ floor moved before the order (it would fill at ${(avg * 100).toFixed(1)}¢, not ${(cand.price * 100).toFixed(0)}¢)`);
    const role = style === 'maker' ? 'maker' : 'taker';
    const feeMeta = this.getFeeMeta(cand.series);
    let fee = feeDollars({ price: avg, count, role, ...feeMeta });
    // exploration bets are judged with the looser probe margin they were chosen with (cand.lcbProbe); activity-floor bets by their point estimate
    // (win chance − price − fee, a bounded cost by design); everything else with the full confidence bound
    const evNow = ((activity || tick) && Number.isFinite(cand.pSide) ? cand.pSide : explore && Number.isFinite(cand.lcbProbe) ? cand.lcbProbe : cand.lcb) - (avg + fee / count);
    // exploration allows half a cent of price movement; an activity bet's allowed expected loss is the owner's setting, with nothing on top
    if (small && minEv !== null) { if (evNow < minEv - (activity || tick ? 1e-9 : 0.005)) return this._fail(`edge decayed at execution (${(evNow * 100).toFixed(1)}¢)`, { evNow }); }
    else { const bar = explore ? (s.edge.exploreMinEdge ?? 0.01) : s.edge.minEdge; if (evNow < bar * 0.75) return this._fail(`edge decayed at execution (${(evNow * 100).toFixed(1)}¢)`, { evNow }); }
    const cap = small ? (capUsd ?? (activity ? s.edge.floorUsd : tick ? 0 : s.edge.exploreUsd) ?? 1.5) : (s.risk.probationMaxUsd ?? 2);
    if ((live && probation || small) && count * avg + fee > cap + 1e-9) {
      count = Math.floor(cap / (avg + fee / count));
      if (!(count > 0)) return this._fail(`${tick ? 'tick-floor' : activity ? 'activity' : explore ? 'exploration' : 'learning'}-bet cap $${cap} is below one contract`);
      fee = feeDollars({ price: avg, count, role, ...feeMeta });
    }
    const notional = count * avg + fee;
    if (live && notional > s.risk.maxOrderUsd + 1e-9) return this._fail(`order $${notional.toFixed(2)} exceeds absolute cap $${s.risk.maxOrderUsd}`);
    if (style === 'maker') { // orders still waiting are not positions yet, so count them against cash and total exposure here
      const waiting = live ? [...this.liveResting.values()].reduce((a, o) => a + Math.max(0, (o.cand.count || 0) - (o.filled || 0)) * o.cand.price, 0) : this.ledger.resting.reduce((a, o) => a + o.count * o.price, 0);
      if (waiting > 0 && (waiting + notional > snap.cash + 1e-9 || snap.exposure.total + waiting + notional > s.risk.maxTotalPct * Math.max(0, snap.equity) + 1e-9)) return this._fail('orders already waiting use up the cash or exposure limit');
    }
    const meta = { tag: tick ? 'tickfloor' : activity ? 'activity' : explore ? 'explore' : probation ? 'learning' : manual ? 'manual' : undefined, event: cand.event, category: cand.category, family: cand.family, cluster: cand.cluster, title: cand.title, yesSub: cand.yesSub, closeMs: cand.closeMs, p0: cand.pSide, ev0: cand.evCons, c0: isNum(cand.price) ? cand.price + (cand.fee1 || 0) : undefined, q0: cand.q, sub0: cand.sub, why: buildWhy(cand, { avg, fee, count }) };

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
        intended: maker ? cand.price : avg, feeCtx: { role, ...feeMeta },
      });
      this._deployAdd(f.count ? f.cost + f.fees : maker ? count * cand.price : 0);
      if (f.count > 0) {
        this.ledger.buy({ ticker: cand.ticker, side: cand.side, count: f.count, price: f.cost / f.count, fee: f.fees, meta, ts: this.now() });
        this.log('trade', `LIVE BUY ${cand.side.toUpperCase()} ${f.count}/${count} ${cand.ticker} @ ${((f.cost / f.count) * 100).toFixed(1)}¢ fee $${f.fees.toFixed(2)}${tick ? ' · tick-floor bet (held to settlement)' : activity ? ' · small activity bet' : explore ? ' · small exploration bet' : probation ? ' · small learning bet (model not yet proven)' : ''}`);
      } else if (!maker) this.log('info', `LIVE order for ${cand.ticker} did not fill (price moved) — nothing was bought`);
      if (maker && res.remaining > 0 && res.orderId) { this.liveResting.set(res.orderId, { cand: { ...cand, count }, filled: f.count, cost: f.cost, fees: f.fees, meta, ticker: cand.ticker }); this.log('info', `LIVE maker order resting: ${cand.side.toUpperCase()} ${count} ${cand.ticker} @ ${(cand.price * 100).toFixed(0)}¢`); }
      return { ok: true, live: true, order: res.raw, count: f.count, price: f.count > 0 ? f.cost / f.count : null, fee: f.fees, resting: maker && res.remaining > 0 };
    } catch (e) {
      return this._fail(await this._explain(e));
    }
  }

  /** turn an exchange error into a clear reason, and react to the ones that mean the bot's picture of the world is wrong */
  async _explain(e) {
    const code = e?.code || '';
    if (code === 'shard_transfer_refused') return e.message;
    if (code === 'insufficient_shard_balance') return this.getSettings().exec.autoShardFunding === false
      ? 'Kalshi keeps separate balances per market group and this one is empty. Turn on "Move cash between Kalshi balances" in Settings, or transfer it on Kalshi.'
      : `Kalshi balance for this market group is short: ${e.message}`;
    if (code === 'insufficient_balance') { await this.reconcileLive().catch(() => {}); return 'Kalshi says the account balance cannot cover this order — re-read the account'; }
    if (code === 'trading_is_paused' || code === 'exchange_is_paused' || code === 'market_inactive') { this._ex = { t: this.now(), v: { ok: false, reason: `Kalshi ${code.replace(/_/g, ' ')}` } }; return `Kalshi ${code.replace(/_/g, ' ')}`; }
    if (e?.status === 403 && /location|region|restrict|jurisdiction/i.test(String(e.message))) return `Kalshi refused this request because of where the bot is running — host the bot on a US-based server (${e.message})`;
    return `exchange error: ${e?.message || e}`;
  }

  // ------------------------------------------------------------------ live plumbing
  /**
   * One place that talks to the exchange. Returns { res, f } where f = what the order really did on OUR side of the market:
   * { count, cost, fees, src }. Source of truth, in order: the fills ledger (explicit YES and NO prices per fill) → the matching
   * engine's create response → our own limit price (the worst case, only if both look wrong). A fill can never be worse than the limit we sent.
   */
  async _placeLive(o) {
    const client = this.getClient();
    if (o.action === 'buy') await this.ensureShardFunds(o.ticker, o.count * o.price + (o.feeCtx ? feeDollars({ price: o.price, count: o.count, ...o.feeCtx }) : 0));
    let res;
    try { res = await client.placeOrder(o); } catch (e) {
      // 408, 5xx or no response at all: we do NOT know whether the order exists. Never guess and never re-send — re-read the account first.
      if (e.unknownOutcome || e.code === 'order_already_exists') {
        this.log('warn', `order outcome unknown (${e.message}) — re-reading your Kalshi account before doing anything else`);
        await this.reconcileLive().catch((er) => this.log('warn', 'reconcile failed: ' + er.message));
      }
      throw e;
    }
    const buy = o.action === 'buy';
    const sane = (p) => p > 0 && p < 1 && (buy ? p <= o.price + 1e-6 : p >= o.price - 1e-6); // never worse than the limit we sent
    let f = null;
    if (res.filled > 0) {
      // 1) the fills ledger — every fill carries explicit YES and NO prices, so the price on our side is unambiguous
      if (res.orderId) {
        try {
          const g = await client.orderFills(res.orderId, o.side);
          if (g.count > 0 && !g.incomplete) {
            if (Math.abs(g.count - res.filled) < 0.005 && sane(g.avg)) {
              if (isNum(res.avgPrice) && Math.abs(g.avg - res.avgPrice) > 0.011) { this.audit.mismatches++; this.log('warn', `fill price check: order response said ${(res.avgPrice * 100).toFixed(1)}¢ but the fills ledger says ${(g.avg * 100).toFixed(1)}¢ on ${o.ticker} — using the fills ledger`); }
              f = { count: g.count, cost: g.cost, fees: g.fees, src: 'fills' };
            } else { this.audit.mismatches++; this.log('warn', `fill records for order ${String(res.orderId).slice(0, 8)} (${g.count} @ ${((g.avg || 0) * 100).toFixed(1)}¢) do not match the order response (${res.filled}) — not used`); }
          }
        } catch { /* fills not readable yet (read lag) or not permitted for this key */ }
      }
      // 2) the matching engine's own answer to the order
      if (!f && isNum(res.avgPrice) && isNum(res.fee) && sane(res.avgPrice)) f = { count: res.filled, cost: res.filled * res.avgPrice, fees: res.fee, src: 'create' };
      // 3) the order object. Its cost fields do not say which side they quote, so it is only believed if it passes the limit-price check
      if (!f && res.orderId) {
        try {
          const g = parseFill(await client.order(res.orderId));
          if (g.count > 0 && Math.abs(g.count - res.filled) < 0.005 && sane(g.cost / g.count)) f = { count: g.count, cost: g.cost, fees: g.fees, src: 'order' };
        } catch { /* try the worst case below */ }
      }
      // 4) nothing trustworthy: book the worst case we could have received — our limit price — and the modelled fee (never a zero fee)
      if (!f) {
        const fee = isNum(res.fee) ? res.fee : o.feeCtx ? feeDollars({ price: o.price, count: res.filled, ...o.feeCtx }) : 0;
        this.log('warn', `could not read the fill price of ${res.filled} contract(s) on ${o.ticker} — booking the limit price ${(o.price * 100).toFixed(1)}¢ (the conservative case); the next account check will correct it`);
        f = { count: res.filled, cost: res.filled * o.price, fees: fee, src: 'limit' };
      }
    }
    if (!f) f = { count: 0, cost: 0, fees: 0, src: 'none' };
    if (f.count > 0) this._audit(o, f);
    this.orderLog.push({ ts: Date.now(), body: { ticker: o.ticker, side: o.side, action: o.action, count: o.count, price: o.price }, status: res.remaining > 0 && o.tif === 'gtc' ? 'resting' : 'done', fill: f, id: res.orderId, cid: res.clientOrderId, api: res.api });
    if (this.orderLog.length > 300) this.orderLog.shift();
    return { res, f };
  }

  /**
   * Make sure the market's own exchange shard holds enough cash for this buy (see KalshiClient.shardTransfer). Moves only what is missing,
   * plus room for one more order of the same size, from the shard that holds the most. Does nothing when the market's shard or the
   * per-shard balances are unknown, or when the switch is off. Throws (so no order is sent) when the money cannot be put there.
   */
  async ensureShardFunds(ticker, needUsd) {
    const s = this.getSettings();
    if (s.exec.autoShardFunding === false) return null;
    const c = this.getClient();
    const shard = this.getMarkets().get(ticker)?.exchangeIndex;
    if (!Number.isInteger(shard) || typeof c.shardTransfer !== 'function') return null;
    let by;
    try { by = shardBalances(await c.balance()); } catch { return null; } // cannot read it → let the exchange decide
    if (!by) return null;
    const need = needUsd + 0.01;
    let have = by.get(shard) || 0;
    if (have >= need) return { moved: 0 };
    const sources = [...by].filter(([i, v]) => i !== shard && v > 0).sort((a, b) => b[1] - a[1]);
    const free = sources.reduce((a, [, v]) => a + v, 0);
    if (have + free < need) throw new KalshiError(`not enough cash: $${(have + free).toFixed(2)} across all Kalshi balances, this order needs $${need.toFixed(2)}`, 400, { code: 'insufficient_balance' });
    let want = Math.min(free, need - have + needUsd), moved = 0;
    for (const [from, v] of sources) {
      const usd = Math.floor(Math.min(v, want - moved) * 100) / 100;
      if (!(usd > 0)) continue;
      try { await c.shardTransfer({ from, to: shard, usd }); } catch (e) {
        if (e?.status !== 403) throw e;
        throw new KalshiError('your API key is not allowed to move cash between Kalshi balances. Create a key with the Transfers permission (or full access), or move the money yourself on Kalshi. Nothing was bought.', 403, { code: 'shard_transfer_refused' });
      }
      moved += usd;
      this.log('info', `moved $${usd.toFixed(2)} between your Kalshi balances (exchange ${from} → ${shard}) so ${ticker} can be bought`);
      if (moved >= want - 0.005) break;
    }
    for (let i = 0; i < 5; i++) { // the transfer is asynchronous: wait until it has landed
      await sleep(this.shardPollMs);
      try { have = shardBalances(await c.balance())?.get(shard) || 0; } catch { continue; }
      if (have >= need) return { moved };
    }
    throw new KalshiError('your cash is still moving between Kalshi balances — the order will be tried again on a later scan', 400, { code: 'insufficient_shard_balance' });
  }

  /** execution quality: how much we paid versus the price we expected, and how Kalshi's real fees compare with the fee model the sizing uses */
  _audit(o, f) {
    const a = this.audit;
    a.orders++; if (f.src === 'fills') a.fromFills++;
    if (o.feeCtx) { a.modelFee += feeDollars({ price: f.cost / f.count, count: f.count, ...o.feeCtx }); a.actualFee += f.fees; }
    if (isNum(o.intended)) a.slippageUsd += o.action === 'buy' ? f.cost - o.intended * f.count : o.intended * f.count - f.cost;
    if (a.orders >= 10 && a.orders - a._warnedAt >= 50 && a.actualFee > a.modelFee * 1.05 + 0.05) {
      a._warnedAt = a.orders;
      this.log('warn', `fees are running above the model: Kalshi charged $${a.actualFee.toFixed(2)} over ${a.orders} orders, the sizing model expected $${a.modelFee.toFixed(2)} — edges are a little more optimistic than they look (check this series' fee type)`);
    }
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
   * Deposits and withdrawals are cash movements, not trading results. Read the ones Kalshi has applied to the balance and shift the ledger's
   * baselines (start, peak, day start) by the same amount, so withdrawing profit can never look like a drawdown — which would trip the
   * persistent kill switch — and a deposit can never look like a gain. The first read only records what already exists.
   */
  async syncCashFlows() {
    const c = this.getClient(), L = this.ledger;
    const [dep, wd] = await Promise.all([c.deposits(), c.withdrawals()]);
    const rows = [
      ...dep.filter((r) => r.status === 'applied').map((r) => ({ key: `d:${r.id}`, usd: Math.max(0, num(r.amount_cents, 0) - num(r.fee_cents, 0)) / 100, kind: 'deposit' })),
      ...wd.filter((r) => r.status === 'applied').map((r) => ({ key: `w:${r.id}`, usd: -num(r.amount_cents, 0) / 100, kind: 'withdrawal' })),
    ];
    const seen = new Set(L.flowSeen || []);
    const fresh = [];
    if (L.flowInit) for (const r of rows) if (!seen.has(r.key) && r.usd) fresh.push(r);
    for (const r of rows) seen.add(r.key);
    L.flowInit = true;
    L.flowSeen = [...seen].slice(-500);
    let adj = 0;
    for (const r of fresh) { L.applyFlow(r.usd, this.now()); adj += r.usd; this.log('warn', `${r.kind} of $${Math.abs(r.usd).toFixed(2)} noticed — profit/loss, drawdown and daily-loss limits are adjusted so it does not count as trading`); }
    return { adj, fresh };
  }

  /** payouts from markets the bot has settled in the last 45 minutes — Kalshi may not have credited them to the balance yet */
  _pendingPayouts() {
    const since = this.now() - 45 * 60_000;
    let sum = 0;
    for (const r of this.ledger.closed) if (r.closedAt >= since && String(r.reason).startsWith('settle:') && r.proceeds > 0) sum += r.proceeds;
    return sum;
  }

  /**
   * Make our books match Kalshi's: cash from the balance, positions from /portfolio/positions.
   * Positions we do not know about (opened by hand, or by a previous run) are adopted and held to settlement.
   * Also: cash movements are separated from trading results, the bot's own cash is audited against Kalshi's (a drift means a fill was
   * booked wrongly), and any resting order of ours that the bot no longer tracks is cancelled.
   */
  async reconcileLive() {
    const c = this.getClient();
    if (!c.signer) return null;
    const L = this.ledger;
    let b, pos, flowAdj = 0;
    for (let i = 0; i < 2; i++) {
      // flows first, then the balance: anything applied before the balance read is then already in the flows list
      const fl = await this.syncCashFlows().catch((e) => { if (!this._flowWarned) { this._flowWarned = true; this.log('warn', 'could not read deposits/withdrawals (cash movements will look like profit or loss): ' + e.message); } return null; });
      if (fl) flowAdj += fl.adj;
      [b, pos] = await Promise.all([c.balance(), c.positionsAll()]);
      const now$ = num(b.balance_dollars, num(b.balance, 0) / 100);
      if (i === 1 || !this._reconciled || Math.abs(now$ - (L.cash + flowAdj)) < 1) break;
      await sleep(this.flowRetryMs); // a deposit/withdrawal may have landed between the two reads — look once more before believing the difference
    }
    let cash = num(b.balance_dollars, num(b.balance, 0) / 100);
    const out = { cash, portfolioValue: num(b.portfolio_value_dollars, num(b.portfolio_value, 0) / 100), adopted: [], adjusted: [], dropped: [], strays: 0, flows: flowAdj, drift: 0, at: this.now() };
    // audit: after cash movements, the bot's own books should match Kalshi's balance to the cent
    if (this._reconciled) {
      let drift = cash - L.cash;
      const pending = this._pendingPayouts();
      if (pending > 0 && drift < -0.02 && drift > -(pending + 0.05)) { cash = L.cash; out.pendingPayout = pending; out.cash = cash; drift = 0; } // our settlement credit has not reached the balance yet — not a loss
      out.drift = +drift.toFixed(4);
      const eq = Math.max(cash, L.startBankroll, 0); // a scale for the threshold only — snapshot() would ratchet the peak using the OLD cash, undoing a withdrawal adjustment
      if (Math.abs(drift) > Math.max(0.5, 0.01 * Math.max(eq, 0))) this.log('warn', `reconciled: Kalshi's cash differs from the bot's books by ${drift >= 0 ? '+' : '−'}$${Math.abs(drift).toFixed(2)} — a fill, fee or settlement may have been booked differently (balance now taken from Kalshi)`);
    }
    this.cashDrift = { at: this.now(), drift: out.drift };
    // operational halt (v6.13): if Kalshi's cash and the bot's own books disagree by more than $1 (and 5% of the account), a fill or fee was booked wrongly.
    // New live orders wait until the next account read agrees — this fires regardless of profit or loss, and clears by itself.
    const gap = Math.abs(out.drift), gapLimit = Math.max(1, 0.05 * Math.max(cash, 0));
    if (this._reconciled && gap > gapLimit) { this.opHalt = { until: this.now() + 15 * 60_000, reason: `Kalshi's cash differs from the bot's books by $${gap.toFixed(2)} — new orders wait until the books agree again` }; this.log('warn', this.opHalt.reason); }
    else if (this.opHalt) this.opHalt = null;
    const markets = this.getMarkets();
    const seen = new Set();
    // A market the bot has just settled (or whose result is already published) can still be listed by Kalshi for a short while. Adopting it
    // again would pay the same contracts out twice in the bot's books — and the phantom gain would ratchet the peak up and later look like a drawdown.
    const settling = new Set(L.closed.filter((r) => r.closedAt >= this.now() - 45 * 60_000 && String(r.reason).startsWith('settle:')).map((r) => `${r.ticker}|${r.side}`));
    out.settling = [];
    for (const p of pos) {
      const key = `${p.ticker}|${p.side}`;
      seen.add(key);
      const mine = L.positions.get(key);
      if (!mine) {
        const m = markets.get(p.ticker);
        if (settling.has(key) || m?.result === 'yes' || m?.result === 'no') { out.settling.push(key); continue; }
        L.positions.set(key, {
          ticker: p.ticker, side: p.side, count: p.count, cost: p.exposure, fees: p.fees, openedAt: this.now(), event: m?.event || p.ticker.split('-').slice(0, 2).join('-'), category: m?.cls?.category || 'Other',
          family: m?.cls?.family || 'other', title: m?.title || p.ticker, yesSub: m?.yesSub || '', closeMs: m?.closeMs ?? null, mode: 'live', adopted: true, tag: 'outside',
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
      let m = markets.get(mine.ticker);
      if (m && (m.result === 'yes' || m.result === 'no')) continue; // settlement bookkeeping handles it
      // Kalshi no longer lists it. Ask what happened before forgetting it: a market that settled while the app was closed must be booked as a
      // finished trade (otherwise the win or loss silently vanishes from the history); one that is closed but not yet decided is kept.
      let fresh = null, asked = true;
      try {
        fresh = (await c.marketsByTickers([mine.ticker]))[0] || null;
        if (!fresh && c.historicalMarket) fresh = await c.historicalMarket(mine.ticker).catch(() => null);
      } catch { asked = false; }
      if (!asked) continue; // could not find out right now — try again at the next sync
      if (fresh) m = normalizeMarket(fresh);
      if (m && (m.result === 'yes' || m.result === 'no')) { L.settle(mine.ticker, m.result, this.now()); out.settledLate = [...(out.settledLate || []), key]; continue; }
      if (fresh && m && m.closeMs && m.closeMs <= this.now()) continue; // closed, result not published yet
      L.positions.delete(key); out.dropped.push(key);
    }
    L.cash = cash;
    this._reconciled = true;
    this.lastReconcile = out;
    out.strays = await this.cancelStrays().catch(() => 0);
    if (out.adopted.length || out.adjusted.length || out.dropped.length) this.log('warn', `reconciled with Kalshi: ${out.adopted.length} adopted, ${out.adjusted.length} resized, ${out.dropped.length} no longer held`);
    return out;
  }

  /**
   * Cancel resting orders that carry OUR client-id prefix but that this process is not tracking: left behind by a crash or restart, or by an
   * order whose outcome we never learned. Orders placed by hand (any other id) are never touched. Only orders older than 20 s, so one being placed right now is safe.
   */
  async cancelStrays() {
    const c = this.getClient();
    if (!c.signer) return 0;
    const rows = await c.restingOrders();
    let n = 0;
    for (const o of rows) {
      if (!String(o.client_order_id || '').startsWith(CID_PREFIX) || this.liveResting.has(o.order_id)) continue;
      const age = this.now() - (Date.parse(o.created_time || '') || 0);
      if (age < 20_000) continue;
      try { await c.cancelOrder(o.order_id, o.ticker); n++; } catch (e) { if (e.status !== 404) this.log('warn', `could not cancel stray order ${o.order_id}: ${e.message}`); }
    }
    if (n) this.log('warn', `cancelled ${n} resting order(s) the bot had left behind`);
    return n;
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
      const { f } = await this._placeLive({ ticker, side, action: 'sell', count: p.count, price: Math.max(0.01, bid - 0.01), tif: 'ioc', reduceOnly: true, ranges: m.priceRanges, intended: bid, feeCtx: { role: 'taker', ...this.getFeeMeta(m.series) } });
      if (f.count > 0) { this.ledger.sell({ ticker, side, count: f.count, price: f.cost / f.count, fee: f.fees, reason, ts: this.now() }); this.log('trade', `LIVE SELL ${side.toUpperCase()} ${f.count} ${ticker} @ ${((f.cost / f.count) * 100).toFixed(0)}¢`); }
      return { ok: f.count > 0, count: f.count, reason: f.count ? '' : 'no fill (the bid moved)' };
    } catch (e) { return this._fail(await this._explain(e)); }
  }

  async submitArb(arb) {
    const s = this.getSettings();
    const live = s.mode === 'live';
    const snap = this.snapshot();
    const sys = this.risk.checkSystem(snap, this.now());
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
        const { f } = await this._placeLive({ ticker: l.ticker, side: l.side, action: 'buy', count: arb.n, price: l.price, tif: 'ioc', ranges: markets.get(l.ticker)?.priceRanges, intended: l.price, feeCtx: { role: 'taker', ...(l.feeMeta || {}) } });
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
        let f = null;
        try { const g = await client.orderFills(id, st.cand.side); if (!g.incomplete) f = g; } catch { /* fills not readable — fall back to the order object */ }
        if (!f) f = parseFill(o);
        if (f.count > st.filled + 1e-9) {
          const d = f.count - st.filled, dc = Math.max(0, f.cost - (st.cost || 0)), df = Math.max(0, f.fees - (st.fees || 0));
          const px = dc / d > 0 && dc / d < 1 ? dc / d : st.cand.price; // this slice's own price (earlier partial fills may have been cheaper or dearer)
          this.ledger.buy({ ticker: st.cand.ticker, side: st.cand.side, count: d, price: px, fee: df, meta: st.meta, ts: this.now() });
          this.log('trade', `LIVE maker filled ${st.cand.side.toUpperCase()} ${d} ${st.cand.ticker} @ ${(px * 100).toFixed(1)}¢`);
          st.filled = f.count; st.cost = f.cost; st.fees = f.fees;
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
      if (p.family === 'tickfloor') continue; // a tick-floor bet is held to settlement by design: selling early pays a second fee for nothing
      if (p.adopted || isOutside(p)) continue; // a bet you placed yourself is yours: held to settlement, never sold by the bot
      if (pr.tradeable === false) continue; // a research-only estimate may not buy, so it may not sell either
      if (isNum(pr.ts) && this.now() - pr.ts > STALE_EXIT_MS) continue; // an estimate from long ago is not a reason to sell now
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
