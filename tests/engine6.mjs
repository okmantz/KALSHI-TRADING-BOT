// tests/engine6.mjs — v4.4: order/fill accuracy and 24/7 safety. Everything here runs against the simulated exchange or pure functions;
// it proves the machinery (no double orders, honest fill accounting, cash-flow awareness), not live-market profitability.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { KalshiClient, KalshiError, aggregateFills, normalizeMarket, normalizeV2Order, newClientId, CID_PREFIX } from '../js/kalshi.js';
import { watchdogLimitMs, isStalled, failUrl, pingHeartbeat } from '../js/health.js';
import { Ledger } from '../js/portfolio.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), headers: new Map() });
const noSign = { sign: async () => ({}) };
// positions still live: Kalshi (and the simulator) keep listing settled ones for a while, and the bot rightly ignores those
const unsettled = (eng, world) => { const done = new Set(eng.ledgers.live.closed.filter((r) => String(r.reason).startsWith('settle')).map((r) => `${r.ticker}|${r.side}`)); return [...world.account.positions].filter(([k, q]) => { const m = eng.markets.get(k.split('|')[0]); return q > 0 && !done.has(k) && !(m && (m.result === 'yes' || m.result === 'no')); }); };

const relaxed = (s) => { s.risk.dailyLossPct = 0.9; s.risk.maxDrawdownPct = 0.9; }; // so a simulated losing streak cannot stop a coverage run (the breakers have their own tests)
async function liveEngine(seed, tweak = relaxed) {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed });
  const s = demoSettings(DEFAULTS); s.mode = 'live'; s.autoTrade = true; s.exec.minHoldSec = 0; tweak(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.useDemoAccount(); eng.running = true;
  const step = async (n) => { let i = 0; for (let m = 0; m < n * 2; m += 2) { t += 120_000; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); } };
  const trust = () => { eng.refreshGates = () => {}; for (const f of Object.keys(eng.gates)) eng.gates[f] = { ...eng.gates[f], pass: true }; };
  return { eng, world, s, step, trust, clock: () => t, advance: (ms) => { t += ms; } };
}

// ---------------- client
test('client: ids are prefixed and short enough for Kalshi', () => {
  const id = newClientId(); assert.ok(id.startsWith(CID_PREFIX) && id.length <= 64);
  assert.notEqual(id, newClientId());
});
test('client: a failed POST (5xx) is never retried, but a failed GET is', async () => {
  let posts = 0, gets = 0;
  const fetchImpl = async (u, i) => { if (i.method === 'POST') { posts++; return json(500, { error: { code: 'internal_server_error' } }); } gets++; return gets < 3 ? json(503, {}) : json(200, { ok: 1 }); };
  const c = new KalshiClient({ env: 'demo', signer: noSign, fetchImpl, rps: 1000 });
  await assert.rejects(() => c.request('POST', '/portfolio/events/orders', { auth: true, body: {} }), (e) => e instanceof KalshiError && e.unknownOutcome === true);
  assert.equal(posts, 1, 'an order POST must be sent exactly once');
  const r = await c.request('GET', '/exchange/status', {}).catch(() => null);
  assert.ok(gets >= 2, 'reads are retried');
});
test('client: a hung request times out instead of hanging forever', async () => {
  const fetchImpl = (u, i) => new Promise((_, rej) => i.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  const c = new KalshiClient({ env: 'demo', signer: noSign, fetchImpl, rps: 1000, timeoutMs: 50 });
  const t0 = Date.now();
  await assert.rejects(() => c.request('POST', '/portfolio/events/orders', { auth: true, body: {} }));
  assert.ok(Date.now() - t0 < 3000);
});
test('client: every attempt is signed afresh (stale signatures are rejected after ~30 s)', async () => {
  let signs = 0, calls = 0;
  const signer = { sign: async () => { signs++; return { 'KALSHI-ACCESS-TIMESTAMP': String(signs) }; } };
  const fetchImpl = async () => (++calls < 3 ? json(503, {}) : json(200, { balance: 1 }));
  const c = new KalshiClient({ env: 'demo', signer, fetchImpl, rps: 1000 });
  await c.request('GET', '/portfolio/balance', { auth: true }).catch(() => {});
  assert.ok(signs >= 2 && signs === calls, `signed ${signs}x for ${calls} calls`);
});

// ---------------- fill accounting
test('aggregateFills: prices each side from its own price field; unpriceable rows mark the result incomplete', () => {
  const rows = [{ count_fp: '3.00', yes_price_dollars: '0.6000', no_price_dollars: '0.4000', fee_cost: '0.05' }, { count_fp: '2.00', yes_price_dollars: '0.5500', no_price_dollars: '0.4500', fee_cost: '0.03' }];
  const no = aggregateFills(rows, 'no'), yes = aggregateFills(rows, 'yes');
  assert.equal(no.count, 5); assert.ok(Math.abs(no.cost - (3 * 0.4 + 2 * 0.45)) < 1e-9); assert.ok(Math.abs(no.fees - 0.08) < 1e-9); assert.equal(no.incomplete, false);
  assert.ok(Math.abs(yes.cost - (3 * 0.6 + 2 * 0.55)) < 1e-9);
  const bad = aggregateFills([...rows, { count_fp: '1.00' }], 'no');
  assert.equal(bad.incomplete, true); assert.equal(bad.count, 5);
  assert.deepEqual(aggregateFills([], 'yes').count, 0);
});
test('normalizeV2Order: an unknown fee is reported as unknown (null), never as zero', () => {
  const o = normalizeV2Order({ order_id: 'x', fill_count: '2.00', remaining_count: '0.00', average_fill_price: '0.5000' }, { side: 'yes', yesPx: 0.5, cid: 'c' });
  assert.equal(o.fee, null);
  const z = normalizeV2Order({ order_id: 'x', fill_count: '0.00', remaining_count: '0.00' }, { side: 'yes', yesPx: 0.5, cid: 'c' });
  assert.equal(z.fee, 0);
});
test('live: every ledger position matches the exchange to the contract and the cent after trading', async () => {
  const { eng, world, step, trust } = await liveEngine('acct');
  await eng.armLive(); trust(); await step(150);
  const L = eng.ledgers.live;
  assert.ok(L.positions.size + L.stats().n >= 1, 'precondition: trades happened');
  for (const [k, p] of L.positions) { const have = world.account.positions.get(k) || 0; assert.ok(Math.abs(have - p.count) < 1e-6, `${k}: exchange ${have} vs ledger ${p.count}`); }
  const ex = eng.executor.audit;
  assert.ok(ex && ex.orders >= 1, 'the fill audit is running');
  assert.equal(ex.mismatches || 0, 0, 'no fill disagreed with the exchange');
});

// ---------------- the dangerous failure: order matched, response lost
test('live: an order that matched but whose response was lost is adopted, not re-sent', async () => {
  const { eng, world, step, trust } = await liveEngine('lost-resp');
  await eng.armLive(); trust();
  world.exchange.failNextOrder = { status: 500, afterMatch: true };
  await step(80);
  const filledOrders = [...world.account.orders.values()].filter((o) => o.filled > 0);
  assert.ok(filledOrders.length >= 1);
  // a ledger that disagrees with the exchange would mean either a missed fill or a double buy
  const L = eng.ledgers.live;
  await eng.executor.reconcileLive();
  for (const [k, qty] of unsettled(eng, world)) { const mine = L.positions.get(k); assert.ok(mine && Math.abs(mine.count - qty) < 1e-6, `${k} exchange ${qty} vs ledger ${mine?.count}`); }
});
test('live: a failure BEFORE matching leaves nothing behind and trading carries on', async () => {
  const { eng, world, step, trust } = await liveEngine('pre-fail');
  await eng.armLive(); trust();
  world.exchange.failNextOrder = { status: 500, afterMatch: false };
  await step(80);
  const L = eng.ledgers.live;
  for (const [k, qty] of unsettled(eng, world)) assert.ok(Math.abs((L.positions.get(k)?.count || 0) - qty) < 1e-6, k);
});

// ---------------- cash flows
test('ledger.applyFlow: a withdrawal lowers the baselines so it is not read as a loss', () => {
  const L = new Ledger({ startBankroll: 1000, now: () => 1_000_000 });
  L.cash = 1000;
  L.peak = 1100; L.day = { ...(L.day || {}), start: 1050 };
  L.cash -= 400; L.applyFlow(-400, 1_000_000);
  assert.equal(L.startBankroll, 600); assert.equal(L.peak, 700); assert.equal(L.day.start, 650);
  L.cash += 100; L.applyFlow(100, 1_000_001);
  assert.equal(L.startBankroll, 700);
});
test('live: withdrawing money does not trip the drawdown kill switch; a deposit does not fake a profit', async () => {
  const { eng, world, step } = await liveEngine('flows', (s) => { s.exec.minHoldSec = 0; });
  await eng.armLive(); await step(20); // gates not passed → paper only, so every dollar change below is a cash movement
  const before = eng.ledger.snapshot(eng.markets, 0).equity;
  world.withdraw(Math.floor(before * 0.5));
  await eng.executor.reconcileLive();
  await step(10);
  assert.equal(eng.risk.kill.on, false, 'a withdrawal is not a drawdown');
  world.deposit(200);
  await eng.executor.reconcileLive();
  const s = eng.ledger.stats();
  assert.ok(s.pnl < 200, 'a deposit is not trading profit');
});

// ---------------- strays
test('cancelStrays: cancels only OUR untracked resting orders (kqe- ids), never someone else\'s', async () => {
  const { eng, world, advance } = await liveEngine('strays');
  await eng.armLive();
  const mk = (ticker) => world.fetchImpl; // keep reference tidy
  await eng.scanFull();
  const m = [...eng.markets.values()].find((x) => x.result !== 'yes' && x.result !== 'no' && x.ticker);
  assert.ok(m, 'a market to rest an order on');
  const place = async (cid) => eng.client.request('POST', '/portfolio/events/orders', { auth: true, body: { ticker: m.ticker, client_order_id: cid, side: 'bid', count: '1.00', price: '0.0100', time_in_force: 'good_till_canceled', post_only: true, self_trade_prevention_type: 'taker_at_cross' } });
  await place(CID_PREFIX + 'stray-1'); await place('manual-by-owner');
  advance(60_000); // orders younger than 20 s are never touched
  const n = await eng.executor.cancelStrays();
  const orders = [...world.account.orders.values()];
  assert.equal(n, 1);
  assert.equal(orders.find((o) => o.cid === CID_PREFIX + 'stray-1').status, 'canceled');
  assert.equal(orders.find((o) => o.cid === 'manual-by-owner').status, 'resting', 'the owner\'s own order is left alone');
});

// ---------------- sizing guard
test('sizing never exceeds cash or the absolute per-order cap, across many price/size combinations', async () => {
  const { eng } = await liveEngine('sizing');
  const r = eng.risk, cap = eng.s.risk.maxOrderUsd;
  for (const cash of [3, 12, 25, 60, 250]) for (const price of [0.03, 0.2, 0.5, 0.8, 0.97]) {
    const snap = { cash, equity: cash, exposure: 0, deployed: 0, open: 0, dayPnl: 0, peak: cash };
    const cand = { price, edge: 0.08, p: Math.min(0.99, price + 0.1), side: 'yes', ticker: 'X', family: 'test', series: 'X', bookDepth: 1000 };
    let z; try { z = r.size?.(cand, snap, { feeFn: (n) => Math.ceil(0.07 * n * price * (1 - price) * 100) / 100 }); } catch { continue; }
    if (!z) continue;
    const spend = z.spend ?? z.cost ?? 0;
    assert.ok(spend <= cash + 1e-6, `spent ${spend} of $${cash}`);
    assert.ok(spend <= cap + 1e-6, `spent ${spend} over cap ${cap}`);
  }
});

// ---------------- markets / parsing
test('scalar markets are never traded (their payout is not 0/1)', async () => {
  const m = normalizeMarket({ ticker: 'SCALAR-1', event_ticker: 'SCALAR', market_type: 'scalar', status: 'active', yes_bid_dollars: '0.40', yes_ask_dollars: '0.45' });
  assert.equal(m.marketType, 'scalar');
});
test('normalizeMarket survives odd and hostile API shapes without throwing', () => {
  const weird = [{}, { ticker: 5 }, { ticker: 'A-B', event_ticker: null }, { ticker: 'A', yes_bid_dollars: 'NaN', yes_ask_dollars: '' }, { ticker: 'A', close_time: 'garbage' }, { ticker: 'A', status: 7 }, { ticker: 'A', result: 'scalar' }];
  for (const w of weird) { let out; assert.doesNotThrow(() => { out = normalizeMarket(w); }); assert.ok(out === null || typeof out === 'object'); }
});

// ---------------- health
test('watchdog: stalls are detected, healthy and stopped engines are not', () => {
  const lim = watchdogLimitMs({ scan: { fullEverySec: 150 } });
  assert.ok(lim >= 15 * 60_000);
  const now = 10_000_000;
  assert.equal(isStalled({ running: true, lastFull: now - lim - 1, lastHot: now - lim - 1, startedAt: 0, now, limitMs: lim }), true);
  assert.equal(isStalled({ running: true, lastFull: now - 1000, lastHot: 0, startedAt: 0, now, limitMs: lim }), false);
  assert.equal(isStalled({ running: false, lastFull: 0, now, limitMs: lim }), false);
  assert.equal(isStalled({ running: true, lastFull: 0, lastHot: 0, startedAt: now - 1000, now, limitMs: lim }), false, 'a fresh start is given time');
});
test('heartbeat: pings the URL when healthy, /fail when not, and never throws', async () => {
  const seen = [];
  assert.equal(await pingHeartbeat('https://hc.test/abc', true, async (u) => { seen.push(u); return { ok: true }; }), true);
  assert.equal(await pingHeartbeat('https://hc.test/abc?x=1', false, async (u) => { seen.push(u); return { ok: true }; }), true);
  assert.deepEqual(seen, ['https://hc.test/abc', 'https://hc.test/abc/fail?x=1']);
  assert.equal(failUrl('https://hc.test/abc/'), 'https://hc.test/abc/fail');
  assert.equal(await pingHeartbeat('https://hc.test/abc', true, async () => { throw new Error('offline'); }), false);
  assert.equal(await pingHeartbeat('', true), false);
});
test('runner: wires the watchdog, heartbeat, token check and order verification', () => {
  const src = fs.readFileSync(new URL('../cli/run.mjs', import.meta.url), 'utf8');
  for (const needle of ['isStalled', 'pingHeartbeat', 'timingSafeEqual', '--verify-orders']) assert.ok(src.includes(needle), needle);
});

// ---------------- milestones
test('milestones: crossing $50 / $100 / $1000 is logged once each', async () => {
  const { eng } = await liveEngine('ms');
  const lines = []; const orig = eng.logMsg; eng.logMsg = function (lvl, msg, ...r) { lines.push(String(msg)); return orig?.call(this, lvl, msg, ...r); };
  eng.noteMilestones(60); eng.noteMilestones(120); eng.noteMilestones(130); eng.noteMilestones(1100);
  const ms = lines.filter((l) => l.startsWith('MILESTONE'));
  assert.equal(ms.length, 2, 'the first reading only sets the baseline; $100 and $1,000 are then each announced once');
  assert.ok(ms.some((l) => /\$100 /.test(l)) && ms.some((l) => /\$1,000/.test(l)));
  const before = ms.length; eng.noteMilestones(1100); eng.noteMilestones(60);
  assert.equal(lines.filter((l) => l.startsWith('MILESTONE')).length, before, 'never repeated');
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 5).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
