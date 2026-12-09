// tests/engine22.mjs — v6.6: things that could cost money (false arbitrage, selling your own bets, a rounded thermometer reading treated as exact,
// paying to stay busy) and connections that give up too easily. Offline; nothing here says any strategy makes money.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { findArbs, ladderKey } from '../js/arb.js';
import { Executor } from '../js/executor.js';
import { Ledger } from '../js/portfolio.js';
import { RiskManager } from '../js/risk.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, migrateSettings, SETTINGS_VERSION } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { obsBoundsF } from '../js/models/weather.js';
import { snowRange } from '../js/models/snow.js';
import { feedLagSe } from '../js/models/sports.js';
import { Signer, parsePem } from '../js/auth.js';
import { KalshiClient } from '../js/kalshi.js';
import { Sources } from '../js/sources.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const HOUR = 3600_000;
const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });

// ------------------------------------------------------------------ arbitrage
const spread = (suffix, floor, bid, ask, yesSub) => ({ ticker: `KXNBASPREAD-26DEC07LALBOS-${suffix}`, event: 'KXNBASPREAD-26DEC07LALBOS', series: 'KXNBASPREAD', strikeType: 'greater', floor, cap: null, bid, ask, bidSize: 100, askSize: 100, title: 'Lakers at Celtics spread', yesSub, closeMs: 1 });
test('two teams’ spreads in one event are never paired as arbitrage (both legs could lose)', () => {
  const lal = spread('LAL3', 3.5, 0.18, 0.20, 'Los Angeles L wins by over 3.5 points'), bos = spread('BOS6', 6.5, 0.60, 0.62, 'Boston wins by over 6.5 points');
  assert.notEqual(ladderKey(lal), ladderKey(bos));
  assert.deepEqual(findArbs([lal, bos], () => ({})), []);
});
test('a real ladder violation on ONE team is still found', () => {
  const lo = spread('BOS3', 3.5, 0.18, 0.20, 'Boston wins by over 3.5 points'), hi = spread('BOS6', 6.5, 0.60, 0.62, 'Boston wins by over 6.5 points');
  assert.equal(ladderKey(lo), ladderKey(hi));
  const [a] = findArbs([lo, hi], () => ({}));
  assert.equal(a.kind, 'ladder'); assert.ok(a.profit > 0);
});

// ------------------------------------------------------------------ exits
const exitRig = (pos, pred) => {
  const ledger = new Ledger({ bankroll: 100 }), s = structuredClone(DEFAULTS), now = 10 * HOUR;
  ledger.positions.set('T|yes', { ticker: 'T', side: 'yes', count: 10, cost: 3, fees: 0, openedAt: 0, ...pos });
  const ex = new Executor({ ledger, risk: new RiskManager(() => s), getSettings: () => s, getClient: () => ({}), getFeeMeta: () => ({}), now: () => now });
  return ex.manageExits(new Map([['T', { ticker: 'T', series: 'X', bid: 0.5, ask: 0.52 }]]), new Map([['T', { p: 0.2, se: 0.05, ts: now, ...pred }]])).then(() => ledger.positions.has('T|yes'));
};
test('the bot sells its own position when the price is far above its estimate…', async () => assert.equal(await exitRig({}, {}), false));
test('…but never one you placed yourself', async () => { assert.equal(await exitRig({ adopted: true, tag: 'outside' }, {}), true); });
test('…never on a research-only estimate, and never on a stale one', async () => {
  assert.equal(await exitRig({}, { tradeable: false }), true);
  assert.equal(await exitRig({}, { ts: 10 * HOUR - 20 * 60_000 }), true);
});

// ------------------------------------------------------------------ weather / snow / sports accuracy
test('a whole-°C reading stands for every °F that rounds to it; a reading with tenths is precise', () => {
  assert.deepEqual(obsBoundsF(69.8), [69, 70]); // 21 °C
  assert.deepEqual(obsBoundsF(32), [32, 32]); // 0 °C: 31 °F is -0.56 °C → -1, 33 °F is 0.56 °C → 1
  assert.deepEqual(obsBoundsF(70.0), [70, 70]); // 21.1 °C
  for (let f = -20; f <= 115; f++) { const c = Math.round((f - 32) / 1.8); const [lo, hi] = obsBoundsF(c * 1.8 + 32); assert.ok(lo <= f && f <= hi, `${f} °F → ${c} °C → ${lo}..${hi}`); }
});
test('snow strikes follow the 0.1-inch reporting step', () => {
  assert.deepEqual(snowRange('greater', [2, Infinity]), [2.05, Infinity]); // "more than 2" = 2.1 or more
  assert.deepEqual(snowRange('greater_or_equal', [2, Infinity]), [1.95, Infinity]);
  assert.deepEqual(snowRange('between', [2, 4]), [1.95, 4.05]);
});
test('the live-score delay adds real uncertainty late in a close game and almost none early or in a blowout', () => {
  const close = feedLagSe('NBA', { mu: 1, s: 2 }), early = feedLagSe('NBA', { mu: 1, s: 12 }), blowout = feedLagSe('NBA', { mu: 25, s: 3 });
  assert.ok(close > 0.2, String(close)); assert.ok(early < close / 3); assert.ok(blowout < 0.001);
  assert.ok(feedLagSe('NFL', { mu: 3, s: 3 }) > 0.05);
  assert.equal(feedLagSe('UNKNOWN', { mu: 0, s: 1 }), 0);
});

// ------------------------------------------------------------------ keys
test('a key pasted with literal \\n (secrets box, .env line) signs like the original', async () => {
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const oneLine = pem.trim().replace(/\n/g, '\\n');
  assert.deepEqual(parsePem(oneLine).der, parsePem(pem).der);
  const h = await (await Signer.create('k', oneLine)).sign('GET', '/trade-api/v2/portfolio/balance');
  assert.ok(h['KALSHI-ACCESS-SIGNATURE'].length > 40);
});

// ------------------------------------------------------------------ connections
test('a dropped connection on a READ is asked again; an order is never re-sent', async () => {
  let n = 0;
  const flaky = new KalshiClient({ rps: 1000, fetchImpl: async () => { if (++n < 3) throw new TypeError('fetch failed'); return json(200, { ok: 1 }); } });
  assert.deepEqual(await flaky.get('/exchange/status'), { ok: 1 }); assert.equal(n, 3);
  for (const method of ['POST', 'DELETE']) {
    let w = 0;
    const c = new KalshiClient({ rps: 1000, fetchImpl: async () => { w++; throw new TypeError('fetch failed'); } });
    await assert.rejects(c.request(method, '/portfolio/events/orders', { body: method === 'POST' ? {} : undefined }));
    assert.equal(w, 1, method);
  }
});
test('data feeds: one fresh attempt for a dropped connection or a server error (v6.7), none for a client error', async () => {
  let n = 0;
  const a = new Sources({ fetchImpl: async () => { if (++n === 1) throw new TypeError('reset'); return json(200, { v: 1 }); } });
  assert.deepEqual(await a.json('x', 'https://x.test/a'), { v: 1 }); assert.equal(n, 2);
  let m = 0;
  const b = new Sources({ fetchImpl: async () => { m++; return json(500, {}); } });
  await assert.rejects(b.json('x', 'https://x.test/b'), /500/); assert.equal(m, 2, 'a 5xx: one more try, never a loop');
  let k = 0;
  const c = new Sources({ fetchImpl: async () => { k++; return json(400, {}); } });
  await assert.rejects(c.json('x', 'https://x.test/c'), /400/); assert.equal(k, 1);
});

// ------------------------------------------------------------------ not paying to stay busy
test('defaults and saved settings: no bet the bot expects to lose, unless you chose a number yourself', () => {
  assert.equal(DEFAULTS.edge.floorMaxCost, 0); assert.equal(DEFAULTS.edge.starterMinEdge, 0);
  const old = migrateSettings({ edge: { floorMaxCost: 0.05, starterMinEdge: -0.01 }, exec: {} }, 6);
  assert.equal(old.edge.floorMaxCost, 0); assert.equal(old.edge.starterMinEdge, 0); assert.equal(old.version, SETTINGS_VERSION);
  const chosen = migrateSettings({ edge: { floorMaxCost: 0.02, starterMinEdge: -0.005 }, exec: {} }, 6);
  assert.equal(chosen.edge.floorMaxCost, 0.02); assert.equal(chosen.edge.starterMinEdge, -0.005);
});

const rig = async (mutate) => {
  let t = Date.parse('2026-06-10T23:00:00Z');
  const w = createDemoWorld({ now: () => t, seed: 'e22' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; s.edge.explore = false; s.edge.starterBets = 0; s.edge.minEdge = 0.95; s.learn.autoTune = false; s.models.arbitrage = false;
  if (mutate) mutate(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init();
  const q = s.learn.quickLearn; s.learn.quickLearn = false; await eng.scanFull(); s.learn.quickLearn = q;
  eng.running = true;
  const flag = (edge, n = 4) => {
    const seen = new Set(), out = [];
    for (const c of eng.cands.filter((x) => x.price > 0.3 && x.price < 0.9 && x.tradeable !== false && x.askSize >= 5)) { if (seen.has(c.event)) continue; seen.add(c.event); out.push(c); if (out.length >= n) break; }
    for (const c of out) { c.status = 'no-edge'; c.pSide = c.price + c.fee1 + edge; c.evPoint = edge; c.activity = true; c.explore = false; c.starter = false; }
    eng.activityCands = out.slice();
    for (const c of out) eng.noteSeen(c);
    t += 20_000;
    for (const c of out) eng.noteSeen(c);
    return out;
  };
  return { eng, s, flag };
};
test('by default a bet that costs money on average is refused; a break-even-or-better one is placed', async () => {
  const bad = await rig(); bad.flag(-0.03);
  assert.equal(await bad.eng.activityBets({}), 0); bad.eng.running = false;
  const ok = await rig(); ok.flag(0.01);
  assert.ok((await ok.eng.activityBets({})) >= 1); ok.eng.running = false;
});
test('small bets respect the portfolio: not a second bet in a held event, not past the position or exposure limits', async () => {
  const { eng, s, flag } = await rig();
  const [c] = flag(0.01, 1);
  const snap = () => eng.ledger.snapshot(eng.markets, eng.now());
  assert.equal(eng.smallBetBlocked(c, 1, snap(), s), '');
  assert.match(eng.smallBetBlocked(c, 1e9, snap(), s), /exposure/);
  assert.match(eng.smallBetBlocked(c, 1, snap(), { ...s, risk: { ...s.risk, maxOpenPositions: 0 } }), /open positions/);
  eng.ledger.positions.set('OTHER|no', { ticker: 'OTHER', side: 'no', count: 1, cost: 0.5, fees: 0, event: c.event, openedAt: 0 });
  assert.match(eng.smallBetBlocked(c, 1, snap(), s), /event/);
  assert.equal(await eng.activityBets({}), 0, 'and the floor itself obeys it');
  eng.running = false;
});

// ------------------------------------------------------------------ the build pipeline
test('desktop workflow: the release job runs only when the apps were built', async () => {
  const y = await readFile(new URL('../.github/workflows/desktop.yml', import.meta.url), 'utf8');
  assert.match(y, /needs\.build\.result == 'success'/);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
