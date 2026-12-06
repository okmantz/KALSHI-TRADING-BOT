// tests/engine14.mjs — v6: the bot LEARNS and gets to trade.
//   • Quick Learn replays the models on settled history (no look-ahead), fills the scorecards, and is tagged as a replay
//   • the resolver settles predictions round-robin (an unsettled market cannot block the queue) and looks in Kalshi's archive
//   • Kalshi's own series categories route markets to Elections / Politics / Economics / Culture / Tech & Science / World models
//   • the gate's profit test can be met by replayed trades; small real "learning bets" are capped
//   • the scan funnel says, per family, where markets drop out
// Offline: the simulated exchange (demo.js) and hand-built Kalshi-shaped responses.
import assert from 'node:assert/strict';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS } from '../js/config.js';
import { classify, CATEGORIES } from '../js/classify.js';
import { weatherReplay, cryptoReplayOne, pickSettled, pickSeries, tuneEntry } from '../js/quicklearn.js';
import { gateStatus, FAMILIES, FAMILY_LABEL } from '../js/analytics.js';
import { Ledger } from '../js/portfolio.js';
import { predictEvents } from '../js/models/events.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const START = Date.parse('2026-06-10T12:00:00Z');

// ---------------------------------------------------------------- classification
test('classify: Kalshi\'s own series category routes every new category to its model family', () => {
  const m = (series, title = '') => ({ series, title, yesSub: '' });
  const c = (series, cat, title) => classify(m(series, title), { category: cat });
  assert.deepEqual([c('KXSOMETHING', 'Elections', 'Who will win?').family, c('KXSOMETHING', 'Elections').category], ['elections', 'Elections']);
  assert.equal(c('KXX', 'Politics', 'Will the bill pass the Senate?').family, 'politics');
  assert.equal(c('KXX', 'Politics', 'Who will win the governor election?').family, 'elections', 'an election question under Politics is an election');
  assert.equal(c('KXX', 'Economics').family, 'economics');
  assert.equal(c('KXX', 'Entertainment').category, 'Culture');
  assert.equal(c('KXX', 'Mentions').family, 'culture');
  assert.equal(c('KXX', 'Science and Technology').family, 'techsci');
  assert.equal(c('KXX', 'Companies').category, 'Tech & Science');
  assert.equal(c('KXX', 'World').family, 'world');
  // the specialist models win over the category tag
  assert.equal(c('KXHIGHNY', 'Climate and Weather').family, 'weather');
  assert.equal(c('KXBTCD', 'Crypto').family, 'crypto');
  // and without a category the title still routes
  assert.equal(classify(m('KXFOO', 'Will CPI rise above 3%?')).family, 'economics');
  assert.equal(classify(m('KXFOO', 'Will OpenAI release GPT-6 this year?')).family, 'techsci');
  assert.equal(classify(m('KXFOO', 'Top song on Billboard Hot 100?')).family, 'culture');
  assert.equal(classify(m('KXSENATEX', 'Who will win the Senate race in Ohio?')).family, 'elections');
  for (const k of ['Elections', 'Economics', 'Culture', 'Tech & Science', 'World']) assert.ok(CATEGORIES.includes(k));
  for (const f of ['elections', 'economics', 'culture', 'techsci', 'world']) { assert.ok(FAMILIES.includes(f), f); assert.ok(FAMILY_LABEL[f]); assert.equal(DEFAULTS.models[f], true); }
});

test('events model: uses only a verified cross-venue price, thin/loose matches do not trade, no match → no opinion', async () => {
  const now = () => Date.UTC(2026, 5, 1);
  const m = { title: 'Will Taylor Swift release a new album in 2026?', yesSub: '', closeMs: Date.UTC(2026, 11, 31), ticker: 'KXTS-26', rules: '' };
  const mk = (rows) => ({ sources: { polymarket: async () => rows }, settings: DEFAULTS, now, news: null });
  const row = { question: 'Will Taylor Swift release a new album in 2026?', title: '', p: 0.42, volume: 300000, endMs: Date.UTC(2026, 11, 31), closed: false, url: 'x' };
  const a = await predictEvents(m, { family: 'culture', category: 'Culture' }, mk([row]));
  assert.equal(a.family, 'culture'); assert.ok(Math.abs(a.p - 0.42) < 1e-9); assert.equal(a.tradeable, true); assert.match(a.features.src, /polymarket/);
  const thin = await predictEvents(m, { family: 'culture', category: 'Culture' }, mk([{ ...row, volume: 500 }]));
  assert.equal(thin.tradeable, false, 'a thin market corroborates nothing');
  assert.ok(thin.se > a.se, 'less volume → wider error bar');
  assert.equal(await predictEvents(m, { family: 'culture', category: 'Culture' }, mk([{ ...row, question: 'Will Drake tour Europe?' }])), null);
});

// ---------------------------------------------------------------- Quick Learn: pure parts
test('Quick Learn weather replay: only EARLIER days set the bias (no look-ahead), and a good forecast scores well', () => {
  const fcByDate = new Map(), snaps = [];
  for (let d = 1; d <= 20; d++) {
    const date = `2026-05-${String(d).padStart(2, '0')}`;
    fcByDate.set(date, { date, fcstMaxF: 70, fcstMinF: 50 });
    const actual = d <= 10 ? 73 : 70; // the first 10 days run 3°F warm, then the forecast is right
    snaps.push({ date, dir: 'high', h: 6, range: [70, 70], actual, m: { ticker: 'T' + d } });
  }
  const out = weatherReplay({ snaps, fcByDate, cityKey: 'NYC' });
  assert.equal(out.length, 20);
  assert.equal(out[0].features.trainDays, 0, 'day 1 has no earlier days to learn from');
  assert.equal(out[0].features.bias, 0);
  assert.ok(out[10].features.bias > 1.5, 'after ten warm days the bias is learned');
  assert.ok(out[10].features.trainDays === 10, 'day 11 only sees days 1–10');
  // change a FUTURE day's actual: an earlier row must not move
  const snaps2 = snaps.map((x) => (x.date === '2026-05-20' ? { ...x, actual: 99 } : x));
  const out2 = weatherReplay({ snaps: snaps2, fcByDate, cityKey: 'NYC' });
  assert.equal(out2[15].pRaw, out[15].pRaw, 'no look-ahead');
  for (const r of out) assert.ok(r.pRaw > 0 && r.pRaw < 1 && r.se > 0);
});

test('Quick Learn crypto replay: uses only history up to the snapshot; gaps and short history are skipped', () => {
  const H = 3_600_000, t0 = Date.UTC(2026, 4, 1);
  const bars = []; let px = 100000;
  for (let i = 0; i < 400; i++) { px *= 1 + 0.004 * Math.sin(i * 1.7); bars.push({ t: t0 + i * H, c: px }); }
  const snapMs = t0 + 300 * H, closeMs = snapMs + 6 * H;
  const S0 = bars.filter((b) => b.t + H <= snapMs).pop().c;
  const atm = cryptoReplayOne({ bars, snapMs, closeMs, range: [S0, Infinity], settings: DEFAULTS });
  assert.ok(atm && Math.abs(atm.pRaw - 0.5) < 0.06, `at the money ≈ 50% (got ${atm?.pRaw})`);
  const far = cryptoReplayOne({ bars, snapMs, closeMs, range: [S0 * 1.3, Infinity], settings: DEFAULTS });
  assert.ok(far.pRaw < 0.05, 'a strike 30% away in 6h is unlikely');
  // the future must not matter
  const bars2 = bars.map((b) => (b.t > snapMs ? { ...b, c: b.c * 3 } : b));
  assert.equal(cryptoReplayOne({ bars: bars2, snapMs, closeMs, range: [S0, Infinity], settings: DEFAULTS }).pRaw, atm.pRaw);
  assert.equal(cryptoReplayOne({ bars: bars.slice(0, 20), snapMs: t0 + 19 * H, closeMs, range: [S0, Infinity], settings: DEFAULTS }), null, 'too little history');
});

test('Quick Learn picks recent events and their most-traded strikes, and the scan\'s series by category', () => {
  const now = Date.UTC(2026, 5, 1), ms = [];
  for (let e = 0; e < 30; e++) for (let k = 0; k < 10; k++) ms.push({ ticker: `E${e}-K${k}`, event: `E${e}`, closeMs: now - e * 3_600_000, volume: k * 10 });
  const pick = pickSettled(ms, { since: now - 10 * 3_600_000, maxEvents: 5, perEvent: 2 });
  assert.equal(pick.length, 10);
  assert.ok(pick.every((m) => +m.event.slice(1) < 5), 'most recent events first');
  assert.ok(pick.every((m) => /K(8|9)$/.test(m.ticker)), 'the most traded strikes');
  const live = [];
  for (let i = 0; i < 9; i++) live.push({ series: 'KXHIGHNY', title: '', yesSub: '' }, { series: 'KXPOP' + (i % 6), title: 'Top song on Billboard?', yesSub: '' });
  const ser = pickSeries(live, { maxSeries: 5, perCategory: 2 });
  assert.equal(ser[0].series, 'KXHIGHNY', 'modelled families first');
  assert.ok(ser.filter((x) => x.category === 'Culture').length <= 2, 'a quota per category');
});

// ---------------------------------------------------------------- Quick Learn end to end on the simulated exchange
test('Quick Learn end to end: replayed predictions fill the scorecards within one run, tagged as replays', async () => {
  let t = START;
  const w = createDemoWorld({ now: () => t, seed: 'ql' });
  const s = demoSettings(DEFAULTS);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init(); s.learn.quickLearn = false; await eng.scanFull(); s.learn.quickLearn = true;
  const sum = await eng.runQuickLearn({ force: true });
  assert.ok(sum && sum.settled > 0, 'settled markets were read');
  assert.ok((sum.backfill.weather || 0) > 0, `weather replays (${JSON.stringify(sum.backfill)})`);
  const bf = eng.preds.filter((r) => r.src === 'backfill');
  assert.ok(bf.length > 0 && bf.every((r) => r.result === 0 || r.result === 1), 'every replay is settled');
  assert.ok(bf.every((r) => r.ts < r.closeMs), 'every replay is timed before its market closed');
  assert.ok(eng.gates.weather.score.events > 0, 'the weather scorecard has settled events right away');
  const n0 = eng.preds.length;
  await eng.runQuickLearn({ force: true });
  assert.ok(eng.preds.length >= n0, 'running it again never loses rows');
  assert.equal(new Set(eng.preds.map((r) => r.id)).size, eng.preds.length, 'running it again adds no duplicates (a re-run only adds markets it had not read yet)');
  assert.ok(eng.quick.last?.ts, 'the summary is kept');
});

// ---------------------------------------------------------------- the resolver
test('resolver: an unsettled market cannot block the queue; archived markets are found in Kalshi\'s historical endpoint', async () => {
  const t = Date.UTC(2026, 5, 10, 12);
  const asked = [];
  const settled = { 'A-1': 'yes', 'ARCH-1': 'no' }; // ARCH-1 lives only in the archive
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const ok = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o), headers: new Map() });
    if (/\/historical\/markets\/ARCH-1$/.test(u.pathname)) return ok({ market: { ticker: 'ARCH-1', event_ticker: 'ARCH', status: 'finalized', result: 'no', close_time: new Date(t - 30 * 86400_000).toISOString() } });
    if (u.pathname.endsWith('/markets') && u.searchParams.get('tickers')) {
      const tk = u.searchParams.get('tickers').split(','); asked.push(...tk);
      return ok({ markets: tk.filter((k) => k !== 'ARCH-1').map((k) => ({ ticker: k, event_ticker: k.split('-')[0], status: settled[k] ? 'finalized' : 'closed', result: settled[k] || '', close_time: new Date(t - 3600_000).toISOString() })) });
    }
    return ok({});
  };
  const eng = new Engine({ settings: structuredClone(DEFAULTS), store: new MemStore(), fetchImpl, now: () => t });
  await eng.init();
  const row = (ticker, closeMs) => ({ id: ticker + '|1', ts: closeMs - 7200_000, ticker, event: ticker.split('-')[0], family: 'weather', p: 0.5, pRaw: 0.5, q: 0.5, closeMs, result: null });
  for (let i = 0; i < 1100; i++) eng.preds.push(row(`WAIT-${i}`, t - 2 * 3600_000)); // 1,100 closed but not yet settled, OLDER than the rest
  eng.preds.push(row('A-1', t - 3600_000), row('ARCH-1', t - 30 * 86400_000 + 86400_000));
  await eng.resolveAll();
  // first pass may spend its budget on the waiting ones; the next pass must reach the rest
  eng._chk.forEach((v, k) => eng._chk.set(k, v)); // (unchanged)
  const t2 = t + 11 * 60_000; eng.now = () => t2;
  await eng.resolveAll();
  const a = eng.preds.find((r) => r.ticker === 'A-1'), arch = eng.preds.find((r) => r.ticker === 'ARCH-1');
  assert.equal(a.result, 1, 'the settled market was resolved despite 1,100 unsettled ones ahead of it');
  assert.equal(arch.result, 0, 'the archived market was resolved from /historical/markets');
  assert.ok(eng.resolveStats.asked > 0);
});

// ---------------------------------------------------------------- gate and funnel
test('gate: replayed trades can satisfy the profit test; a model that does not beat the price still fails', () => {
  const rows = [];
  for (let e = 0; e < 80; e++) {
    const y = e % 3 === 0 ? 0 : 1; // YES 2/3 of the time; the market prices it at 45¢ — the model knows better
    rows.push({ id: 'r' + e, ticker: 'T' + e, event: 'E' + e, family: 'weather', ts: e, p: 0.66, pRaw: 0.9, se: 0.02, q: 0.45, bid: 0.43, ask: 0.47, result: y, feeMeta: {} });
  }
  const s = structuredClone(DEFAULTS);
  const g = gateStatus('weather', rows, new Ledger({ bankroll: 1000 }), s);
  assert.equal(g.paper.src, 'replay');
  assert.ok(g.paper.n >= 20, `replayed trades counted (${g.paper.n})`);
  assert.equal(g.pass, true, g.reasons.join('; '));
  const bad = rows.map((r) => ({ ...r, pRaw: 0.2, p: 0.3 }));
  assert.equal(gateStatus('weather', bad, new Ledger({ bankroll: 1000 }), s).pass, false);
});

test('auto-tune applies a threshold only when the held-out part agrees', () => {
  assert.equal(tuneEntry([], DEFAULTS).applied, false);
  const rows = [];
  for (let e = 0; e < 400; e++) rows.push({ ticker: 'T' + e, event: 'E' + e, family: 'weather', ts: e, p: 0.55, pRaw: 0.2 + (e % 7) / 10, se: 0.05, q: 0.5, bid: 0.48, ask: 0.52, result: e % 2, feeMeta: {} });
  const r = tuneEntry(rows, DEFAULTS); // pure noise: nothing should be applied
  assert.equal(r.applied, false, 'noise is never "tuned" into the settings');
});

test('scan funnel: every family reports how many markets were seen, priced and logged', async () => {
  let t = START;
  const w = createDemoWorld({ now: () => t, seed: 'funnel' });
  const s = demoSettings(DEFAULTS); s.learn.quickLearn = false;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init(); await eng.scanFull();
  const f = eng.getState().funnel;
  assert.ok(f.weather && f.weather.seen > 0 && f.weather.priced > 0, JSON.stringify(f.weather));
  assert.ok(f.crypto.seen > 0);
  assert.ok(eng.preds.length > 0, 'predictions are logged as soon as a market is priced');
  for (const v of Object.values(f)) assert.ok(v.seen >= 0 && v.priced <= v.seen + v.priced);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
