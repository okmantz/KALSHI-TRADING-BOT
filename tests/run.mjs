// tests/run.mjs — offline verification of the math, signing, and decision pipeline.
// IMPORTANT: synthetic data below exists ONLY to prove the machinery behaves (e.g. detects an injected bias,
// does not hallucinate edge in unbiased data). None of it is a performance claim about real Kalshi markets.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createVerify, createPublicKey, verify as nodeVerify, constants } from 'node:crypto';
import * as U from '../js/util.js';
import { feeDollars } from '../js/fees.js';
import { Signer, pkcs1ToPkcs8, parsePem } from '../js/auth.js';
import { normalizeMarket, normalizeOrderbook, walkBook, parseTickerDate, KalshiClient } from '../js/kalshi.js';
import { classify, strikeToIntRange, strikeToRange } from '../js/classify.js';
import { posterior, evaluateMarket, kellyStake } from '../js/edge.js';
import { DEFAULTS, deepMerge, PRESETS, applyPreset, detectPreset } from '../js/config.js';
import { trackRecord, trust } from '../js/learn.js';
import { explain, buildWhy } from '../js/explain.js';
import { tradeRows, flattenTrade, tradeSummary } from '../js/trades.js';
import { coachSteps, coachSearch, whyNoTrades } from '../js/coach.js';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { findArbs } from '../js/arb.js';
import { probCrypto } from '../js/models/crypto.js';
import { soccerProbs, marginModel, homeWinFromMargin, matchGame, yesSide } from '../js/models/sports.js';
import { LEAGUES } from '../js/classify.js';
import { toTrades, walkForward, bucketTable, deployableRules, snapshotAt, sweepReplay } from '../js/lab.js';
import { scoreFamily, gateStatus } from '../js/analytics.js';
import { parseEspnEvent } from '../js/sources.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { mockWorld } from './mock.mjs';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { runSelfTest } from '../js/selftest.js';
import { rescaleArb } from '../js/arb.js';

let passed = 0, failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const near = (a, b, tol = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b} got ${a} (tol ${tol})`);
const settings = () => structuredClone(DEFAULTS);

// ------------------------------------------------------------------ math
test('normCdf / normInv known values', () => {
  near(U.normCdf(0), 0.5, 1e-12); near(U.normCdf(1.96), 0.9750021048517795, 1e-9); near(U.normCdf(-3), 0.0013498980316301, 1e-9);
  for (const p of [0.001, 0.05, 0.3, 0.5, 0.9, 0.999]) near(U.normCdf(U.normInv(p)), p, 1e-9);
});
test('Student-t CDF vs table values', () => {
  near(U.tCdf(0, 5), 0.5, 1e-9); near(U.tCdf(2.015, 5), 0.95, 5e-4); near(U.tCdf(-2.776, 4), 0.025, 5e-4); near(U.tCdf(1.0, 1), 0.75, 1e-6);
  near(U.tStdCdf(0, 5), 0.5, 1e-9);
});
test('Wilson interval', () => { const [lo, hi] = U.wilson(50, 100); near(lo, 0.4038, 2e-3); near(hi, 0.5962, 2e-3); });
test('cluster-robust t-stat is more conservative than naive for clustered data', () => {
  const vals = [], cl = [];
  const rng = U.mulberry32(3);
  for (let g = 0; g < 20; g++) { const shock = U.gauss(rng); for (let i = 0; i < 10; i++) { vals.push(shock + 0.1 * U.gauss(rng)); cl.push('g' + g); } }
  assert.ok(Math.abs(U.tStat(vals, cl).t) < Math.abs(U.tStat(vals).t));
});

// ------------------------------------------------------------------ fees
test('fee schedule: formula, with fee + cost rounded up to a centicent (direct members)', () => {
  near(feeDollars({ price: 0.5, count: 100 }), 1.75, 1e-9);
  near(feeDollars({ price: 0.1, count: 100 }), 0.63, 1e-9);
  near(feeDollars({ price: 0.25, count: 100 }), 1.3125, 1e-9); // the schedule's table prints whole cents (1.32)
  near(feeDollars({ price: 0.5, count: 1 }), 0.0175, 1e-9);
  near(feeDollars({ price: 0.5, count: 100, role: 'maker', feeType: 'quadratic_with_maker_fees' }), 0.4375, 1e-9);
  near(feeDollars({ price: 0.5, count: 100, role: 'maker' }), 0, 1e-9);
  near(feeDollars({ price: 0.5, count: 100, multiplier: 0.5 }), 0.875, 1e-9);
});

// ------------------------------------------------------------------ signing
test('RSA-PSS signature verifies (PKCS#1 key, as Kalshi issues them)', async () => {
  const pem = execSync('openssl genrsa -traditional 2048 2>/dev/null').toString();
  assert.match(pem, /BEGIN RSA PRIVATE KEY/);
  const signer = await Signer.create('key-123', pem);
  const path = '/trade-api/v2/portfolio/balance';
  const h = await signer.sign('GET', path + '?x=1', 1703123456789);
  assert.equal(h['KALSHI-ACCESS-KEY'], 'key-123'); assert.equal(h['KALSHI-ACCESS-TIMESTAMP'], '1703123456789');
  const pub = createPublicKey(pem);
  const ok = nodeVerify('sha256', Buffer.from('1703123456789GET' + path), { key: pub, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(h['KALSHI-ACCESS-SIGNATURE'], 'base64'));
  assert.ok(ok, 'signature must verify with RSA-PSS/SHA-256/salt 32 over timestamp+METHOD+path (no query)');
  const bad = nodeVerify('sha256', Buffer.from('1703123456789GET' + path + 'x'), { key: pub, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(h['KALSHI-ACCESS-SIGNATURE'], 'base64'));
  assert.ok(!bad);
});
test('PKCS#8 RSA and Ed25519 keys also load', async () => {
  const p8 = execSync('openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null').toString();
  const s1 = await Signer.create('k', p8); const h1 = await s1.sign('POST', '/trade-api/v2/portfolio/orders', 1);
  assert.ok(nodeVerify('sha256', Buffer.from('1POST/trade-api/v2/portfolio/orders'), { key: createPublicKey(p8), padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(h1['KALSHI-ACCESS-SIGNATURE'], 'base64')));
  const ed = execSync('openssl genpkey -algorithm ed25519 2>/dev/null').toString();
  const s2 = await Signer.create('k', ed); const h2 = await s2.sign('GET', '/trade-api/v2/x', 5);
  assert.ok(nodeVerify(null, Buffer.from('5GET/trade-api/v2/x'), createPublicKey(ed), Buffer.from(h2['KALSHI-ACCESS-SIGNATURE'], 'base64')));
});
test('long-form DER length encoding in PKCS#8 wrapper', () => {
  const pem = execSync('openssl genrsa -traditional 4096 2>/dev/null').toString();
  const { der } = parsePem(pem);
  const w = pkcs1ToPkcs8(der);
  assert.equal(w[0], 0x30); assert.ok(w.length > der.length);
});
test('encrypted / malformed keys give clear errors', async () => {
  await assert.rejects(() => Signer.create('k', 'garbage'), /PEM/);
});

// ------------------------------------------------------------------ kalshi normalisation
test('market normalisation handles dollar strings and legacy cents', () => {
  const m = normalizeMarket({ ticker: 'KXHIGHNY-25NOV29-B45.5', event_ticker: 'KXHIGHNY-25NOV29', yes_bid_dollars: '0.4100', yes_ask_dollars: '0.4400', yes_ask_size_fp: '120.00', volume_fp: '900', close_time: '2025-11-30T05:00:00Z', strike_type: 'between', floor_strike: 45, cap_strike: 46, status: 'active' });
  assert.equal(m.series, 'KXHIGHNY'); near(m.bid, 0.41); near(m.ask, 0.44); assert.equal(m.askSize, 120); assert.equal(m.floor, 45);
  const legacy = normalizeMarket({ ticker: 'X-1', event_ticker: 'X', yes_bid: 30, yes_ask: 35, status: 'active' });
  near(legacy.bid, 0.3); near(legacy.ask, 0.35);
  const empty = normalizeMarket({ ticker: 'X-2', event_ticker: 'X', yes_bid_dollars: '0.0000', yes_ask_dollars: '1.0000', no_bid_dollars: '0.0000' });
  assert.equal(empty.bid, null); assert.equal(empty.ask, null);
  assert.equal(parseTickerDate('KXHIGHNY-25NOV29-B45.5'), '2025-11-29'); assert.equal(parseTickerDate('KXBTCD-25DEC0117-T97000.99'), '2025-12-01');
});
test('orderbook: yes ask derived from no bids; book walk', () => {
  const ob = normalizeOrderbook({ orderbook_fp: { yes_dollars: [['0.40', '10'], ['0.38', '50']], no_dollars: [['0.55', '20'], ['0.50', '100']] } });
  near(ob.bestYesBid, 0.4); near(ob.bestYesAsk, 0.45); near(ob.bestNoAsk, 0.6);
  const w = walkBook(ob, 'yes', 50); // 20 @0.45, then 30 @0.50
  assert.equal(w.filled, 50); near(w.avg, (20 * 0.45 + 30 * 0.5) / 50); near(w.worst, 0.5);
  assert.equal(walkBook(ob, 'yes', 1000).filled, 120);
});
test('client signs the full path (with /trade-api/v2) and routes through proxy', async () => {
  const calls = [];
  const signer = { sign: async (m, p) => { calls.push(['sign', m, p]); return { 'KALSHI-ACCESS-KEY': 'k' }; } };
  const f = async (url, o) => { calls.push(['fetch', url, o.method]); return { ok: true, status: 200, text: async () => '{"balance":1}' }; };
  const c = new KalshiClient({ env: 'prod', signer, fetchImpl: f, rps: 1000 });
  await c.balance();
  assert.deepEqual(calls[0], ['sign', 'GET', '/trade-api/v2/portfolio/balance']);
  assert.equal(calls[1][1], 'https://external-api.kalshi.com/trade-api/v2/portfolio/balance');
  const c2 = new KalshiClient({ env: 'demo', proxy: 'https://p.example.workers.dev/', signer, fetchImpl: f, rps: 1000 });
  await c2.get('/markets', { limit: 1 });
  assert.equal(calls[calls.length - 1][1], 'https://p.example.workers.dev/demo/trade-api/v2/markets?limit=1');
});

// ------------------------------------------------------------------ classification / strikes
test('classification and integer strike semantics', () => {
  assert.equal(classify({ series: 'KXHIGHNY', title: '', yesSub: '' }).family, 'weather');
  assert.equal(classify({ series: 'KXLOWTCHI', title: '', yesSub: '' }).dir, 'low');
  assert.equal(classify({ series: 'KXBTCD', title: '', yesSub: '' }).coin, 'BTC');
  assert.equal(classify({ series: 'KXNBAGAME', title: '', yesSub: '' }).league, 'NBA');
  assert.equal(classify({ series: 'KXFOO', title: 'Will CPI rise?', yesSub: '' }).category, 'Economics');
  assert.deepEqual(strikeToIntRange({ strikeType: 'greater', floor: 45.5, cap: null }), [46, Infinity]);
  assert.deepEqual(strikeToIntRange({ strikeType: 'greater', floor: 45, cap: null }), [46, Infinity]);
  assert.deepEqual(strikeToIntRange({ strikeType: 'less', floor: null, cap: 45 }), [-Infinity, 44]);
  assert.deepEqual(strikeToIntRange({ strikeType: 'less', floor: null, cap: 45.5 }), [-Infinity, 45]);
  assert.deepEqual(strikeToIntRange({ strikeType: 'between', floor: 45, cap: 46 }), [45, 46]);
  assert.deepEqual(strikeToRange({ strikeType: 'between', floor: 95000, cap: 95249.99 }), [95000, 95249.99]);
});

// ------------------------------------------------------------------ crypto
test('crypto probabilities: sanity, monotonic, partition sums to 1', () => {
  const base = { S0: 100000, T: 3600, sigma: 0.55 / Math.sqrt(31536000), nu: 5 };
  near(probCrypto({ ...base, lo: 100000, hi: Infinity }), 0.5, 0.01);
  assert.ok(probCrypto({ ...base, lo: 99000, hi: Infinity }) > probCrypto({ ...base, lo: 101000, hi: Infinity }));
  const cuts = [0, 98000, 99000, 100000, 101000, 102000, Infinity];
  let s = 0; for (let i = 0; i < cuts.length - 1; i++) s += probCrypto({ ...base, lo: cuts[i], hi: cuts[i + 1] });
  near(s, 1, 1e-9);
  assert.ok(probCrypto({ ...base, T: 60, lo: 101000, hi: Infinity }) < 0.001);
  near(probCrypto({ ...base, lo: 100000, hi: Infinity, T: 3600 * 24 * 365 }), 0.5, 0.2); // runs without NaN on long horizons
});

// ------------------------------------------------------------------ sports
test('sports: margin model behaves', () => {
  const L = LEAGUES.NBA;
  const g = (hs, as, period, clockSec, state = 'in') => ({ state, period, clockSec, displayClock: '', home: { score: hs, abbr: 'BOS' }, away: { score: as, abbr: 'LAL' }, odds: { homeML: NaN, awayML: NaN, details: '' }, completed: false });
  const late = marginModel(g(100, 90, 4, 120), L); assert.ok(homeWinFromMargin(late) > 0.99);
  const tie = marginModel(g(80, 80, 4, 10), L); near(homeWinFromMargin(tie), 0.5, 0.08); // only the small home-adv prior separates it
  const early = marginModel(g(0, 0, 1, 12 * 60), L); assert.ok(homeWinFromMargin(early) > 0.55 && homeWinFromMargin(early) < 0.7);
  const withOdds = marginModel({ ...g(0, 0, 1, 720, 'pre'), odds: { homeML: -300, awayML: 250, details: '' } }, L);
  assert.ok(homeWinFromMargin(withOdds) > 0.7);
  const sp = marginModel({ ...g(0, 0, 1, 720, 'pre'), odds: { homeML: NaN, awayML: NaN, details: 'BOS -7.5' } }, L);
  near(sp.mu, 7.5, 1e-9);
  const pr = soccerProbs({ state: 'in', period: 2, displayClock: "80'", home: { score: 1 }, away: { score: 0 } });
  near(pr.home + pr.draw + pr.away, 1, 1e-9); assert.ok(pr.home > 0.8);
  assert.equal(soccerProbs({ state: 'post', completed: true, home: { score: 1 }, away: { score: 1 } }).draw, 1);
});
test('ESPN parsing + team matching + yes side', () => {
  const ev = parseEspnEvent({ id: '1', date: '2025-11-29T00:00Z', status: { period: 2, clock: 300, displayClock: '5:00', type: { state: 'in', completed: false, detail: 'Q2' } }, competitions: [{ competitors: [{ homeAway: 'home', score: '50', team: { displayName: 'Boston Celtics', shortDisplayName: 'Celtics', name: 'Celtics', location: 'Boston', abbreviation: 'BOS' } }, { homeAway: 'away', score: '48', team: { displayName: 'Los Angeles Lakers', shortDisplayName: 'Lakers', name: 'Lakers', location: 'Los Angeles', abbreviation: 'LAL' } }], odds: [{ details: 'BOS -4.5', overUnder: 220, spread: -4.5, homeTeamOdds: { favorite: true, moneyLine: -180 }, awayTeamOdds: { moneyLine: 150 } }] }] });
  assert.equal(ev.home.score, 50); assert.equal(ev.odds.homeML, -180);
  const m = { title: 'Los Angeles at Boston Winner?', subtitle: '', yesSub: 'Boston', noSub: 'Los Angeles', ticker: 'KXNBAGAME-25NOV29LALBOS-BOS', closeMs: Date.now() };
  assert.equal(matchGame(m, [ev]), ev); assert.equal(yesSide(m, ev), 'home');
  assert.equal(yesSide({ ...m, yesSub: 'Los Angeles' }, ev), 'away');
});

// ------------------------------------------------------------------ edge, risk, portfolio
test('Bayesian posterior shrinks toward the market as model precision falls', () => {
  const tight = posterior(0.8, 0.01, 0.5, 30), loose = posterior(0.8, 0.3, 0.5, 30);
  assert.ok(tight.p > 0.78); assert.ok(loose.p < 0.55);
  near(posterior(0.7, 0.05, null, 30).p, 0.7, 1e-9);
});
test('edge: picks correct side, subtracts fees, requires lower-bound edge', () => {
  const s = settings(); s.edge.minWinProb = 0; // this test isolates the edge maths; the win-chance filter has its own test
  const m = { bid: 0.2, ask: 0.22, askSize: 100, bidSize: 100, last: 0.21 };
  const buyYes = evaluateMarket(m, { p: 0.5, se: 0.03 }, s);
  assert.equal(buyYes.best.side, 'yes'); assert.equal(buyYes.reasons.length, 0);
  near(buyYes.best.fee1, feeDollars({ price: 0.22, count: 20 }) / 20, 1e-9);
  const buyNo = evaluateMarket({ bid: 0.78, ask: 0.8, askSize: 100, bidSize: 100 }, { p: 0.5, se: 0.03 }, s);
  assert.equal(buyNo.best.side, 'no');
  const noisy = evaluateMarket(m, { p: 0.5, se: 0.3 }, s); assert.ok(noisy.reasons.length > 0, 'imprecise model must not trade');
  const wide = evaluateMarket({ bid: 0.1, ask: 0.3, askSize: 100, bidSize: 100 }, { p: 0.9, se: 0.01 }, s); assert.ok(wide.reasons.some((r) => /spread/.test(r)));
  const thin = evaluateMarket({ ...m, askSize: 1 }, { p: 0.5, se: 0.03 }, s); assert.ok(thin.reasons.some((r) => /thin/.test(r)));
  near(kellyStake({ lcb: 0.6, cost: 0.5, bankroll: 1000, fraction: 0.25 }), 0.2 * 0.25 * 1000, 1e-9);
  assert.equal(kellyStake({ lcb: 0.4, cost: 0.5, bankroll: 1000, fraction: 0.25 }), 0);
});
test('risk: caps, daily loss halt, drawdown kill switch persists (hard-stop mode)', () => {
  const s = settings(); s.risk.hardStops = true; const rm = new RiskManager(() => s);
  const snap = { equity: 1000, cash: 1000, peak: 1000, dayStart: 1000, openCount: 0, exposure: { total: 0, byEvent: {}, byCategory: {}, byTicker: {} } };
  const cand = { ticker: 'T', event: 'E', category: 'Weather', price: 0.3, fee1: 0.02, lcb: 0.7 };
  const z = rm.size(cand, snap); assert.ok(z.count > 0); assert.ok(z.stake <= 0.02 * 1000 + 0.5, 'per-trade cap');
  const tight = rm.size(cand, { ...snap, exposure: { total: 0, byEvent: { E: 49.9 }, byCategory: {}, byTicker: {} } }); assert.equal(tight.count, 0);
  assert.equal(rm.checkSystem(snap).ok, true);
  assert.equal(rm.checkSystem({ ...snap, equity: 940 }).ok, false); // -6% day
  const rm2 = new RiskManager(() => s);
  assert.equal(rm2.checkSystem({ ...snap, peak: 1200, equity: 1000, dayStart: 1000 }).ok, false); // 16.7% drawdown
  assert.ok(rm2.kill.on); assert.equal(rm2.checkSystem(snap).ok, false); rm2.reset(); assert.equal(rm2.checkSystem(snap).ok, true);
});
test('ledger P&L: buy, sell, settle (win & loss) reconcile with cash', () => {
  const l = new Ledger({ bankroll: 1000 });
  l.buy({ ticker: 'A', side: 'yes', count: 100, price: 0.4, fee: 1.68, meta: { event: 'E', category: 'W', family: 'weather' } });
  near(l.cash, 1000 - 40 - 1.68, 1e-9);
  l.settle('A', 'yes'); near(l.cash, 1000 - 40 - 1.68 + 100, 1e-9);
  near(l.closed[0].pnl, 60 - 1.68, 1e-9);
  l.buy({ ticker: 'B', side: 'no', count: 10, price: 0.6, fee: 0.17, meta: { event: 'E2', category: 'W', family: 'weather' } });
  l.settle('B', 'yes'); near(l.closed[1].pnl, -6.17, 1e-9);
  l.buy({ ticker: 'C', side: 'yes', count: 10, price: 0.5, fee: 0.2, meta: { event: 'E3', category: 'W', family: 'sports' } });
  l.sell({ ticker: 'C', side: 'yes', count: 4, price: 0.6, fee: 0.1 });
  near(l.positions.get('C|yes').count, 6, 1e-9); near(l.closed[2].pnl, 4 * 0.6 - 0.1 - (5.2 * 0.4), 1e-9);
  const snap = l.snapshot(new Map([['C', { bid: 0.55, ask: 0.57 }]]));
  near(snap.mtm, 6 * 0.55, 1e-9);
  const st = l.stats(); assert.equal(st.n, 3);
});

// ------------------------------------------------------------------ arbitrage
test('arbitrage detection: ladder and exhaustive bracket sets; no false positives on fair books', () => {
  const mk = (ticker, st, floor, cap, bid, ask) => ({ ticker, event: 'KXHIGHNY-25NOV29', series: 'KXHIGHNY', strikeType: st, floor, cap, bid, ask, askSize: 50, bidSize: 50 });
  const fee = () => ({ feeType: 'quadratic', multiplier: 1 });
  // fair partition: asks sum to 1.04 (spread), bids sum to 0.96
  const fair = [mk('a', 'less', null, 45, 0.1, 0.12), mk('b', 'between', 45, 46, 0.2, 0.22), mk('c', 'between', 47, 48, 0.3, 0.32), mk('d', 'between', 49, 50, 0.2, 0.22), mk('e', 'greater', 50, null, 0.16, 0.18)];
  assert.equal(findArbs(fair, fee).length, 0);
  // underpriced set: asks sum to 0.85
  const cheap = fair.map((m) => ({ ...m, ask: +(m.ask * 0.8).toFixed(2), bid: +(m.bid * 0.8).toFixed(2) }));
  const a = findArbs(cheap, fee);
  assert.ok(a.some((x) => x.kind === 'bracket-yes' && x.profit > 0.3), JSON.stringify(a.map((x) => [x.kind, x.profit])));
  // non-exhaustive (gap between brackets) must be rejected
  const gap = cheap.filter((m) => m.ticker !== 'c');
  assert.ok(!findArbs(gap, fee).some((x) => x.kind.startsWith('bracket')));
  // ladder violation: P(>80) priced below P(>85)
  const lad = [{ ticker: 'x80', event: 'EV', series: 'KXBTCD', strikeType: 'greater', floor: 80, cap: null, bid: 0.3, ask: 0.32, askSize: 30, bidSize: 30 }, { ticker: 'x85', event: 'EV', series: 'KXBTCD', strikeType: 'greater', floor: 85, cap: null, bid: 0.45, ask: 0.47, askSize: 30, bidSize: 30 }];
  const la = findArbs(lad, fee); assert.equal(la.length, 1); assert.equal(la[0].kind, 'ladder'); assert.ok(la[0].profit > 0);
  near(la[0].legs.find((l) => l.side === 'no').price, 0.55, 1e-9);
});

// ------------------------------------------------------------------ lab: walk-forward statistics
function synth({ n, bias, seed, events = 300 }) {
  // rows with a quote at ask/bid; outcome probability = price + bias for cheap YES (long-shot bias) when bias>0 means YES *over*-priced
  const rng = U.mulberry32(seed); const rows = [];
  for (let e = 0; e < events; e++) {
    for (let k = 0; k < n; k++) {
      const price = 0.05 + 0.9 * rng();
      const spread = 0.02;
      const ask = Math.min(0.98, price + spread / 2), bid = Math.max(0.02, price - spread / 2);
      const trueP = price < 0.2 ? Math.max(0.005, price - bias) : price; // longshots win less often than priced
      rows.push({ ticker: `T${e}-${k}`, event: `E${e}`, series: 'S', category: 'Other', h: 6, bid, ask, result: rng() < trueP ? 1 : 0, closeTs: 1_700_000_000 + e * 3600 });
    }
  }
  return rows;
}
test('walk-forward: detects an injected longshot bias out-of-sample', () => {
  const wf = walkForward(toTrades(synth({ n: 8, bias: 0.06, seed: 11 })));
  assert.ok(!wf.error); assert.ok(wf.rules.length > 0, 'should find rule(s) in training data');
  assert.ok(wf.rules.some((r) => r.side === 'no' && r.hi <= 0.3 + 1e-9 ? false : true));
  assert.ok(wf.overall.pass, `OOS should pass; got n=${wf.overall.n} t=${wf.overall.t}`);
  assert.ok(deployableRules(wf).length > 0);
});
test('walk-forward: does not hallucinate edge in fair (unbiased) data — false-positive rate', () => {
  let fp = 0; const trials = 20;
  for (let s = 0; s < trials; s++) {
    const wf = walkForward(toTrades(synth({ n: 8, bias: 0, seed: 100 + s, events: 200 })));
    if (!wf.error && deployableRules(wf).length > 0) fp++;
  }
  assert.ok(fp <= 2, `false positives ${fp}/${trials}`); // fees make fair data a losing proposition → should be ~0
});
test('bucket table & snapshotAt helpers', () => {
  const t = bucketTable(toTrades(synth({ n: 5, bias: 0, seed: 5, events: 100 })), 10); assert.ok(t.length > 0);
  const c = [{ end_period_ts: 100, yes_bid: { close_dollars: '0.40' }, yes_ask: { close_dollars: '0.45' } }, { end_period_ts: 200, yes_bid: { close_dollars: '0.50' }, yes_ask: { close_dollars: '0.55' } }];
  near(snapshotAt(c, 150).bid, 0.4); assert.equal(snapshotAt(c, 50), null);
  assert.equal(snapshotAt([{ end_period_ts: 1, yes_bid: { close_dollars: null }, yes_ask: { close_dollars: '0.5' } }], 10), null);
});

// ------------------------------------------------------------------ analytics: scoring & gate
test('scorecard: a better-than-market model shows positive skill; a noisy one does not', () => {
  const rng = U.mulberry32(9); const good = [], bad = [];
  for (let e = 0; e < 600; e++) {
    const truth = rng(); const y = rng() < truth ? 1 : 0;
    const q = Math.min(0.97, Math.max(0.03, truth + 0.2 * U.gauss(rng)));
    good.push({ ticker: 'G' + e, event: 'E' + e, family: 'weather', p: Math.min(0.97, Math.max(0.03, truth + 0.03 * U.gauss(rng))), q, result: y });
    bad.push({ ticker: 'B' + e, event: 'E' + e, family: 'sports', p: Math.min(0.97, Math.max(0.03, truth + 0.25 * U.gauss(rng))), q, result: y });
  }
  const a = scoreFamily(good), b = scoreFamily(bad);
  assert.ok(a.skill > 0 && a.t > 1.65, `good skill=${a.skill} t=${a.t}`); assert.ok(!(b.skill > 0 && b.t > 1.65), `bad skill=${b.skill} t=${b.t}`);
  const s = settings(); const led = new Ledger({ bankroll: 1000 });
  const gate = gateStatus('weather', good, led, s);
  assert.equal(gate.pass, false); assert.ok(gate.reasons.some((r) => /test trades/.test(r)), 'needs paper (or replayed) trades too');
});
test('sweepReplay refuses small samples', () => { assert.ok(sweepReplay([], settings()).error); });

// ------------------------------------------------------------------ end-to-end engine with mocked network
test('end-to-end (mocked network): scan → weather model → edge → size → paper trade → settle → log', async () => {
  const w = mockWorld();
  const s = settings(); s.autoTrade = true; s.edge.minEdge = 0.04; s.edge.minWinProb = 0; s.learn.enabled = false; s.exec.confirmScans = 1; // pipeline mechanics; filters, learning and the two-look confirmation have their own tests
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => w.now + (Date.now() - w.t0) });
  eng.client.minGap = 0;
  await eng.init(); eng.running = true;
  await eng.scanFull();
  assert.equal(eng.scan.nMarkets, 6, 'scanned all brackets');
  const byT = new Map(eng.cands.map((c) => [c.ticker.split('-').pop(), c]));
  assert.ok(byT.size >= 5, 'every bracket got a model prediction');
  const sumP = [...byT.values()].reduce((a, c) => a + (c.side === 'yes' ? c.pRaw : c.pRaw), 0);
  near(sumP, 1, 0.02, 'raw bracket probabilities form a distribution');
  const mid = byT.get('B49.5');
  assert.equal(mid.side, 'yes'); assert.ok(mid.evCons > 0.04, `49-50 bracket is underpriced; evCons=${mid.evCons}`);
  assert.ok(byT.get('T45').side === 'no' || byT.get('T45').evCons < 0.04, 'overpriced far tail is not bought as YES');
  assert.ok(eng.ledger.positions.size >= 1, 'auto-trade opened paper positions');
  const pos = [...eng.ledger.positions.values()];
  assert.ok(pos.every((p) => p.family === 'weather'));
  const exposure = pos.reduce((a, p) => a + p.cost, 0);
  assert.ok(exposure <= 0.05 * 1000 + 1, `event cap respected, exposure=${exposure}`);
  assert.ok(eng.preds.length >= 5, 'predictions are logged for learning');
  // settle: bracket 49-50 wins
  w.markets.forEach((m) => { m.status = 'finalized'; m.result = m.ticker.endsWith('B49.5') ? 'yes' : 'no'; });
  eng.executor.settleFromMarkets(w.markets.map(normalizeMarket));
  assert.equal(eng.ledger.positions.size, 0); assert.ok(eng.ledger.closed.length >= 1);
  const win = eng.ledger.closed.find((c) => c.ticker.endsWith('B49.5'));
  assert.ok(!win || win.pnl > 0, 'winning bracket yields profit');
});
test('end-to-end: live mode refuses to send orders unless armed + gate passed', async () => {
  const w = mockWorld();
  const s = settings(); s.mode = 'live'; s.autoTrade = true;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: w.fetchImpl, now: () => w.now + (Date.now() - w.t0) });
  eng.client.minGap = 0; await eng.init(); eng.running = true;
  eng.ledgers.live = new Ledger({ bankroll: 1000, mode: 'live' }); eng.executor.ledger = eng.ledger;
  await eng.scanFull();
  assert.equal(eng.ledger.positions.size, 0);
  const c = eng.cands.find((x) => x.status === 'ready');
  assert.ok(c, 'a ready candidate exists');
  let r = await eng.executor.submit({ ...c, count: 5 }, { gatePass: true }); assert.match(r.reason, /not armed/);
  s.liveArmed = true; eng.signer = { sign: async () => ({}) }; eng.client.signer = eng.signer;
  r = await eng.executor.submit({ ...c, count: 5 }, { gatePass: false }); assert.match(r.reason, /gate/);
  eng.risk.trip('test'); r = await eng.executor.submit({ ...c, count: 5 }, { gatePass: true, manual: true }); assert.match(r.reason, /KILL/);
  assert.ok(!w.calls.some((u) => u.includes('/portfolio/orders')), 'no order request was ever sent');
});
test('config deepMerge keeps new defaults when old settings are loaded', () => {
  const m = deepMerge(DEFAULTS, { risk: { kellyFraction: 0.1 } });
  assert.equal(m.risk.kellyFraction, 0.1); assert.equal(m.risk.maxTradePct, DEFAULTS.risk.maxTradePct);
});

// ------------------------------------------------------------------ demo exchange, arb sizing, self-test
test('demo world is deterministic for a given (seed, time) and differs across seeds', async () => {
  const t = Date.parse('2026-06-10T12:30:00Z');
  const get = async (seed) => { const w = createDemoWorld({ now: () => t, seed }); const r = await w.fetchImpl('https://external-api.demo.kalshi.co/trade-api/v2/markets?status=open&limit=200'); return JSON.stringify((await r.json()).markets.slice(0, 20)); };
  const a = await get('x'), b = await get('x'), c = await get('y');
  assert.equal(a, b); assert.notEqual(a, c); assert.ok(a.length > 100);
});
test('rescaleArb shrinks a basket, keeps it profitable, and rejects when nothing fits', () => {
  const meta = { feeType: 'quadratic', feeMult: 0.07 };
  const arb = { n: 10, legs: [{ price: 0.3, feeMeta: meta }, { price: 0.3, feeMeta: meta }], cost: 6, fees: 0, minPayout: 10, profit: 4, roi: 0.6 };
  const r = rescaleArb(arb, 3);
  assert.ok(r && r.n >= 1 && r.n < 10 && r.profit > 0 && r.cost + r.fees <= 3 + 1e-9);
  assert.equal(rescaleArb(arb, 0.1), null);
});
test('demo mode: engine scans the simulated exchange and finds priced candidates', async () => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'unit' });
  const eng = new Engine({ settings: demoSettings(DEFAULTS), store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init();
  for (let i = 0; i < 4; i++) { t += 120_000; await eng.scanFull(); }
  assert.ok(eng.cands.length > 10, 'candidates ' + eng.cands.length);
  assert.ok(eng.cands.every((c) => c.pYes >= 0 && c.pYes <= 1 || c.p === undefined || (c.p >= 0 && c.p <= 1)));
});
test('SELF-TEST: every strategy and bot passes end-to-end on the simulated exchange', async () => {
  const res = await runSelfTest({});
  const bad = res.results.filter((r) => !r.ok);
  assert.equal(bad.length, 0, bad.map((r) => `${r.group}/${r.name}: ${r.detail}`).join('\n'));
  assert.ok(res.passed >= 25, 'ran ' + res.passed);
});


// ------------------------------------------------------------------ v3: win-chance filter, presets, learning, baskets, trade log, coach
test('edge: win-chance filter blocks long shots even when the edge is positive', () => {
  const s = settings(); const m = { bid: 0.2, ask: 0.22, askSize: 100, bidSize: 100 };
  const lowWin = evaluateMarket(m, { p: 0.5, se: 0.03 }, s); // ~50% to win, under the 60% default
  assert.ok(lowWin.reasons.some((r) => /win chance/.test(r)), lowWin.reasons.join());
  s.edge.minWinProb = 0.4; assert.equal(evaluateMarket(m, { p: 0.5, se: 0.03 }, s).reasons.length, 0);
  const sure = evaluateMarket({ bid: 0.7, ask: 0.72, askSize: 100, bidSize: 100 }, { p: 0.95, se: 0.01 }, settings());
  assert.equal(sure.reasons.length, 0); assert.ok(sure.best.pSide > 0.6);
});
test('presets: apply, detect, defaults are "balanced", safe is stricter than active', () => {
  assert.equal(detectPreset(settings()), 'balanced');
  const a = applyPreset(settings(), 'active'), sf = applyPreset(settings(), 'safe');
  assert.equal(detectPreset(a), 'active'); assert.equal(detectPreset(sf), 'safe');
  assert.ok(sf.edge.minWinProb > DEFAULTS.edge.minWinProb && DEFAULTS.edge.minWinProb > a.edge.minWinProb);
  assert.ok(sf.risk.maxTradePct < a.risk.maxTradePct);
  const c = settings(); c.edge.minEdge = 0.0123; assert.equal(detectPreset(c), 'custom');
  assert.deepEqual(Object.keys(PRESETS).sort(), ['active', 'balanced', 'challenge', 'safe', 'sprint']);
  assert.deepEqual(applyPreset(applyPreset(settings(), 'challenge'), 'balanced').risk, applyPreset(settings(), 'balanced').risk, 'leaving Challenge puts every limit back');
});
test('learning: an over-confident model is down-weighted, an informative one is trusted', () => {
  const rng = U.mulberry32(11), good = [], bad = [];
  for (let i = 0; i < 400; i++) {
    const truth = rng() < 0.5 ? 0.3 : 0.7, q = 0.5, y = rng() < truth ? 1 : 0;
    good.push({ ticker: 'g' + i, family: 'good', ts: i, q, pRaw: truth, result: y });          // knows the real probability
    bad.push({ ticker: 'b' + i, family: 'bad', ts: i, q, pRaw: rng() < 0.5 ? 0.9 : 0.1, result: y }); // confident noise
  }
  const rec = trackRecord([...good, ...bad]);
  assert.ok(rec.good.k > 0.7, 'informative model k=' + rec.good.k); assert.ok(rec.bad.k < 0.2, 'noise model k=' + rec.bad.k);
  const few = trackRecord(good.slice(0, 5)); assert.equal(few.good.k, 0.7, 'too little data → starting trust');
  near(trust(0.9, 0.5, { k: 0 }, { enabled: true }), 0.5, 1e-9); near(trust(0.9, 0.5, { k: 1 }, { enabled: true }), 0.9, 1e-9);
  near(trust(0.9, 0.5, { k: 0 }, { enabled: false }), 0.9, 1e-9, 'learning off → raw model');
});
test('ledger: legs of one arbitrage basket count as ONE trade (and only once fully closed)', () => {
  const L = new Ledger({ bankroll: 1000 });
  const legs = ['A', 'B', 'C'].map((t) => ({ ticker: 'E-' + t, side: 'yes', count: 10, price: 0.3, fee: 0.2 }));
  for (const l of legs) L.buy({ ...l, meta: { event: 'E', family: 'arb', category: 'Arbitrage', basket: 'bk1' } });
  L.settle('E-A', 'yes'); L.settle('E-B', 'no');
  assert.equal(L.stats().n, 0, 'basket not counted until every leg is closed');
  L.settle('E-C', 'no');
  const st = L.stats(); assert.equal(st.n, 1); assert.equal(L.closed.length, 3);
  near(st.pnl, 10 - 3 * 3.2 + 0 , 1e-6, 'basket P&L is the sum of legs'); assert.equal(st.winRate, 1 * (st.pnl > 0 ? 1 : 0));
  L.buy({ ticker: 'X', side: 'yes', count: 5, price: 0.5, fee: 0.1, meta: { family: 'weather' } }); L.settle('X', 'no');
  assert.equal(L.stats().n, 2, 'ordinary trades still count individually');
});
test('explain / trade log: every trade carries the data behind it and exports flat', () => {
  const cand = { family: 'weather', side: 'yes', price: 0.4, fee1: 0.02, pSide: 0.71, p: 0.71, pRaw: 0.74, q: 0.41, evPoint: 0.29, evCons: 0.21, bid: 0.38, ask: 0.4, features: { city: 'NYC', date: '2026-06-11', dir: 'high', ensMean: 71.4, ensSd: 1.1, sigma: 1.8, src: 'gfs025(31)+NWS' } };
  const ex = explain(cand); assert.match(ex.lines.join(' '), /NYC.*71\.4°F/); assert.match(ex.lines.join(' '), /71%/);
  const w = buildWhy(cand, { avg: 0.4, fee: 0.2, count: 10 }); assert.ok(w.text.length > 40); near(w.modelWinProb, 0.71);
  const L = new Ledger({ bankroll: 1000 });
  L.buy({ ticker: 'T1', side: 'yes', count: 10, price: 0.4, fee: 0.2, meta: { family: 'weather', category: 'Weather', event: 'E1', title: 'Test', why: w } });
  L.buy({ ticker: 'T2', side: 'no', count: 5, price: 0.6, fee: 0.1, meta: { family: 'crypto', category: 'Crypto', event: 'E2', title: 'Test 2', why: w } });
  L.settle('T2', 'yes');
  const rows = tradeRows({ ledger: L, markets: new Map(), predByTicker: new Map() });
  assert.equal(rows.length, 2); const open = rows.find((r) => r.status === 'open'), lost = rows.find((r) => r.status === 'lost');
  assert.ok(open && lost && open.why.text && lost.pnl < 0);
  const flat = flattenTrade(lost); assert.equal(flat.status, 'lost'); assert.ok(flat.why.length > 20 && flat.model_win_chance_pct === 71);
  const sm = tradeSummary(rows); assert.equal(sm.closed, 1); assert.equal(sm.open, 1); assert.equal(sm.winRate, 0);
});
test('coach: search finds the right place, steps follow the user, "why no trades" explains a stopped engine', () => {
  assert.match(coachSearch('export my trades to excel')[0].label, /Export/); assert.match(coachSearch('api key connect')[0].label, /Connect/);
  assert.match(coachSearch('change risk limit')[0].label, /Risk/); assert.ok(coachSearch('zzzz qqqq').length === 0);
  assert.equal(coachSteps({ mode: 'demo', running: false })[0].id, 'start');
  assert.equal(coachSteps({ mode: 'demo', running: true, scanned: true, autoTrade: false })[0].id, 'auto');
  assert.equal(coachSteps({ mode: 'demo', running: true, scanned: true, autoTrade: true, nTrades: 3 })[0].id, 'review');
  const eng = new Engine({ settings: settings(), store: new MemStore() }); const w = whyNoTrades(eng);
  assert.match(w.headline, /stopped/);
});
test('demo (simulated): Balanced style wins a clear majority of its finished trades — machinery check, NOT a profitability claim', async () => {
  let n = 0, wins = 0, pnl = 0, withWhy = 0, total = 0;
  for (const seed of ['t1', 't2', 't3']) {
    let t = Date.parse('2026-06-10T12:00:00Z');
    const world = createDemoWorld({ now: () => t, seed });
    const s = demoSettings(DEFAULTS); s.autoTrade = true;
    const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
    await eng.init(); eng.running = true;
    let i = 0;
    for (let m = 0; m < 150; m += 2) { t += 120_000; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
    const st = eng.ledger.stats(); n += st.n; wins += st.winRate * st.n; pnl += st.pnl;
    for (const r of eng.trades()) { total++; if (r.why && r.why.text) withWhy++; }
  }
  assert.ok(n >= 25, 'enough trades: ' + n); assert.ok(wins / n >= 0.6, `win rate ${(100 * wins / n).toFixed(0)}% on ${n} trades`); assert.ok(pnl > 0, 'pnl ' + pnl.toFixed(2));
  assert.equal(withWhy, total, 'every trade records why it was taken');
});
test('executor: hedged arbitrage legs are never sold off individually', async () => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'arbhold' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; s.exec.minHoldSec = 0; s.exec.exitMargin = 0;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true; let i = 0;
  for (let m = 0; m < 240; m += 2) { t += 120_000; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
  const arbExits = eng.ledger.closed.filter((c) => c.basket && String(c.reason).startsWith('exit'));
  assert.equal(arbExits.length, 0, 'basket legs only close by settlement');
});

// ------------------------------------------------------------------ run
for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
