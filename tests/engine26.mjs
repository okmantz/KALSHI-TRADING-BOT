// tests/engine26.mjs — v6.9: Kalshi's per-exchange balances, the Challenge style, and the downloadable web app.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { KalshiClient, KalshiError, shardBalances, normalizeMarket } from '../js/kalshi.js';
import { Executor } from '../js/executor.js';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { DEFAULTS, PRESETS, GROWTH, applyPreset, detectPreset, effectiveSettings, presetWarning } from '../js/config.js';
import { webAppTarget, webAppDownloadUrl } from '../js/platform.js';
import { summarize } from '../scripts/sim-lib.mjs';

let passed = 0, failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack || e}`); }
};

/** a fake account: cash per exchange; transfers land after `lag` balance reads */
function account(by, { lag = 0 } = {}) {
  const cash = new Map(Object.entries(by).map(([k, v]) => [Number(k), v]));
  const calls = [], pending = [];
  return {
    calls, cash,
    balance: async () => {
      for (const t of pending) if (t.wait-- <= 0 && !t.done) { cash.set(t.from, cash.get(t.from) - t.usd); cash.set(t.to, (cash.get(t.to) || 0) + t.usd); t.done = true; }
      return { balance_breakdown: [...cash].map(([i, v]) => ({ exchange_index: i, balance: v.toFixed(4) })) };
    },
    shardTransfer: async (t) => { calls.push(t); pending.push({ ...t, wait: lag }); return { transfer_id: 't1' }; },
  };
}
function executor(client, { exchangeIndex = 2, auto = true } = {}) {
  const s = structuredClone(DEFAULTS); s.exec.autoShardFunding = auto;
  const ex = new Executor({ getClient: () => client, ledger: new Ledger({ bankroll: 25 }), risk: new RiskManager(() => s), getSettings: () => s, getFeeMeta: () => ({}), getMarkets: () => new Map([['T', { ticker: 'T', exchangeIndex }]]) });
  ex.shardPollMs = 1;
  return ex;
}

await test('a market carries the exchange it trades on, and the balance breakdown is read', () => {
  assert.equal(normalizeMarket({ ticker: 'A-1', exchange_index: 2 }).exchangeIndex, 2);
  assert.equal(normalizeMarket({ ticker: 'A-1' }).exchangeIndex, null);
  assert.deepEqual([...shardBalances({ balance_breakdown: [{ exchange_index: 0, balance: '25.5000' }] })], [[0, 25.5]]);
  assert.equal(shardBalances({ balance: 100 }), null);
});

await test('the transfer request matches Kalshi\'s documented shape (centicents, both shards)', async () => {
  let sent;
  const c = new KalshiClient({ signer: { sign: async () => ({}) }, fetchImpl: async (url, o) => { sent = { url, body: JSON.parse(o.body), method: o.method }; return { ok: true, status: 200, headers: { get: () => '' }, text: async () => '{"transfer_id":"x"}' }; } });
  await c.shardTransfer({ from: 0, to: 2, usd: 3.5 });
  assert.equal(sent.method, 'POST');
  assert.match(sent.url, /\/trade-api\/v2\/portfolio\/intra_exchange_instance_transfer$/);
  assert.deepEqual({ ...sent.body, client_transfer_id: undefined }, { source: 'event_contract', destination: 'event_contract', source_exchange_shard: 0, destination_exchange_shard: 2, amount: 35000, client_transfer_id: undefined });
});

await test('a key without the Transfers permission: a plain reason, and no order', async () => {
  const a = account({ 0: 25, 2: 0 });
  a.shardTransfer = async () => { throw new KalshiError('insufficient permissions', 403, {}); };
  const ex = executor(a);
  const e = await ex.ensureShardFunds('T', 4).then(() => null, (x) => x);
  assert.equal(e?.code, 'shard_transfer_refused');
  assert.match(await ex._explain(e), /Transfers permission/);
});

await test('enough cash on the market\'s exchange: nothing is moved', async () => {
  const a = account({ 0: 20, 2: 5 });
  await executor(a).ensureShardFunds('T', 4);
  assert.equal(a.calls.length, 0);
});

await test('short on that exchange: the shortfall plus one more order is moved, and it waits until it lands', async () => {
  const a = account({ 0: 25, 2: 0 }, { lag: 2 });
  const r = await executor(a).ensureShardFunds('T', 5);
  assert.equal(a.calls.length, 1);
  assert.deepEqual([a.calls[0].from, a.calls[0].to], [0, 2]);
  assert.ok(a.calls[0].usd >= 5.01 && a.calls[0].usd <= 10.02, `moved ${a.calls[0].usd}`);
  assert.ok(r.moved > 5 && a.cash.get(2) > 5);
});

await test('not enough anywhere, or still in flight: it refuses instead of sending the order', async () => {
  const poor = account({ 0: 1, 2: 1 });
  await assert.rejects(executor(poor).ensureShardFunds('T', 10), (e) => e.code === 'insufficient_balance');
  assert.equal(poor.calls.length, 0);
  const slow = account({ 0: 25 }, { lag: 99 });
  await assert.rejects(executor(slow).ensureShardFunds('T', 5), (e) => e.code === 'insufficient_shard_balance');
});

await test('switched off, or the exchange unknown: untouched', async () => {
  const a = account({ 0: 25 });
  await executor(a, { auto: false }).ensureShardFunds('T', 5);
  await executor(a, { exchangeIndex: null }).ensureShardFunds('T', 5);
  assert.equal(a.calls.length, 0);
});

await test('Challenge keeps the Balanced edge bar, needs a confirmation, and every style has its Turbo rules', () => {
  assert.equal(PRESETS.challenge.edge.minEdge, PRESETS.balanced.edge.minEdge);
  assert.equal(PRESETS.challenge.edge.minWinProb, PRESETS.balanced.edge.minWinProb);
  assert.ok(presetWarning('challenge') && presetWarning('sprint') && !presetWarning('balanced'));
  for (const k of Object.keys(PRESETS)) assert.ok(GROWTH[k], `GROWTH.${k}`);
  const s = applyPreset(structuredClone(DEFAULTS), 'challenge');
  assert.equal(detectPreset(s), 'challenge');
  const e = effectiveSettings(s, 25, 0);
  assert.ok(e.risk.maxTradePct <= 0.2000001 && e.risk.maxDrawdownPct <= 0.7000001, `${e.risk.maxTradePct} ${e.risk.maxDrawdownPct}`);
  assert.equal(DEFAULTS.style, 'balanced', 'never on by default');
});

await test('what the Challenge warning says is what the simulator shows', () => {
  const at = (realism) => summarize({ style: 'challenge', realism, start: 25, days: 15, target: 100 }, 300).pHit;
  const [full, half, none] = [at(1), at(0.5), at(0)];
  assert.ok(full > 0.4 && full < 0.65, `full edge ${full} ("about half")`);
  assert.ok(half > 0.1 && half < 0.3, `half edge ${half} ("about 1 in 6")`);
  assert.ok(none < 0.08, `no edge ${none} ("almost never")`);
});

await test('the right web-app download for each computer; none for phones', () => {
  assert.equal(webAppTarget('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0), 'Windows');
  assert.equal(webAppTarget('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0), 'macOS-AppleSilicon');
  assert.equal(webAppTarget('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)', 0), 'Linux-x64');
  assert.equal(webAppTarget('Mozilla/5.0 (Linux; Android 14)', 5), null);
  assert.equal(webAppTarget('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5), null); // iPad asking as a Mac
  assert.equal(webAppDownloadUrl('Windows', { hostname: 'okmantz.github.io', pathname: '/KALSHI-TRADING-BOT/' }), 'https://github.com/okmantz/KALSHI-TRADING-BOT/releases/download/web-app/Kalshi-Web-App-Windows.zip');
});

await test('the launchers and the workflow that builds the web app are in place', () => {
  const root = new URL('..', import.meta.url);
  for (const f of ['launchers/run_web.bat', 'launchers/run_web.sh', 'launchers/run_web.command', 'scripts/build-webapp.mjs']) assert.ok(existsSync(new URL(f, root)), f);
  assert.match(readFileSync(new URL('launchers/run_web.sh', root), 'utf8'), /desktop\/server\.mjs/);
  const wf = new URL('.github/workflows/web-cross-platform.yml', root);
  if (existsSync(wf)) assert.match(readFileSync(wf, 'utf8'), /build-webapp\.mjs/); // (hidden folders are not always pasted)
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
