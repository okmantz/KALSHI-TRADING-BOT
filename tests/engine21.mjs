// v6.5: historical deep scan, trade pace, Kalshi health, your own bets kept apart from the bot's, trade context, Yahoo routing and relay.
import assert from 'node:assert/strict';
import http from 'node:http';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS, PACES, applyPace, detectPace, applyPreset, migrateSettings } from '../js/config.js';
import { planBatches, sampleMarkets } from '../js/deepscan.js';
import { kalshiHealth } from '../js/probe.js';
import { Ledger, isOutside } from '../js/portfolio.js';
import { tradeRows, tradeBreakdown } from '../js/trades.js';
import { yahooRoute } from '../js/sources.js';
import { FEEDS } from '../js/provenance.js';

let passed = 0, failed = 0;
const tests = [], test = (n, f) => tests.push([n, f]);
const clone = (o) => structuredClone(o);
const T = Date.parse('2026-12-07T16:00:00Z');
function demoEngine(seed = 'e21') {
  const clock = { t: T }, now = () => clock.t;
  const world = createDemoWorld({ now, seed });
  const eng = new Engine({ settings: demoSettings(clone(DEFAULTS)), store: new MemStore(), fetchImpl: world.fetchImpl, now, demo: true });
  return { eng, world, clock };
}

test('trade pace: each level applies and is recognised; presets do not change which pace is chosen', () => {
  const s = clone(DEFAULTS);
  assert.equal(detectPace(s), 'busy', 'the default pace is Busy since v6.12');
  for (const k of Object.keys(PACES)) { applyPace(s, k); assert.equal(detectPace(s), k); }
  applyPace(s, 'busy'); applyPreset(s, 'safe');
  assert.equal(detectPace(s), 'busy');
  s.edge.floor = false;
  assert.equal(detectPace(s), 'off');
  assert.ok(PACES.max.edge.floorDailyCostPct <= 0.05, 'even the fastest pace caps the expected daily cost at 5% of the account');
});

test('settings v6: an untouched forecast list gains GEM and UKMO; a customised one is left alone', () => {
  const a = clone(DEFAULTS); a.weather.deterministicModels = ['ncep_nbm_conus', 'ncep_hrrr_conus'];
  assert.deepEqual(migrateSettings(a, 5).weather.deterministicModels, DEFAULTS.weather.deterministicModels);
  const b = clone(DEFAULTS); b.weather.deterministicModels = ['ncep_nbm_conus'];
  assert.deepEqual(migrateSettings(b, 5).weather.deterministicModels, ['ncep_nbm_conus']);
});

test('deep scan planning: batches hold at most 100 markets and stay under the candle limit; sampling spreads over series', () => {
  const mk = (i, series, hours) => ({ ticker: `${series}-${i}`, series, closeMs: T - i * 600_000, openMs: T - i * 600_000 - hours * 3600_000 });
  const ms = [...Array.from({ length: 450 }, (_, i) => mk(i, 'KXBIG', 40)), ...Array.from({ length: 30 }, (_, i) => mk(i, 'KXFAST', 0.25))];
  const batches = planBatches(ms);
  assert.equal(batches.reduce((a, b) => a + b.markets.length, 0), ms.length);
  for (const b of batches) { assert.ok(b.markets.length <= 100); assert.ok(b.markets.length * Math.ceil((b.endTs - b.startTs) / (b.period * 60)) <= 10_000); }
  const picked = sampleMarkets(ms, 100, 400);
  assert.equal(picked.length, 100);
  assert.equal(picked.filter((m) => m.series === 'KXFAST').length, 30, 'a busy series cannot crowd out a small one');
});

test('deep scan on the simulated exchange reads markets, trains the price model and records what it did', async () => {
  const { eng } = demoEngine();
  await eng.init();
  assert.equal(eng.deepDue(), true, 'a new account has never been scanned');
  const sum = await eng.runDeepScan();
  assert.ok(sum, eng.deep.last?.error);
  assert.ok(sum.listed > 100 && sum.read > 100 && sum.snapshots >= sum.read, JSON.stringify(sum));
  assert.equal(sum.fallback, false, 'the batch endpoint answered');
  assert.ok(sum.trainedOn > 100, 'price model trained: ' + sum.trainedOn);
  assert.equal(eng.deepDue(), false, 'not again until next week');
  assert.equal((await eng.store.get('kv', 'deepScan')).snapshots, sum.snapshots);
});

test('Kalshi health comes from the client, so the Data page no longer says "not called yet"', async () => {
  assert.equal(kalshiHealth({ lastOk: null, lastFail: null }), null);
  assert.equal(kalshiHealth({ lastOk: 5, lastFail: 3, ms: 20 }).ok, true);
  assert.equal(kalshiHealth({ lastOk: 3, lastFail: 5, lastError: 'boom' }).ok, false);
  const { eng } = demoEngine();
  await eng.init();
  await eng.client.exchangeStatus();
  assert.equal(eng.getState().health.kalshi.ok, true);
  eng.applySettings();
  assert.equal(eng.getState().health.kalshi.ok, true, 'survives a settings change');
});

test('probe calls every source: after it, each always-on feed has been tried', async () => {
  const { eng } = demoEngine();
  await eng.init();
  await eng.probeSources({ force: true });
  const h = eng.getState().health;
  const missing = FEEDS.filter((f) => !f.onDemand && !f.needsKey && !h[f.key] && !['odds-api', 'bitstamp'].includes(f.key)).map((f) => f.key);
  assert.deepEqual(missing, []);
});

test('bets you placed yourself are labelled and kept out of the bot\'s record', () => {
  const L = new Ledger({ bankroll: 100, mode: 'live' });
  L.positions.set('KXEPL-1|yes', { ticker: 'KXEPL-1', side: 'yes', count: 10, cost: 6, fees: 0.2, tag: 'outside', openedAt: T });
  L.positions.set('KXOLD-1|yes', { ticker: 'KXOLD-1', side: 'yes', count: 1, cost: 0.5, fees: 0, why: { headline: 'Found on your Kalshi account' }, openedAt: T }); // adopted by an older version
  L.positions.set('KXBOT-1|no', { ticker: 'KXBOT-1', side: 'no', count: 2, cost: 1, fees: 0.04, openedAt: T });
  L.settle('KXEPL-1', 'yes', T + 1); L.settle('KXOLD-1', 'no', T + 1); L.settle('KXBOT-1', 'no', T + 1);
  assert.equal(L.closedTrades().length, 3);
  assert.equal(L.botTrades().length, 1);
  assert.equal(L.closedTrades().filter(isOutside).length, 2);
  const rows = tradeRows({ ledger: L, markets: new Map(), executor: { resting: new Map() }, predByTicker: new Map() });
  assert.equal(rows.filter((r) => r.tag === 'outside').length, 2);
  assert.ok(tradeBreakdown(rows).byKind.some((g) => /outside the app/.test(g.label)));
  assert.equal(L.stats().n, 1, 'win rate and strategy results count only the bot');
});

test('trade context says what the market was, including the event title', async () => {
  const { eng } = demoEngine();
  await eng.init();
  await eng.scanFull();
  const c = eng.cands[0];
  const ctx = await eng.tradeContext(c.ticker);
  assert.equal(ctx.market.ticker, c.ticker);
  assert.ok(ctx.eventTitle.length > 3, ctx.eventTitle);
});

test('Yahoo: direct in the runner and Android app, relayed in the desktop app, reported (not fetched) on the website', () => {
  assert.equal(yahooRoute({}), 'direct');
  assert.equal(yahooRoute({ window: {}, Capacitor: { isNativePlatform: () => true } }), 'direct');
  assert.equal(yahooRoute({ window: {}, KQE_DESKTOP: {} }), 'relay');
  assert.equal(yahooRoute({ window: {} }), 'blocked');
});

test('desktop relay passes Yahoo chart requests through and refuses anything else', async () => {
  const { createDesktopServer } = await import('../desktop/server.mjs');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const real = globalThis.fetch, seen = [];
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'kqe-y-'));
  const app = createDesktopServer({ data, port: 0, httpsPort: 0 });
  const srv = http.createServer(app.handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const get = (p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: srv.address().port, path: p }, (m) => { let b = ''; m.on('data', (d) => { b += d; }); m.on('end', () => res({ status: m.statusCode, body: b })); }).on('error', rej));
  globalThis.fetch = async (u) => { seen.push(String(u)); return new Response('{"chart":{}}', { status: 200, headers: { 'content-type': 'application/json' } }); };
  try {
    const ok = await get('/data/yahoo/v8/finance/chart/%5EGSPC?interval=5m&range=5d&evil=1');
    assert.equal(ok.status, 200);
    assert.equal(seen[0], 'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=5m&range=5d');
    assert.equal((await get('/data/yahoo/v7/finance/quote?symbols=A')).status, 404);
    assert.equal(seen.length, 1);
  } finally { globalThis.fetch = real; srv.close(); await app.close?.(); fs.rmSync(data, { recursive: true, force: true }); }
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 8).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
