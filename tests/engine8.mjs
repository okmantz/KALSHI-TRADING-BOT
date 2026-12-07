// tests/engine8.mjs — v4.6: your trades, history and learning survive a refresh, per account; signing back in works.
// Offline (in-memory stores and storage). The headless-browser version of the same story is in tests/ui-smoke.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS } from '../js/config.js';
import { createDemoWorld, demoSettings, mergeDemoSettings } from '../js/demo.js';
import { createAccounts } from '../js/accounts.js';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

// ---------------------------------------------------------------- demo settings survive a refresh
test('mergeDemoSettings: no saved settings = plain demo settings', () => {
  assert.deepEqual(mergeDemoSettings(DEFAULTS, null), demoSettings(DEFAULTS));
});
test('mergeDemoSettings: your bankroll, style, risk and auto-trade come back; the simulator\'s fixed settings do not drift', () => {
  const first = mergeDemoSettings(DEFAULTS, null);
  first.paperBankroll = 25; first.autoTrade = true; first.style = 'active'; first.risk.kellyFraction = 0.2;
  const saved = JSON.parse(JSON.stringify({ ...first, liveArmed: true })); // what saveSettings → loadSettings round-trips
  let s = mergeDemoSettings(DEFAULTS, saved);
  for (let i = 0; i < 5; i++) s = mergeDemoSettings(DEFAULTS, JSON.parse(JSON.stringify(s))); // five refreshes
  assert.equal(s.paperBankroll, 25); assert.equal(s.autoTrade, true); assert.equal(s.style, 'active'); assert.equal(s.risk.kellyFraction, 0.2);
  assert.equal(s.liveArmed, false, 'never armed on load');
  assert.equal(s.env, 'demo'); assert.equal(s.proxy, '');
  assert.deepEqual(s.weather.sigmaByLeadDays, demoSettings(DEFAULTS).weather.sigmaByLeadDays, 'the 0.7 demo forecast scale is applied once, not once per refresh');
  assert.deepEqual(s.scan, demoSettings(DEFAULTS).scan);
});

// ---------------------------------------------------------------- engine state survives a new Engine on the same store
async function demoEngine(store, settings) {
  const world = createDemoWorld({ now: () => Date.now(), seed: 'kqe-persist-test' });
  const e = new Engine({ settings, store, fetchImpl: world.fetchImpl, now: () => Date.now(), demo: true });
  await e.init();
  return e;
}
test('demo engine: trades, predictions and learned state are restored by a fresh engine on the same store (= a page refresh)', async () => {
  const store = new MemStore();
  const s = demoSettings(DEFAULTS); s.paperBankroll = 25;
  const a = await demoEngine(store, s);
  a.ledger.buy({ ticker: 'KXTEST-1', side: 'yes', count: 3, price: 0.4, fee: 0.06, meta: { family: 'weather' } });
  const row = { id: 'p1', ticker: 'KXTEST-1', family: 'weather', ts: Date.now(), q: 0.4, pRaw: 0.55, closeMs: Date.now() + 3600_000 };
  await store.put('predictions', row.id, row);
  a.stack = { weather: { w: [0.6, 0.4] } };
  const cashBefore = a.ledger.snapshot(a.markets, Date.now()).cash;
  await a.persist(true);
  const b = await demoEngine(store, s); // "refresh"
  assert.equal(b.ledger.snapshot(b.markets, Date.now()).cash, cashBefore, 'cash after the buy is restored');
  assert.ok(JSON.stringify(b.ledger).includes('KXTEST-1'), 'the open position is restored');
  assert.equal(b.preds.length, 1, 'the prediction log (what learning trains on) is restored');
  assert.deepEqual(b.stack, a.stack, 'learned stacking weights are restored');
});
test('demo engine never saves or restores its practice "live" book (the simulated exchange behind it is rebuilt on load)', async () => {
  const store = new MemStore();
  const a = await demoEngine(store, demoSettings(DEFAULTS));
  await a.persist(true);
  assert.equal(await store.get('kv', 'ledger:live'), undefined);
  assert.ok(await store.get('kv', 'ledger:paper'));
});
test('a trade is saved within a moment, not at the next 20-second save (a refresh right after a fill keeps it)', async () => {
  const store = new MemStore();
  const e = await demoEngine(store, demoSettings(DEFAULTS));
  await e.persist(true); // the periodic save just ran, so the 20 s throttle is closed
  e.ledger.buy({ ticker: 'KXFAST-1', side: 'no', count: 2, price: 0.3, fee: 0.03, meta: {} });
  e.logMsg('trade', 'PAPER BUY NO 2 KXFAST-1');
  const saved = async () => JSON.stringify(await store.get('kv', 'ledger:paper')).includes('KXFAST-1');
  for (const end = Date.now() + 5_000; Date.now() < end && !(await saved()); ) await new Promise((r) => setTimeout(r, 25)); // well inside the 20 s throttle
  assert.ok(await saved());
});
test('real engine still saves both books', async () => {
  const store = new MemStore();
  const e = new Engine({ settings: structuredClone(DEFAULTS), store, fetchImpl: async () => { throw new Error('offline'); } });
  await e.init(); await e.persist(true);
  assert.ok(await store.get('kv', 'ledger:paper')); assert.ok(await store.get('kv', 'ledger:live'));
});

// ---------------------------------------------------------------- the app wires it up
test('app.js: demo uses its own per-account persistent store + settings, restores the last mode, flushes on hide', () => {
  const src = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(src, /const demoNs = \(ns \|\| 'main'\) \+ '\.demo'/);
  assert.match(src, /openStore\(\{ ns: demoNs \}\)/);
  assert.doesNotMatch(src, /store: new MemStore\(\), fetchImpl: world\.fetchImpl/, 'the demo must not run on a throw-away store');
  assert.match(src, /mergeDemoSettings\(DEFAULTS, hasSavedSettings\(demoNs\)/);
  assert.match(src, /else if \(A\.engine === demo\) saveDemo\(\)/);
  assert.match(src, /lastMode === 'demo'/);
  assert.match(src, /visibilitychange/); assert.match(src, /pagehide/);
  assert.match(src, /navigator\.storage\?\.persist/);
});

// ---------------------------------------------------------------- signing back in
test('accounts: "keep me signed in" on create survives closing the tab (new sessionStorage)', async () => {
  const st = mem(), A = createAccounts({ storage: st, session: mem(), iter: 1000 });
  await A.create('owen@example.com', 'Tr4ding-Engine!', { remember: true });
  const B = createAccounts({ storage: st, session: mem(), iter: 1000 }); // reopened browser: same localStorage, empty sessionStorage
  const s = await B.restore();
  assert.equal(s?.email, 'owen@example.com');
});
test('accounts: without "remember", a new tab asks again (unchanged behaviour)', async () => {
  const st = mem(), A = createAccounts({ storage: st, session: mem(), iter: 1000 });
  await A.create('owen@example.com', 'Tr4ding-Engine!');
  assert.equal(await createAccounts({ storage: st, session: mem(), iter: 1000 }).restore(), null);
});
test('accounts: an email that is not in this browser says so (not "wrong password")', async () => {
  const A = createAccounts({ storage: mem(), session: mem(), iter: 1000 });
  await assert.rejects(() => A.signIn('owen@example.com', 'Tr4ding-Engine!'), (e) => e.code === 'nouser' && /No accounts exist in this browser/.test(e.message));
  await A.create('owen@example.com', 'Tr4ding-Engine!');
  await assert.rejects(() => A.signIn('0wen@example.com', 'Tr4ding-Engine!'), (e) => e.code === 'nouser' && /No account with this email/.test(e.message));
});
test('accounts: email case/spaces and a stray trailing space on the password still sign in; a wrong password does not', async () => {
  const A = createAccounts({ storage: mem(), session: mem(), iter: 1000 });
  await A.create('owen@example.com', 'Tr4ding-Engine!');
  assert.equal((await A.signIn('  Owen@Example.COM ', 'Tr4ding-Engine! ')).email, 'owen@example.com');
  await assert.rejects(() => A.signIn('owen@example.com', 'tr4ding-engine!'), (e) => e.code === 'bad' && /incorrect/.test(e.message));
});
test('authui: password fields are never auto-capitalised/auto-corrected and "keep me signed in" is offered on both forms', () => {
  const src = fs.readFileSync(new URL('../js/authui.js', import.meta.url), 'utf8');
  assert.match(src, /autocapitalize: 'off', autocorrect: 'off'/);
  assert.match(src, /accounts\.create\(email\.value, pw\.value, \{ adoptLegacy: hasLegacy, remember \}\)/);
  assert.doesNotMatch(src, /mode === 'in' \? h\('label', \{ class: 'chk' \}/);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
