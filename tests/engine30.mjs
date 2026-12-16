// tests/engine30.mjs — v6.13: the money-safety pieces added on top of the capital governor.
//   • a cash reserve the bot never stakes (sizing, small bets)
//   • a one-sided book is never priced (no bid or no ask → "no real price")
//   • a reconcile gap above $1 pauses new live orders until the books agree again
// Offline only.
import assert from 'node:assert/strict';
import { RiskManager } from '../js/risk.js';
import { evaluateMarket } from '../js/edge.js';
import { Executor } from '../js/executor.js';
import { Ledger } from '../js/portfolio.js';
import { DEFAULTS, effectiveSettings } from '../js/config.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const exposure = () => ({ total: 0, byEvent: {}, byCategory: {}, byTicker: {}, byCluster: {} });

test('sizing never spends the cash reserve', () => {
  const s = structuredClone(DEFAULTS); s.risk.reserveUsd = 5; s.risk.maxTradePct = 1; s.risk.maxMarketPct = 1; s.risk.maxEventPct = 1; s.risk.maxCategoryPct = 1; s.risk.maxTotalPct = 1; s.risk.kellyFraction = 1;
  const r = new RiskManager(() => s);
  const snap = { equity: 25, equityMid: 25, peak: 25, peakRecent: 25, peakRecentAt: Date.now(), dayStart: 25, cash: 25, exposure: exposure(), openCount: 0 };
  const z = r.size({ side: 'yes', price: 0.5, fee1: 0.01, lcb: 0.999, pSide: 0.999, ticker: 'T', event: 'E', category: 'c' }, snap, { settings: s });
  assert.ok(z.count > 0 && z.stake <= 20 + 1e-9, `stake ${z.stake}`);
  s.risk.reserveUsd = 0;
  const z0 = r.size({ side: 'yes', price: 0.5, fee1: 0.01, lcb: 0.999, pSide: 0.999, ticker: 'T', event: 'E', category: 'c' }, snap, { settings: s });
  assert.ok(z0.stake > z.stake, 'with no reserve it may spend more');
});

test('a one-sided book is not priced', () => {
  const s = structuredClone(DEFAULTS);
  const e = evaluateMarket({ ticker: 'X', bid: 0, ask: 0.5, last: 0.5, askSize: 50, bidSize: 0 }, { p: 0.9, se: 0.02 }, s, {});
  assert.ok(e.reasons.some((r) => /one-sided book/.test(r)), e.reasons.join('|'));
  const e2 = evaluateMarket({ ticker: 'X', bid: 0.48, ask: 0.5, last: 0.5, askSize: 50, bidSize: 50 }, { p: 0.9, se: 0.02 }, s, {});
  assert.ok(!e2.reasons.some((r) => /one-sided book/.test(r)));
});

test('a reconcile gap above $1 pauses new live orders; a clean read clears it', async () => {
  const L = new Ledger({ bankroll: 25, mode: 'live' });
  let balance = 25, t = 1_000_000;
  const client = { signer: {}, balance: async () => ({ balance_dollars: balance }), positionsAll: async () => [], deposits: async () => [], withdrawals: async () => [], restingOrders: async () => [], marketsByTickers: async () => [] };
  const ex = new Executor({ getClient: () => client, ledger: L, risk: new RiskManager(() => DEFAULTS), getSettings: () => ({ ...structuredClone(DEFAULTS), mode: 'live', liveArmed: true }), getFeeMeta: () => ({}), now: () => t });
  ex.flowRetryMs = 1;
  await ex.reconcileLive();
  assert.equal(ex.opHalt, null);
  balance = 22; // $3 vanished without a booked trade
  await ex.reconcileLive();
  assert.ok(ex.opHalt && /differs/.test(ex.opHalt.reason), JSON.stringify(ex.opHalt));
  const r = await ex.submit({ ticker: 'T', side: 'yes', price: 0.5, count: 1, lcb: 0.9, pSide: 0.9, family: 'weather', category: 'Weather', event: 'E' }, { gatePass: true });
  assert.equal(r.ok, false); assert.ok(/differs/.test(r.reason), r.reason);
  await ex.reconcileLive(); // now the books equal Kalshi's
  assert.equal(ex.opHalt, null);
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log('  ✓', n); } catch (e) { failed++; console.log('  ✗', n, '\n    ', e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
