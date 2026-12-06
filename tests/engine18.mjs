// tests/engine18.mjs — v6.3: model-backed series are fetched by name (so a flood of sports props can no longer hide weather/crypto/index markets),
// plain-language skip reasons with real numbers + "closest to trading", archive 404 is not a failure, settings migration v5.
// Offline: the simulated exchange (demo.js), wrapped so the general market pages are flooded the way Kalshi's are on a busy sports day.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS, migrateSettings, SETTINGS_VERSION } from '../js/config.js';
import { prioritySeries, hasPriorityMeta, SEED_PRIORITY_SERIES } from '../js/scanplan.js';
import { summarizeReasons, closestToTrading, diagnose } from '../js/doctor.js';
import { getCandles } from '../js/lab.js';
import { KalshiError } from '../js/kalshi.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const START = Date.parse('2026-06-10T12:00:00Z');
const res = (status, obj) => { const text = JSON.stringify(obj); return { ok: status < 400, status, text: async () => text, json: async () => obj, headers: new Map() }; };

/** the simulated exchange whose GENERAL market pages (min_close_ts sweep) hold nothing the bot has a model for — a busy sports day */
function flooded(world, { noSeriesList = false, failSeries = null, emptySeries = null, onSeriesCall = null } = {}) {
  const inner = world.fetchImpl;
  const MODEL = /^KX(HIGH|LOW|BTC|ETH|NYCSNOW|NBAGAME)/;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    const r = await inner(url, init);
    if (/\/markets\?/.test(u) && /min_close_ts/.test(u) && !/series_ticker=/.test(u)) {
      const body = JSON.parse(await r.text());
      body.markets = (body.markets || []).filter((m) => !MODEL.test(m.event_ticker || ''));
      return res(200, body);
    }
    if (/\/markets\?/.test(u) && /series_ticker=/.test(u) && /status=open/.test(u)) {
      const sr = decodeURIComponent(/series_ticker=([^&]+)/.exec(u)[1]);
      onSeriesCall?.(sr);
      if (failSeries && failSeries(sr)) return res(500, { error: { message: 'boom' } });
      if (emptySeries && emptySeries(sr)) return res(200, { markets: [], cursor: '' });
    }
    if (noSeriesList && /\/series(\?|$)/.test(new URL(u).pathname + new URL(u).search)) return res(500, { error: { message: 'series list down' } });
    return r;
  };
  return { ...world, fetchImpl };
}

const mk = async ({ mutate, wrap = (w) => w, scan = true } = {}) => {
  let t = START;
  const w = wrap(createDemoWorld({ now: () => t, seed: 'e18' }));
  const s = demoSettings(DEFAULTS);
  s.learn.quickLearn = false;
  if (mutate) mutate(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init();
  if (scan) await eng.scanFull();
  return { eng, s, w, tick: (ms) => { t += ms; } };
};
const fams = (eng) => { const o = {}; for (const c of eng.cands) o[c.family] = (o[c.family] || 0) + 1; return o; };

// ---------------------------------------------------------------- which series are fetched by name
test('prioritySeries: model-backed series only, temperature first, props and unknowns left out, capped', () => {
  const meta = new Map([
    ['KXNBATOTALPRECISE', { category: 'Sports' }], ['KXNBAPTS', { category: 'Sports' }], ['KXMVESPORTS', { category: 'Sports' }],
    ['KXBTCD', { category: 'Crypto' }], ['KXHIGHNY', { category: 'Climate and Weather' }], ['KXLOWCHI', { category: 'Climate and Weather' }],
    ['KXNBAGAME', { category: 'Sports' }], ['KXINXU', { category: 'Financials' }], ['KXRAINNYC', { category: 'Climate and Weather' }], ['KXNYCSNOW', { category: 'Climate and Weather' }],
    ['KXCPI', { category: 'Economics' }], ['KXATPMATCH', { category: 'Sports' }],
  ]);
  const all = prioritySeries(meta);
  assert.ok(!all.includes('KXNBATOTALPRECISE') && !all.includes('KXNBAPTS') && !all.includes('KXMVESPORTS') && !all.includes('KXCPI'), 'props / unmodelled series are not fetched by name: ' + all);
  for (const sr of ['KXHIGHNY', 'KXLOWCHI', 'KXRAINNYC', 'KXNYCSNOW', 'KXBTCD', 'KXINXU', 'KXNBAGAME', 'KXATPMATCH']) assert.ok(all.includes(sr), sr + ' missing from ' + all);
  assert.ok(all.indexOf('KXHIGHNY') < all.indexOf('KXBTCD') && all.indexOf('KXBTCD') < all.indexOf('KXNBAGAME'), 'weather before crypto before sports: ' + all);
  assert.deepEqual(prioritySeries(meta, { max: 3 }).length, 3);
  assert.equal(prioritySeries(new Map()).length, 0);
  assert.ok(prioritySeries(new Map(), { extra: SEED_PRIORITY_SERIES }).includes('KXHIGHNY'), 'the seed list names the temperature series');
  assert.equal(hasPriorityMeta(new Map([['KXCPI', {}]])), false); assert.equal(hasPriorityMeta(meta), true);
});

// ---------------------------------------------------------------- the actual bug: weather never reached the models
test('REGRESSION: with the general pages flooded, weather/crypto/sports-game markets are still found and priced (by series name)', async () => {
  const { eng } = await mk({ wrap: (w) => flooded(w) });
  const f = fams(eng);
  assert.ok(f.weather > 0, 'weather markets reached the model: ' + JSON.stringify(f));
  assert.ok(f.crypto > 0, 'crypto markets reached the model: ' + JSON.stringify(f));
  assert.ok(eng.scan.priority.added > 0 && eng.scan.priority.errors === 0, JSON.stringify(eng.scan.priority));
  assert.ok(eng.scan.universe.Weather > 0, 'the universe counts Weather: ' + JSON.stringify(eng.scan.universe));
});
test('REGRESSION: with the feature off, the same flooded exchange hides weather entirely (this is what the screenshots showed)', async () => {
  const { eng } = await mk({ wrap: (w) => flooded(w), mutate: (s) => { s.scan.prioritySeries = false; } });
  assert.equal(fams(eng).weather || 0, 0, 'no weather without the by-name fetch');
  assert.equal(eng.scan.priority.added, 0);
});
test('priority fetch does not duplicate markets the general sweep already returned', async () => {
  const { eng } = await mk(); // normal world: general sweep has everything
  const tickers = eng.cands.map((c) => c.ticker);
  assert.equal(new Set(tickers).size, tickers.length, 'no duplicate candidates');
  assert.equal(eng.scan.priority.added, 0, 'nothing new to add: ' + JSON.stringify(eng.scan.priority));
});
test('when Kalshi\'s series list is down the seed list still reaches the model-backed series', async () => {
  const { eng } = await mk({ wrap: (w) => flooded(w, { noSeriesList: true }) });
  assert.ok((fams(eng).weather || 0) > 0, JSON.stringify(fams(eng)));
  assert.ok(eng.scan.priority.series > 0 && eng.scan.priority.added > 0, JSON.stringify(eng.scan.priority));
});
test('one series failing does not stop the scan or the other series; the failure is counted and shown', async () => {
  const { eng } = await mk({ wrap: (w) => flooded(w, { failSeries: (sr) => sr === 'KXHIGHNY' }) });
  assert.ok(eng.scan.priority.errors >= 1 && /KXHIGHNY/.test(eng.scan.priority.lastError), JSON.stringify(eng.scan.priority));
  assert.ok((fams(eng).weather || 0) > 0, 'other cities still priced: ' + JSON.stringify(fams(eng)));
  assert.equal(eng.scan.errors, 0, 'the scan itself did not fail');
});
test('a series with no open markets is not asked for again for 30 minutes, then is', async () => {
  const calls = [];
  const { eng, tick } = await mk({ wrap: (w) => flooded(w, { onSeriesCall: (sr) => calls.push(sr), emptySeries: (sr) => sr === 'KXHIGHLAX' }) });
  const empties = [...eng._prioEmpty.keys()];
  assert.deepEqual(empties, ['KXHIGHLAX'], 'the series with no open markets is remembered');
  calls.length = 0;
  tick(5 * 60_000); await eng.scanFull();
  assert.ok(!calls.some((c) => empties.includes(c)), 'empty series skipped: ' + calls);
  calls.length = 0;
  tick(40 * 60_000); await eng.scanFull();
  assert.ok(calls.some((c) => empties.includes(c)), 'asked again after 30 min');
});
test('settings: older saved settings (v4) follow the new scan defaults; custom page counts are kept', () => {
  const old = structuredClone(DEFAULTS); old.version = 4; old.scan.maxPages = 4; delete old.scan.prioritySeries;
  migrateSettings(old, 4);
  assert.equal(old.scan.maxPages, 6); assert.equal(old.scan.prioritySeries, true); assert.equal(old.version, SETTINGS_VERSION);
  const custom = structuredClone(DEFAULTS); custom.version = 4; custom.scan.maxPages = 9;
  migrateSettings(custom, 4); assert.equal(custom.scan.maxPages, 9);
  assert.equal(DEFAULTS.scan.prioritySeries, true); assert.equal(DEFAULTS.scan.maxPages, 6);
});

// ---------------------------------------------------------------- plain-language skip reasons
test('summarizeReasons: groups by KIND, shows the real counts and closest values, never a "#" placeholder', () => {
  const s = structuredClone(DEFAULTS);
  const mkc = (reasons, status = 'no-edge') => ({ status, reasons });
  const cands = [
    mkc(['edge -3.2¢ < 4¢', 'win chance 12% < 60%']), mkc(['edge -0.8¢ < 4¢', 'win chance 55% < 60%']), mkc(['edge -9.0¢ < 4¢']),
    mkc(['thin book (2)']), mkc(['spread 14¢ > max']), mkc([], 'ready'), mkc(['some brand new reason 42']),
  ];
  const r = summarizeReasons(cands, s);
  const by = Object.fromEntries(r.map((x) => [x.kind, x]));
  assert.equal(by.edge.n, 3); assert.match(by.edge.label, /below the 4¢ minimum/); assert.match(by.edge.label, /closest: -0\.8¢/);
  assert.equal(by.win.n, 2); assert.match(by.win.label, /below the 60% minimum/); assert.match(by.win.label, /closest: 55%/);
  assert.equal(by.thin.n, 1); assert.equal(by.spread.n, 1);
  assert.ok(r.every((x) => !/#/.test(x.label) || /brand new reason/.test(x.label)), JSON.stringify(r));
  assert.ok(r.map((x) => x.n).every((n, i, a) => i === 0 || a[i - 1] >= n), 'most common first');
  assert.ok(!r.some((x) => x.n === 0));
});
test('closestToTrading: the highest edge first, not-ready only, with what still blocks each', () => {
  const c = (ticker, evCons, status, reasons = []) => ({ ticker, title: ticker, evCons, status, reasons, family: 'weather', side: 'yes', price: 0.4, pSide: 0.5 });
  const out = closestToTrading([c('A', -0.1, 'no-edge', ['edge']), c('B', 0.01, 'watch', ['edge 1.0¢ < 4¢']), c('C', 0.2, 'ready'), c('D', NaN, 'no-edge')], 5);
  assert.deepEqual(out.map((x) => x.ticker), ['B', 'A']);
  assert.deepEqual(out[0].reasons, ['edge 1.0¢ < 4¢']);
});
test('diagnose() on a live engine: topReasons are readable and the closest candidates are listed', async () => {
  const { eng } = await mk();
  eng.running = true;
  const d = diagnose(eng);
  eng.running = false;
  assert.ok(d.topReasons.every(([label]) => typeof label === 'string' && !/-?#¢/.test(label)), JSON.stringify(d.topReasons));
  assert.ok(Array.isArray(d.closest) && d.closest.length <= 5);
  for (const c of d.closest) assert.ok(Number.isFinite(c.edge) && c.ticker);
});

// ---------------------------------------------------------------- Quick Learn: an archive 404 is not a failure
test('getCandles: a 404 from the archive (market not archived yet) is silent; other archive errors are still reported', async () => {
  const diag = { notes: [], note(k, e) { this.notes.push([k, e?.status]); } };
  const m = { series: 'KXNBATOTALPRECISE', ticker: 'KXNBATOTALPRECISE-26DEC04PHIATL-295' };
  const mkClient = (liveOut, archiveErr) => ({
    candlesticks: async ({ historical }) => { if (!historical) { if (liveOut instanceof Error) throw liveOut; return liveOut; } throw archiveErr; },
  });
  const out = await getCandles(mkClient([], new KalshiError('Kalshi GET … → 404: failed to get market by ticker: not found', 404, {})), m, 0, 10, diag, 1);
  assert.deepEqual(out, []); assert.deepEqual(diag.notes, [], 'a 404 from the archive is expected for recent markets');
  await getCandles(mkClient([], new KalshiError('boom', 500, {})), m, 0, 10, diag, 1);
  assert.deepEqual(diag.notes, [['candles-archive', 500]], 'a 500 is reported');
  const good = [{ end_period_ts: 5, yes_bid: { close_dollars: '0.40' }, yes_ask: { close_dollars: '0.44' } }];
  assert.equal((await getCandles(mkClient(good, new Error('unused')), m, 0, 10, diag, 1)).length, 1, 'usable live candles are returned without touching the archive');
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
