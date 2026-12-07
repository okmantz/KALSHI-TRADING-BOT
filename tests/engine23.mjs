// tests/engine23.mjs — v6.6.1: two order-safety rules.
//   • resting (maker) orders: never a second order on a market where one is still waiting (they are not positions yet, so no limit sees them)
//   • activity-floor bets: the allowed expected loss is the setting itself, with no hidden half-cent on top at order time
// Offline: no network, no exchange; paper mode and a fake client.
import assert from 'node:assert/strict';
import { Executor } from '../js/executor.js';
import { Ledger } from '../js/portfolio.js';
import { RiskManager } from '../js/risk.js';
import { DEFAULTS } from '../js/config.js';
import { feeDollars } from '../js/fees.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);

const mk = ({ style = 'taker', mode = 'paper', client = {} } = {}) => {
  const s = structuredClone(DEFAULTS); s.exec.style = style; s.mode = mode; s.liveArmed = mode === 'live';
  const ledger = new Ledger({ bankroll: 100, mode });
  const ex = new Executor({ getClient: () => ({ orderbook: async () => null, ...client }), ledger, risk: new RiskManager(() => s), getSettings: () => s, getFeeMeta: () => ({ feeType: 'quadratic', multiplier: 1 }) });
  return { ex, ledger, s };
};
const cand = (over = {}) => ({ ticker: 'KXTEST-1', event: 'KXTEST', series: 'KXTEST', category: 'Weather', family: 'weather', side: 'yes', count: 3, price: 0.4, pSide: 0.6, lcb: 0.55, evCons: 0.13, ...over });

test('paper maker: a second order on a market with one still resting is refused; another market is fine', async () => {
  const { ex, ledger } = mk({ style: 'maker' });
  assert.equal((await ex.submit(cand())).ok, true);
  const again = await ex.submit(cand());
  assert.equal(again.ok, false); assert.match(again.reason, /already waiting/);
  assert.equal((await ex.submit(cand({ side: 'no', price: 0.3, pSide: 0.6, lcb: 0.5 }))).ok, false, 'the other side too');
  assert.equal((await ex.submit(cand({ ticker: 'KXTEST-2' }))).ok, true);
  assert.equal(ledger.resting.length, 2);
});

test('live maker: the exchange is asked once while the first order rests', async () => {
  let sent = 0;
  const client = { signer: {}, exchangeStatus: async () => ({ exchange_active: true, trading_active: true }), placeOrder: async () => { sent++; return { orderId: 'o' + sent, filled: 0, remaining: 3 }; } };
  const { ex } = mk({ style: 'maker', mode: 'live', client });
  assert.equal((await ex.submit(cand(), { manual: true })).ok, true);
  assert.equal((await ex.submit(cand(), { manual: true })).ok, false);
  assert.equal(sent, 1);
});

test('activity bet: refused when the fee at this size makes it expect even a small loss; accepted when it breaks even', async () => {
  const price = 0.8, count = 1, fee = feeDollars({ price, count }); // 2¢: one contract pays the whole rounded-up cent
  const { ex, ledger } = mk();
  const losing = await ex.submit(cand({ price, count, pSide: price + fee - 0.003 }), { activity: true, minEv: 0, capUsd: 1.5 });
  assert.equal(losing.ok, false, 'an expected loss of 0.3¢ is a loss'); assert.match(losing.reason, /edge decayed/);
  assert.equal(ledger.positions.size, 0);
  assert.equal((await ex.submit(cand({ price, count, pSide: price + fee }), { activity: true, minEv: 0, capUsd: 1.5 })).ok, true);
});

test('activity bet: an owner who allows 1¢ of expected loss gets exactly that', async () => {
  const price = 0.8, fee = feeDollars({ price, count: 1 });
  const { ex } = mk();
  assert.equal((await ex.submit(cand({ price, count: 1, pSide: price + fee - 0.009 }), { activity: true, minEv: -0.01, capUsd: 1.5 })).ok, true);
  assert.equal((await ex.submit(cand({ ticker: 'KXTEST-2', price, count: 1, pSide: price + fee - 0.012 }), { activity: true, minEv: -0.01, capUsd: 1.5 })).ok, false);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
