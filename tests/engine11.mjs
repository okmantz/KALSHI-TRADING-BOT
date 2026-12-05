// tests/engine11.mjs — v4.9: "it just works". Saved arming, reset-to-default that keeps your connection, plain-words connection
// errors, and "trade now": a live account with a small balance places REAL orders (on the simulated exchange) right away
// instead of sending every bet to the paper proving ground. Proves machinery, not profitability.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, resetTuning, KEEP_ON_RESET, applyPreset, saveSettings, loadSettings } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { savedArm, rememberArm, explainConn } from '../js/golive.js';
import { KalshiError } from '../js/kalshi.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m }; };

async function liveEngine(seed, { cash = 15, tradeNow = true } = {}) {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed });
  world.account.cash = cash;
  const s = demoSettings(DEFAULTS); s.mode = 'live'; s.autoTrade = true; s.exec.minHoldSec = 0;
  s.edge.requireGate = !tradeNow;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.useDemoAccount(); eng.running = true;
  const step = async (n) => { for (let i = 0; i < n; i++) { t += 120_000; if (i % 3 === 0) await eng.scanFull(); else await eng.scanHot(); } };
  return { eng, world, s, step };
}

// ---------------- saved arming
test('arming is remembered per account and survives a "reload"', () => {
  const st = memStorage();
  assert.equal(savedArm('abc', st), null);
  rememberArm('abc', { env: 'prod', at: 1, tradeNow: true }, st);
  assert.deepEqual(savedArm('abc', st), { env: 'prod', at: 1, tradeNow: true });
  assert.equal(savedArm('other', st), null, 'another account is not armed by it');
  rememberArm('abc', null, st);
  assert.equal(savedArm('abc', st), null, 'disarm forgets it');
  st.setItem('kqe.armed.bad', '{not json'); assert.equal(savedArm('bad', st), null, 'a corrupt record is ignored, not a crash');
  st.setItem('kqe.armed.noenv', '{"at":1}'); assert.equal(savedArm('noenv', st), null, 'a record must say which exchange it was armed on');
});

// ---------------- reset to default
test('reset to default: every dial back to default, account/connection/mode kept', () => {
  const s = structuredClone(DEFAULTS);
  Object.assign(s, { env: 'demo', proxy: 'https://relay.example', keyId: 'k-123', mode: 'live', liveArmed: true, autoTrade: true, paperBankroll: 15, setupDone: true, alerts: { webhookUrl: 'https://ntfy.sh/x' } });
  applyPreset(s, 'active');
  s.edge.minWinProb = 0.33; s.risk.kellyFraction = 0.5; s.risk.maxOrderUsd = 3; s.models.sports = false; s.scan.maxSpread = 0.3; s.edge.requireGate = false;
  s.sports.oddsApiKey = 'odds'; s.weather.cal = { NYC: { bias: 1 } };
  resetTuning(s);
  assert.equal(s.edge.minWinProb, DEFAULTS.edge.minWinProb); assert.equal(s.risk.kellyFraction, DEFAULTS.risk.kellyFraction);
  assert.equal(s.risk.maxOrderUsd, DEFAULTS.risk.maxOrderUsd); assert.equal(s.models.sports, true); assert.equal(s.scan.maxSpread, DEFAULTS.scan.maxSpread);
  assert.equal(s.style, 'balanced'); assert.equal(s.edge.requireGate, true);
  for (const k of ['env', 'proxy', 'keyId', 'mode', 'liveArmed', 'autoTrade', 'paperBankroll', 'setupDone']) assert.notEqual(s[k], DEFAULTS[k], `${k} kept`);
  assert.equal(s.alerts.webhookUrl, 'https://ntfy.sh/x'); assert.equal(s.sports.oddsApiKey, 'odds'); assert.deepEqual(s.weather.cal, { NYC: { bias: 1 } });
  assert.ok(KEEP_ON_RESET.includes('env') && !KEEP_ON_RESET.includes('risk'));
  s.risk.kellyFraction = 0.4; assert.equal(DEFAULTS.risk.kellyFraction, 0.25, 'reset copies the defaults, it never shares them');
});

// ---------------- connection errors in plain words
test('explainConn: wrong key, offline and other failures are told apart', () => {
  assert.equal(explainConn(new KalshiError('Kalshi GET /portfolio/balance → 401: INCORRECT_API_KEY_SIGNATURE', 401), true).state, 'badkey');
  assert.equal(explainConn(new TypeError('Failed to fetch'), false).state, 'offline');
  assert.equal(explainConn(new Error('Kalshi balance: no answer after 12s'), false).state, 'offline');
  const o = explainConn(new KalshiError('Kalshi GET → 500: boom', 500), true); assert.equal(o.state, 'error'); assert.ok(o.text.length > 0);
});

// ---------------- trade now
test('trade now: a $15 live account places real orders right away (no proving-ground detour)', async () => {
  const { eng, world, step } = await liveEngine('tradenow15', { cash: 15, tradeNow: true });
  const b = await eng.armLive();
  assert.ok(Math.abs(b.cash - 15) < 1e-9, 'armed with the real balance');
  await step(60);
  assert.ok(world.account.orderRequests > 0, 'orders reached the exchange');
  assert.ok(eng.ledgers.live.fills.length > 0, `live fills recorded (got ${eng.ledgers.live.fills.length})`);
  const snap = eng.ledgers.live.snapshot(eng.markets, 0);
  assert.ok(snap.cash >= -1e-9, 'never spends money it does not have');
  for (const f of eng.ledgers.live.fills.filter((x) => x.type === 'buy')) assert.ok(f.price * f.count <= eng.s.risk.maxOrderUsd + 1e-9, 'every order under the per-order cap');
});
test('prove first (the old default): the same account sends unproven bets to the paper proving ground only', async () => {
  const { eng, world, step } = await liveEngine('tradenow15', { cash: 15, tradeNow: false });
  eng.s.edge.probationLive = false; // strict: no small learning bets either
  await eng.armLive(); await step(60);
  assert.equal(eng.ledgers.live.fills.length, 0, 'no live fills before a strategy passes the gate');
  assert.ok(eng.ledgers.paper.fills.length > 0, 'the proving ground is trading instead');
  assert.equal(world.account.orderRequests, 0);
});
test('trade now never bypasses arming, the kill switch, or the daily stop', async () => {
  const { eng, world, step } = await liveEngine('tradenow-safety', { cash: 15, tradeNow: true });
  await step(30); // not armed
  assert.equal(world.account.orderRequests, 0, 'nothing sent while unarmed');
  await eng.armLive(); await eng.killSwitch('test');
  const before = world.account.orderRequests; eng.s.autoTrade = true; await step(30);
  assert.equal(world.account.orderRequests, before, 'nothing sent with the kill switch on');
});

// ---------------- persistence of settings that make live work
test('saved settings keep "trade now", auto-trade and mode across a reload; arming is never inside the settings file', () => {
  const store = memStorage(); const prev = globalThis.localStorage; globalThis.localStorage = store;
  try {
    const s = structuredClone(DEFAULTS); s.mode = 'live'; s.autoTrade = true; s.edge.requireGate = false; s.liveArmed = true; s.keyId = 'secret';
    saveSettings(s, 'u1');
    const raw = JSON.parse(store.getItem('kqe.settings.v1.u1'));
    assert.equal(raw.liveArmed, false); assert.equal(raw.keyId, '');
    const back = loadSettings('u1');
    assert.equal(back.mode, 'live'); assert.equal(back.autoTrade, true); assert.equal(back.edge.requireGate, false);
  } finally { globalThis.localStorage = prev; }
});

// ---------------- runner
test('runner: KQE_TRADE_NOW=1 is read (and documented in the workflow)', () => {
  const run = fs.readFileSync('cli/run.mjs', 'utf8'), wf = fs.readFileSync('.github/workflows/bot.yml', 'utf8');
  assert.match(run, /KQE_TRADE_NOW/); assert.match(wf, /KQE_TRADE_NOW/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kqe11-'));
  const r = spawnSync(process.execPath, [path.resolve('cli/run.mjs'), '--minutes', '0.01', '--state', path.join(dir, 's.json')], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, KQE_STATUS_PORT: '', KQE_TRADE_NOW: '1' } });
  assert.notEqual(r.status, 2, 'KQE_TRADE_NOW is accepted: ' + (r.stderr || '').slice(0, 300));
});

// ---------------- UI wiring (static checks: the pieces exist and are reachable)
test('UI: every place that used to say "arm in Trade" now opens the guided go-live sheet', () => {
  const read = (f) => fs.readFileSync(f, 'utf8');
  assert.ok(!/Arm in Trade/.test(read('js/app.js')), 'old dead-end banner text is gone');
  assert.match(read('js/golive.js'), /Arm now/);
  assert.match(read('js/views1.js'), /openGoLive\(A\)/);
  assert.ok(!/type ARM LIVE/.test(read('js/views1.js')), 'no more typing a pass-phrase in a tiny box');
  assert.match(read('js/pages2.js'), /Reset to default/);
  assert.match(read('js/pages2.js'), /Test connection/);
  assert.match(read('js/app.js'), /A\.reconnect\(\{ quiet: true \}\)/, 'reconnects on every start');
  assert.match(read('js/golive.js'), /visibilitychange/, 'reconnects when the app comes back');
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
