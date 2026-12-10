// tests/engine2.mjs — tests for the v4 additions: V2 order path, niche sizing, risk throttles, data feeds, provenance, alerts, accounts.
// Synthetic inputs only prove the machinery; they say nothing about real-market performance.
import assert from 'node:assert/strict';
import { KalshiClient, snapPrice, parseFill, normalizePositions, normalizeV2Order } from '../js/kalshi.js';
import { nicheMap, clusterKey } from '../js/niche.js';
import { RiskManager } from '../js/risk.js';
import { DEFAULTS, PRESETS, applyPreset } from '../js/config.js';
import { parseOddsEvent } from '../js/sources.js';
import { stationCheck } from '../js/models/weather.js';
import { rainProbability } from '../js/models/rain.js';
import { sourcesFor, withHealth, FEEDS } from '../js/provenance.js';
import { Notifier, webhookKind } from '../js/alerts.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import fs from 'node:fs';
import { manualMarkdown, MANUAL } from '../js/manual.js';
import { createAccounts, passwordStrength, validEmail } from '../js/accounts.js';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} got ${a}`);
const settings = () => structuredClone(DEFAULTS);

// ---------------- V2 order mapping
const capture = () => {
  const calls = [];
  const f = async (url, o) => { calls.push({ url, method: o.method, body: o.body ? JSON.parse(o.body) : null }); return { ok: true, status: 200, text: async () => JSON.stringify({ order_id: 'o1', fill_count: '3.00', remaining_count: '0.00', average_fill_price: '0.4000', average_fee_paid: '0.02' }) }; };
  const signer = { sign: async () => ({}) };
  return { calls, c: new KalshiClient({ env: 'demo', signer, fetchImpl: f, rps: 1000 }) };
};
test('V2: buy YES = bid at p; sell YES = ask at p', async () => {
  const { calls, c } = capture();
  await c.placeOrder({ ticker: 'T', side: 'yes', action: 'buy', count: 3, price: 0.4 });
  await c.placeOrder({ ticker: 'T', side: 'yes', action: 'sell', count: 3, price: 0.4 });
  assert.ok(calls[0].url.endsWith('/portfolio/events/orders'));
  assert.equal(calls[0].body.side, 'bid'); assert.equal(calls[0].body.price, '0.4000'); assert.equal(calls[0].body.count, '3.00');
  assert.equal(calls[1].body.side, 'ask');
});
test('V2: buy NO @p = ask at 1-p; sell NO @p = bid at 1-p; result converted to the NO side', async () => {
  const { calls, c } = capture();
  const r = await c.placeOrder({ ticker: 'T', side: 'no', action: 'buy', count: 3, price: 0.6 });
  assert.equal(calls[0].body.side, 'ask'); assert.equal(calls[0].body.price, '0.4000');
  near(r.avgPrice, 0.6); // YES fill 0.40 → NO price 0.60
  await c.placeOrder({ ticker: 'T', side: 'no', action: 'sell', count: 1, price: 0.6 });
  assert.equal(calls[1].body.side, 'bid');
});
test('V2: IOC by default, reduce_only only on immediate orders, client id always present', async () => {
  const { calls, c } = capture();
  await c.placeOrder({ ticker: 'T', side: 'yes', action: 'sell', count: 1, price: 0.5, reduceOnly: true });
  await c.placeOrder({ ticker: 'T', side: 'yes', action: 'buy', count: 1, price: 0.5, tif: 'gtc', reduceOnly: true });
  assert.equal(calls[0].body.time_in_force, 'immediate_or_cancel'); assert.equal(calls[0].body.reduce_only, true);
  assert.equal(calls[1].body.time_in_force, 'good_till_canceled'); assert.equal(calls[1].body.reduce_only, undefined);
  assert.ok(calls[0].body.client_order_id && calls[0].body.client_order_id !== calls[1].body.client_order_id);
});
test('V2: rejects bad counts and prices before any network call', async () => {
  const { calls, c } = capture();
  await assert.rejects(() => c.placeOrder({ ticker: 'T', side: 'yes', count: 0, price: 0.5 }));
  await assert.rejects(() => c.placeOrder({ ticker: 'T', side: 'yes', count: 1, price: 1 }));
  assert.equal(calls.length, 0);
});
test('V2: a 404 on the new endpoint falls back to the legacy order once', async () => {
  const calls = [];
  const f = async (url, o) => { calls.push(url); if (url.includes('/events/orders')) return { ok: false, status: 404, text: async () => '{}' }; return { ok: true, status: 200, text: async () => JSON.stringify({ order: { order_id: 'L', fill_count: 2, status: 'executed' } }) }; };
  const c = new KalshiClient({ env: 'demo', signer: { sign: async () => ({}) }, fetchImpl: f, rps: 1000 });
  const r = await c.placeOrder({ ticker: 'T', side: 'yes', count: 2, price: 0.5 });
  assert.equal(r.api, 'legacy');
  await c.placeOrder({ ticker: 'T', side: 'yes', count: 2, price: 0.5 });
  assert.equal(calls.filter((u) => u.includes('/events/orders')).length, 1, 'does not retry V2 after the fallback');
});
test('snapPrice never moves against us and respects tick grids', () => {
  near(snapPrice(0.456, null, 'down'), 0.45); near(snapPrice(0.454, null, 'up'), 0.46); near(snapPrice(0.455, null), 0.46, 0.0101);
  const r = [{ start: '0', end: '0.1', step: '0.001' }, { start: '0.1', end: '0.9', step: '0.01' }, { start: '0.9', end: '1', step: '0.001' }];
  near(snapPrice(0.0453, r, 'down'), 0.045); near(snapPrice(0.0453, r, 'up'), 0.046);
  assert.ok(snapPrice(0.0001, null) >= 0.01 && snapPrice(5, null) <= 0.99);
});
test('parseFill / normalizePositions read both fixed-point and legacy shapes', () => {
  assert.deepEqual(parseFill({ fill_count_fp: '4.00', taker_fill_cost_dollars: '1.6000', taker_fees_dollars: '0.0700' }), { count: 4, cost: 1.6, fees: 0.07 });
  assert.deepEqual(parseFill({ fill_count: 2, taker_fill_cost: 80, taker_fees: 3 }), { count: 2, cost: 0.8, fees: 0.03 });
  assert.deepEqual(parseFill(null), { count: 0, cost: 0, fees: 0 });
  const p = normalizePositions({ market_positions: [{ ticker: 'A', position_fp: '5.00', market_exposure_dollars: '2.5' }, { ticker: 'B', position_fp: '-3.00' }, { ticker: 'C', position_fp: '0.00' }] });
  assert.equal(p.length, 2); assert.equal(p[0].side, 'yes'); assert.equal(p[0].count, 5); assert.equal(p[1].side, 'no'); assert.equal(p[1].count, 3);
});

// ---------------- niche allocator + clusters
const gate = (pass, skill = 0.03) => ({ pass, score: { skill }, paper: { n: 30, roi: 0.1, winRate: 0.6 } });
test('niche: probation → developing → proven → blocked', () => {
  const s = settings();
  const m = nicheMap({ settings: s, learned: { weather: { n: 3, k: 0.5 }, crypto: { n: 40, k: 0.4 }, sports: { n: 40, k: 0.05 }, rain: { n: 40, k: 0.9 } }, gates: { rain: gate(true, 0.05) } });
  assert.equal(m.weather.status, 'probation'); near(m.weather.mult, s.niche.probationMult);
  assert.equal(m.crypto.status, 'developing'); assert.ok(m.crypto.mult >= 0.5 && m.crypto.mult <= 1);
  assert.equal(m.sports.status, 'blocked'); assert.equal(m.sports.mult, 0);
  assert.equal(m.rain.status, 'proven'); assert.ok(m.rain.mult > 1 && m.rain.mult <= 1.25);
});
test('niche: switched off = full size; probation is smaller at Safe than Active', () => {
  const s = settings(); s.niche.enabled = false;
  assert.equal(nicheMap({ settings: s }).weather.mult, 1);
  const a = settings(), b = settings(); applyPreset(a, 'safe'); applyPreset(b, 'active');
  assert.ok(nicheMap({ settings: a }).weather.mult < nicheMap({ settings: b }).weather.mult);
});
test('clusterKey groups bets that move together', () => {
  const hi = { family: 'weather', features: { city: 'NYC', date: '2026-06-10' } }, rain = { family: 'rain', features: { city: 'NYC', date: '2026-06-10' } };
  assert.equal(clusterKey(hi), clusterKey(rain));
  assert.notEqual(clusterKey(hi), clusterKey({ family: 'weather', features: { city: 'CHI', date: '2026-06-10' } }));
  assert.equal(clusterKey({ family: 'sports', event: 'G1' }), clusterKey({ family: 'sports', event: 'G1' }));
});

// ---------------- risk
test('risk: losing streak pauses trading, then expires (hard-stop mode)', () => {
  const s = settings(); s.risk.hardStops = true; s.risk.streakPause = 3; s.risk.streakPauseMin = 10;
  const r = new RiskManager(() => s);
  const rows = [1, 2, 3].map((i) => ({ pnl: -1, closedAt: i }));
  r.noteTrades(rows, 1_000_000);
  assert.ok(r.pause.until > 1_000_000);
  r.noteTrades(rows, 1_000_001); // same streak must not re-extend
  assert.equal(r.pause.until, 1_000_000 + 600_000);
  r.noteTrades([{ pnl: -1, closedAt: 1 }, { pnl: 2, closedAt: 2 }, { pnl: -1, closedAt: 3 }], 2_000_000);
  assert.equal(r.pause.until, 1_000_000 + 600_000, 'a win in the window means no new pause');
});
test('risk: drawdown throttle shrinks size monotonically and floors', () => {
  const s = settings(); const r = new RiskManager(() => s);
  const t = (eq) => r.throttle({ peak: 1000, equity: eq });
  assert.equal(t(1000), 1);
  assert.ok(t(950) < 1 && t(900) < t(950));
  assert.ok(t(1) >= s.risk.ddThrottleFloor - 1e-9);
});
test('presets: Safe is strictly more conservative than Balanced, and Balanced than Active', () => {
  const g = (k) => { const s = settings(); applyPreset(s, k); return s; };
  const [a, b, c] = ['safe', 'balanced', 'active'].map(g);
  for (const key of ['kellyFraction', 'maxTradePct', 'maxClusterPct', 'dailyLossPct', 'maxDrawdownPct', 'maxTotalPct']) {
    const v = (s) => s.risk[key];
    assert.ok(v(a) !== undefined, `risk.${key} exists`);
    assert.ok(v(a) <= v(b) && v(b) <= v(c), `${key}: ${v(a)} <= ${v(b)} <= ${v(c)}`);
  }
  assert.ok(a.niche.probationMult < b.niche.probationMult && b.niche.probationMult < c.niche.probationMult);
});

// ---------------- data feeds & models
test('odds consensus: removes the bookmaker margin and averages books', () => {
  const ev = { home_team: 'A', away_team: 'B', commence_time: '2026-06-10T00:00:00Z', bookmakers: [
    { markets: [{ key: 'h2h', outcomes: [{ name: 'A', price: 1.5 }, { name: 'B', price: 2.8 }] }] },
    { markets: [{ key: 'h2h', outcomes: [{ name: 'A', price: 1.6 }, { name: 'B', price: 2.5 }] }] }] };
  const o = parseOddsEvent(ev);
  assert.equal(o.books, 2); near(o.homeP + o.awayP + o.drawP, 1, 1e-9); assert.ok(o.homeP > 0.6 && o.homeP < 0.66);
  assert.equal(parseOddsEvent({ home_team: 'A', away_team: 'B', bookmakers: [] }), null);
});
test('station check: reads the market rules, flags the wrong airport', () => {
  const nyc = { key: 'NYC', station: 'KNYC' };
  assert.equal(stationCheck({ rules: 'Based on the NWS climate report for Central Park, NY.' }, nyc), 'match');
  assert.equal(stationCheck({ rules: 'Highest temperature recorded at some station.' }, nyc), 'unknown');
  const dal = { key: 'DAL', station: 'KDFW' };
  assert.equal(stationCheck({ rules: 'Measured at Dallas Love Field (KDAL).' }, dal), 'mismatch');
});
test('rain probability: never exactly 0 or 1, rises with the wet share, threshold honoured', () => {
  const dry = rainProbability(Array(100).fill(0), 0.01), wet = rainProbability(Array(100).fill(0.5), 0.01);
  assert.ok(dry.p > 0 && dry.p < 0.02); assert.ok(wet.p < 1 && wet.p > 0.98);
  const half = rainProbability([...Array(50).fill(0), ...Array(50).fill(0.2)], 0.01); near(half.p, 0.5, 0.01);
  assert.equal(rainProbability([0.05, 0.2], 0.1).k, 1);
  assert.equal(rainProbability([], 0.01), null);
  assert.ok(half.se >= 0.07);
});

// ---------------- provenance
test('provenance: every family cites feeds with links, always includes Kalshi, merges health', () => {
  const base = { series: 'KXHIGHNY', features: { city: 'NYC', station: 'KNYC', stationCheck: 'match', src: 'ecmwf+gfs+NWS', obs: 71, lat: 40.7, lon: -74 } };
  for (const fam of ['weather', 'rain', 'crypto', 'sports', 'calibration']) {
    const list = sourcesFor({ ...base, family: fam, features: { ...base.features, coin: 'BTC', league: 'NBA', rule: '0.80-0.85', n: 50 } });
    assert.ok(list.length >= 2 && list.some((s) => s.key === 'kalshi' || s.key === 'lab'), fam);
    for (const s of list) { assert.ok(s.name && s.detail, fam); assert.ok(/^https?:|^#/.test(s.url), `${fam}:${s.url}`); }
  }
  const w = sourcesFor({ ...base, family: 'weather' });
  assert.equal(w.find((s) => s.key === 'nws-obs').used, true);
  assert.equal(withHealth(w, { nws: { ok: true } }).find((s) => s.key === 'nws').health.ok, true);
  assert.ok(FEEDS.length >= 8 && FEEDS.every((f) => f.url.startsWith('http') && f.name));
});

// ---------------- alerts
test('alerts: webhook formats, batching and failure isolation', async () => {
  assert.equal(webhookKind('https://discord.com/api/webhooks/1/x'), 'discord');
  assert.equal(webhookKind('https://hooks.slack.com/services/x'), 'slack');
  assert.equal(webhookKind('https://ntfy.sh/mytopic'), 'ntfy');
  assert.equal(webhookKind('https://example.com/h'), 'json');
  const got = [];
  const n = new Notifier({ url: 'https://ntfy.sh/t', minGapMs: 5, send: async (x) => got.push(x) });
  n.push('trade', 'bought'); n.push('error', 'oops');
  await n.flush();
  assert.equal(got.length, 1); assert.ok(got[0].text.includes('bought') && got[0].text.includes('oops'));
  assert.equal(new Notifier({}).enabled, false);
  const bad = new Notifier({ url: 'https://example.com/h', fetchImpl: async () => { throw new Error('down'); } });
  bad.push('info', 'x'); await bad.flush(); // must not throw
  const posts = [];
  const d = new Notifier({ url: 'https://discord.com/api/webhooks/1/x', fetchImpl: async (u, i) => { posts.push(JSON.parse(i.body)); return { ok: true }; } });
  d.push('info', 'hi'); await d.flush(); assert.ok(posts[0].content.includes('hi'));
});

// ---------------- accounts
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), dump: () => [...m.values()].join('|') }; };
test('accounts: create, sign in, wrong password, vault is ciphertext', async () => {
  const st = mem(), A = createAccounts({ storage: st, session: mem(), iter: 1000 });
  assert.ok(validEmail('a@b.co') && !validEmail('nope'));
  assert.equal(passwordStrength('abc').ok, false); assert.equal(passwordStrength('Corr3ct-horse!').ok, true);
  await assert.rejects(() => A.create('x@y.com', 'weak'), /stronger/);
  const s = await A.create('Me@Example.com', 'Corr3ct-horse!');
  await A.writeVault(s, { keyId: 'KID123', pem: '-----BEGIN PRIVATE KEY-----SECRETSECRET' });
  assert.ok(!st.dump().includes('SECRETSECRET') && !st.dump().includes('KID123'), 'plaintext must never be stored');
  await assert.rejects(() => A.create('me@example.com', 'Another-Str0ng!'), /already exists/);
  await assert.rejects(() => A.signIn('me@example.com', 'wrong-password1!'), /incorrect/);
  const s2 = await A.signIn('ME@example.com', 'Corr3ct-horse!');
  assert.equal((await A.readVault(s2)).keyId, 'KID123');
  assert.equal((await A.restore()).email, 'me@example.com');
  A.signOut(); assert.equal(await A.restore(), null);
});
test('accounts: lockout after repeated failures, password change keeps the vault, backup/restore works', async () => {
  const st = mem(), A = createAccounts({ storage: st, session: mem(), iter: 1000 });
  const s = await A.create('a@b.com', 'Corr3ct-horse!'); await A.writeVault(s, { keyId: 'K' });
  const s2 = await A.changePassword(s, 'Corr3ct-horse!', 'N3w-Passphrase!!');
  assert.equal((await A.readVault(s2)).keyId, 'K');
  await assert.rejects(() => A.signIn('a@b.com', 'Corr3ct-horse!'));
  await A.signIn('a@b.com', 'N3w-Passphrase!!');
  const bak = A.exportAccount(s2);
  const st2 = mem(), B = createAccounts({ storage: st2, session: mem(), iter: 1000 });
  await B.importAccount(bak);
  const s3 = await B.signIn('a@b.com', 'N3w-Passphrase!!');
  assert.equal((await B.readVault(s3)).keyId, 'K');
  for (let i = 0; i < 3; i++) await assert.rejects(() => A.signIn('a@b.com', 'bad-guess-1234!'));
  await assert.rejects(() => A.signIn('a@b.com', 'N3w-Passphrase!!'), /Too many attempts/);
  await assert.rejects(() => B.importAccount('{"nope":1}'), /not a backup/);
});


// ---------------- manual
test('manual: docs/USER-MANUAL.md is in sync with js/manual.js (run `npm run manual`)', () => {
  assert.equal(fs.readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8'), manualMarkdown());
  assert.ok(MANUAL.length >= 10 && MANUAL.every((x) => x.title && x.blocks.length));
});
test('manual: the style table is generated from the real presets', () => {
  const md = manualMarkdown();
  for (const k of ['safe', 'balanced', 'active']) assert.ok(md.includes(Math.round(PRESETS[k].edge.minWinProb * 100) + '%'));
});
// ---------------- live pipeline end-to-end against the simulated exchange (real code path, fake Kalshi)
async function liveEngine(seed, tweak = () => {}) {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed });
  const s = demoSettings(DEFAULTS); s.mode = 'live'; s.autoTrade = true; s.exec.minHoldSec = 0; tweak(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.useDemoAccount(); eng.running = true;
  const step = async (n) => { let i = 0; for (let m = 0; m < n * 2; m += 2) { t += 120_000; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); } };
  return { eng, world, s, step, clock: () => t };
}
test('live: nothing is ever sent until armed', async () => {
  const { eng, world, step } = await liveEngine('unarmed');
  await step(60);
  assert.equal(eng.s.liveArmed, false);
  assert.equal(world.account.orders.size, 0, 'no orders reach the exchange while disarmed');
  assert.equal(eng.ledger.stats().n, 0);
});
test('live: unproven models trade only on the paper proving ground; real orders start once the gate is passed', async () => {
  const { eng, world, step } = await liveEngine('armed');
  eng.s.edge.probationLive = false; // strict mode: no small real "learning bets" either
  const b = await eng.armLive();
  assert.ok(b.cash > 0 && eng.s.liveArmed);
  assert.ok(eng.ledger.snapshot(eng.markets, 0).equity > 0, 'live ledger starts from the real balance');
  await step(120);
  assert.equal(world.account.orders.size, 0, 'no real orders while no model has passed the gate');
  assert.ok(eng.ledgers.paper.positions.size + eng.ledgers.paper.stats().n > 0, 'the proving ground collected simulated trades');
  assert.equal(eng.ledgers.live.stats().n, 0);
  // pretend every family has now earned the gate (the statistics themselves are tested in run.mjs)
  eng.refreshGates = () => {};
  for (const f of Object.keys(eng.gates)) eng.gates[f] = { ...eng.gates[f], pass: true };
  await step(120);
  const orders = [...world.account.orders.values()];
  assert.ok(orders.length >= 1, 'orders reached the (simulated) exchange once trusted');
  assert.ok(orders.every((o) => o.cid), 'every order carries a client id');
  assert.ok(eng.ledgers.live.stats().n + eng.ledgers.live.positions.size >= 1, 'fills were recorded in the live ledger');
});
test('live: learning bets — unproven strategies place small REAL orders, each under the learning cap, never more than the open limit', async () => {
  const { eng, world, step } = await liveEngine('learning');
  eng.s.risk.probationMaxUsd = 2; eng.s.risk.probationMaxOpen = 3;
  await eng.armLive();
  await step(120);
  const buys = eng.ledgers.live.fills.filter((f) => f.type === 'buy');
  assert.ok(world.account.orders.size >= 1 && buys.length >= 1, 'learning bets reached the (simulated) exchange');
  for (const f of buys) assert.ok(f.price * f.count + (f.fee || 0) <= 2 + 0.02, `each learning bet ≤ $2 (got $${(f.price * f.count).toFixed(2)})`);
  const open = [...eng.ledgers.live.positions.values()].filter((p) => p.tag === 'learning').length;
  assert.ok(open <= 3, `at most 3 open learning bets (got ${open})`);
  assert.ok([...eng.ledgers.live.positions.values()].every((p) => p.tag === 'learning'), 'every unproven-strategy position is tagged as a learning bet');
  assert.ok(eng.ledgers.paper.fills.length > 0, 'the paper proving ground keeps collecting evidence too');
});
test('live: kill switch cancels resting orders and blocks new ones', async () => {
  const { eng, world, step } = await liveEngine('kill');
  await eng.armLive(); eng.refreshGates = () => {}; for (const f of Object.keys(eng.gates)) eng.gates[f] = { ...eng.gates[f], pass: true };
  await step(30);
  const before = world.account.orders.size;
  assert.ok(before >= 1, 'precondition: the bot was trading');
  await eng.killSwitch('test');
  assert.ok(eng.risk.kill.on);
  await step(30);
  assert.equal(world.account.orders.size, before, 'no new orders after the kill switch');
  assert.ok([...world.account.orders.values()].every((o) => o.status !== 'resting'), 'nothing left resting');
});
test('verifyOrderPath: demo-only; places then cancels a 1¢ order and leaves nothing resting', async () => {
  const { eng, world } = await liveEngine('verify');
  const steps = await eng.verifyOrderPath();
  assert.ok(steps.every((x) => x.ok), JSON.stringify(steps.filter((x) => !x.ok)));
  assert.ok(steps.length >= 4);
  const o = [...world.account.orders.values()];
  assert.equal(o.length, 1); assert.equal(o[0].status, 'canceled'); assert.equal(world.account.positions.size, 0);
  const real = new Engine({ settings: { ...structuredClone(DEFAULTS), env: 'prod' }, store: new MemStore() });
  real.signer = { sign: async () => ({}) };
  const r2 = await real.verifyOrderPath();
  assert.equal(r2[r2.length - 1].ok, false); assert.match(r2[r2.length - 1].detail, /never on a real-money/);
});
test('live: paused exchange blocks orders cleanly', async () => {
  const { eng, world, step } = await liveEngine('paused');
  await eng.armLive(); eng.refreshGates = () => {}; for (const f of Object.keys(eng.gates)) eng.gates[f] = { ...eng.gates[f], pass: true }; world.exchange.trading = false; eng.executor._ex = null;
  await step(40);
  assert.equal(world.account.orders.size, 0);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
