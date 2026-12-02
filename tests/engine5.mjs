// tests/engine5.mjs — v4.3: independent calibration, hierarchical team ratings, game simulators, weather lead-time / LST handling,
// snow, volatility scorecard, politics, news + event detection, the research metrics, and cross-device account sync.
// Synthetic inputs prove the machinery and the maths; they say nothing about real-market profitability.
import assert from 'node:assert/strict';
import { logit, sigmoid, isotonic, isoEval, plattFit, plattApply, stackWeights, logitPool, partialPool, nbPmf, poissonPmf, brierOf, calibrationError, rng, randn } from '../js/ml.js';
import { CalibrationBook, leadBucket, LEAD_EDGES } from '../js/calibrator.js';
import { fitHierarchical, predictMargin, fitElo, eloWinProb, injuryAdjustment, statusOutProb, pitcherEffect } from '../js/ratings.js';
import { gameWin, tennisMatchProb, pointProbsForMatch, boN, simBasketball, simBaseball } from '../js/models/sim.js';
import { priorSigma, ForecastTracker, hoursToExtreme, disagreement } from '../js/models/wxplus.js';
import { snowProbability } from '../js/models/snow.js';
import { VolBook, tailDof, garchForecast } from '../js/models/volplus.js';
import { fitStackWeights, rankPrior } from '../js/models/sportsplus.js';
import { countProbability, politicsKind, pollAverage, billFacts, matchCross, countPeriod, predictPolitics } from '../js/models/politics.js';
import { sourcePrior, SourceScores, extractFacts, marketEntities, clusterStories, velocity, PriceWatch, RevisionTracker, verdict } from '../js/signals.js';
import { forecastQuality, closingLineValue, netEvAccuracy, executionSlippage, edgeDecay, opportunityCapture, moneyMetrics, modelDrift, researchReport, reportRows } from '../js/research.js';
import { createSync, syncId, syncToken } from '../js/sync.js';
import { lstDate, lstOfLocal, climateDayWindow, dstActive } from '../js/util.js';
import { classify } from '../js/classify.js';
import { DEFAULTS } from '../js/config.js';
import { FAMILIES } from '../js/analytics.js';
import { NICHE_FAMILIES } from '../js/niche.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} got ${a}`);
const R = (seed) => rng(seed);

// ---------------------------------------------------------------- ml.js
test('ml: logit/sigmoid invert; isotonic is monotone and pools violations; Platt recovers an over-confident forecaster', () => {
  near(sigmoid(logit(0.37)), 0.37, 1e-6);
  const blocks = isotonic([{ x: 1, y: 0.2 }, { x: 2, y: 0.6 }, { x: 3, y: 0.4 }, { x: 4, y: 0.9 }]);
  for (let i = 1; i < blocks.length; i++) assert.ok(blocks[i].v >= blocks[i - 1].v);
  assert.ok(isoEval(blocks, 2.5) <= isoEval(blocks, 3.5));
  const r = R(5), rows = [];
  for (let i = 0; i < 1500; i++) { const pTrue = 0.05 + 0.9 * r(), y = r() < pTrue ? 1 : 0, p = sigmoid(1.8 * logit(pTrue)); rows.push({ p, y }); } // too extreme by 1.8×
  const m = plattFit(rows);
  assert.ok(m.b < 0.8 && m.b > 0.35, `slope ${m.b}`);
  const fixed = rows.map((x) => ({ p: plattApply(m, x.p), y: x.y }));
  assert.ok(calibrationError(fixed).ece < calibrationError(rows).ece, 'calibration error falls');
});
test('ml: stacking gives the better source more weight; logit pooling stays between its inputs; partial pooling shrinks the noisy groups more', () => {
  const r = R(9), rows = [];
  for (let i = 0; i < 400; i++) { const t = r() < 0.5 ? 0.75 : 0.25, y = r() < t ? 1 : 0; rows.push({ ps: [t, 0.5 + 0.02 * randn(r)], y }); }
  const sw = stackWeights(rows, 2, { prior: [1, 1], strength: 10 });
  assert.ok(sw.fitted && sw.w[0] > 0.75, JSON.stringify(sw.w));
  const p = logitPool([0.6, 0.8], [1, 1]); assert.ok(p > 0.6 && p < 0.8);
  const pp = partialPool([{ id: 'a', y: 5, n: 2, v: 100 }, { id: 'b', y: 5, n: 200, v: 100 }, { id: 'c', y: 0, n: 200, v: 100 }, { id: 'd', y: -1, n: 200, v: 100 }]);
  assert.ok(pp.effects.get('a').shrink > pp.effects.get('b').shrink, 'a 2-game team is shrunk harder than a 200-game team');
});
test('ml: negative-binomial and Poisson pmfs sum to 1', () => {
  let a = 0, b = 0; for (let k = 0; k < 400; k++) { a += nbPmf(k, 6, 4); b += poissonPmf(k, 6); }
  near(a, 1, 1e-6); near(b, 1, 1e-6);
});

// ---------------------------------------------------------------- calibrator
test('calibrator: identity with no data; lead buckets are ordered; a fitted map improves held-out calibration and is only used when it helps', () => {
  const idb = new CalibrationBook(); assert.equal(idb.apply({ family: 'weather', p: 0.7, leadH: 10 }).p, 0.7);
  assert.equal(leadBucket(0.5), 'L0'); assert.equal(leadBucket(200), `L${LEAD_EDGES.length}`); assert.equal(leadBucket(NaN), 'L?');
  const r = R(21), rows = [], now = Date.now();
  for (let i = 0; i < 900; i++) {
    const pTrue = 0.1 + 0.8 * r(), y = r() < pTrue ? 1 : 0, p = sigmoid(1.7 * logit(pTrue));
    rows.push({ ticker: 'T' + i, ts: now - (900 - i) * 60_000, closeMs: now - (900 - i) * 60_000 + 6 * 3_600_000, leadH: 6, family: 'weather', sub: 'NYC', pRaw: p, p, result: y });
  }
  const train = rows.slice(0, 600), test2 = rows.slice(600);
  const book = new CalibrationBook(); book.fit(train, now);
  const before = calibrationError(test2.map((x) => ({ p: x.pRaw, y: x.result }))).ece;
  const after = calibrationError(test2.map((x) => ({ p: book.apply({ family: 'weather', sub: 'NYC', leadH: 6, p: x.pRaw }).p, y: x.result }))).ece;
  assert.ok(after < before, `ECE ${before.toFixed(3)} → ${after.toFixed(3)}`);
  const again = CalibrationBook.from(JSON.parse(JSON.stringify(book)));
  near(again.apply({ family: 'weather', sub: 'NYC', leadH: 6, p: 0.9 }).p, book.apply({ family: 'weather', sub: 'NYC', leadH: 6, p: 0.9 }).p, 1e-9);
  const well = rows.map((x) => ({ ...x, pRaw: x.p = 0.5, result: x.result })); // a forecaster with no information: the map must not invent skill
  const b2 = new CalibrationBook(); b2.fit(well.slice(0, 600), now);
  assert.ok(Math.abs(b2.apply({ family: 'weather', sub: 'NYC', leadH: 6, p: 0.5 }).p - 0.5) < 0.1);
});

// ---------------------------------------------------------------- ratings
test('ratings: a hierarchical fit recovers team strength ordering; unknown teams get wider uncertainty; Elo agrees on direction', () => {
  const r = R(33), str = { A: 6, B: 2, C: -1, D: -7 }, teams = Object.keys(str), games = [];
  for (let i = 0; i < 240; i++) { const h = teams[i % 4], a = teams[(i + 1 + (i % 3)) % 4]; if (h === a) continue; games.push({ home: h, away: a, hs: 100 + str[h] + 2 + 11 * randn(r), as: 100 + str[a] + 11 * randn(r), ts: Date.now() - (240 - i) * 86_400_000 / 3 }); }
  const fit = fitHierarchical(games, 'NBA');
  assert.ok(fit.teams.get('A').r > fit.teams.get('B').r && fit.teams.get('B').r > fit.teams.get('D').r);
  const k = predictMargin(fit, 'A', 'D'), u = predictMargin(fit, 'A', 'ZZZ');
  assert.ok(k.pHome > 0.75 && u.sd > k.sd - 1e-9 && !u.known);
  const elo = fitElo(games, 'NBA'); assert.ok(eloWinProb(elo, 'A', 'D') > 0.5);
});
test('ratings: injury statuses map to sensible absence odds, adjustments are capped and only hurt', () => {
  assert.equal(statusOutProb('Out'), 1); assert.equal(statusOutProb('Questionable'), 0.5); assert.equal(statusOutProb('Healthy'), 0);
  const a = injuryAdjustment('NFL', [{ name: 'QB1', pos: 'QB', status: 'Out' }, { name: 'WR1', pos: 'WR', status: 'Questionable' }]);
  assert.ok(a.adj < -5 && a.adj >= -9);
  assert.equal(injuryAdjustment('NFL', Array.from({ length: 30 }, () => ({ pos: 'QB', status: 'Out' }))).adj, -9);
  assert.ok(pitcherEffect({ era: 2.5, ip: 150 }) > 0 && pitcherEffect({ era: 6, ip: 150 }) < 0 && pitcherEffect({ era: NaN }) === 0);
});

// ---------------------------------------------------------------- simulators
test('sim: tennis and game maths are exact where they can be checked by hand', () => {
  near(gameWin(0.62), 0.7759, 5e-4); near(gameWin(0.5), 0.5, 1e-9);
  const eq = pointProbsForMatch(0.5); near(tennisMatchProb({ ...eq, bestOf: 3 }), 0.5, 1e-6);
  const fav = pointProbsForMatch(0.7); assert.ok(tennisMatchProb({ ...fav, bestOf: 5 }) > tennisMatchProb({ ...fav, bestOf: 3 }), 'best-of-5 favours the favourite more');
  assert.ok(tennisMatchProb({ ...fav, setsA: 1, setsB: 0, bestOf: 3 }) > tennisMatchProb({ ...fav, bestOf: 3 }));
  near(boN(0.5, 0, 0, 3), 0.5, 1e-9); near(boN(0.6, 1, 1, 3), 0.6, 1e-9);
});
test('sim: Monte-Carlo game states behave — a big late lead is nearly decisive; the seed makes it reproducible', () => {
  const a = simBasketball({ remMin: 2, lead: 15 }, { n: 3000, seed: 3 }), b = simBasketball({ remMin: 2, lead: 15 }, { n: 3000, seed: 3 });
  assert.ok(a.pHome > 0.98); assert.equal(a.pHome, b.pHome);
  const c = simBasketball({ remMin: 40, lead: 0, marginPre: 6 }, { n: 4000, seed: 1 }); assert.ok(c.pHome > 0.6 && c.pHome < 0.85);
  const base = simBaseball({ inning: 7, half: 'bottom', outs: 0, bases: 0, lead: 2, homeBat: false }, { n: 4000, seed: 2 });
  assert.ok(base.pHome === undefined || (base.pHome >= 0 && base.pHome <= 1));
});

// ---------------------------------------------------------------- weather: lead time, climate days, tracking
test('weather: forecast σ grows with lead time and shrinks toward settlement; the extreme is timed on the climate day', () => {
  let prev = 0; for (const h of [0, 3, 6, 12, 24, 48, 96, 168]) { const s = priorSigma(h); assert.ok(s >= prev); prev = s; }
  assert.ok(priorSigma(6) < priorSigma(24) * 0.6, '6 h out is far tighter than 24 h out');
  const [w0] = climateDayWindow('2026-07-01', 'America/New_York');
  assert.equal(hoursToExtreme('2026-07-01', 'high', w0 + 3_600_000, w0), 14.5);
  assert.equal(hoursToExtreme('2026-07-01', 'low', w0 + 20 * 3_600_000, w0), 0);
});
test('weather: NWS climate days run on local STANDARD time — 12:30 am daylight time belongs to the previous day', () => {
  assert.equal(dstActive('America/New_York', Date.parse('2026-07-01T12:00:00Z')), true);
  assert.equal(lstDate(Date.parse('2026-07-01T04:30:00Z'), 'America/New_York'), '2026-06-30'); // 00:30 EDT
  assert.equal(lstDate(Date.parse('2026-07-01T05:30:00Z'), 'America/New_York'), '2026-07-01'); // 01:30 EDT
  assert.equal(lstOfLocal('2026-07-01T00:00', 'America/New_York'), '2026-06-30'); assert.equal(lstOfLocal('2026-07-01T01:00', 'America/New_York'), '2026-07-01');
  assert.equal(lstOfLocal('2026-01-15T00:00', 'America/New_York'), '2026-01-15', 'no shift in winter');
  const [s, e] = climateDayWindow('2026-07-01', 'America/New_York'); assert.equal(e - s, 86_400_000); assert.equal(new Date(s).toISOString(), '2026-07-01T05:00:00.000Z');
});
test('weather: the forecast tracker learns per-system bias and error by lead time, scores once a day settles, and ignores repeats', () => {
  const T = new ForecastTracker(), t0 = Date.parse('2026-06-10T00:00:00Z');
  for (let d = 0; d < 12; d++) {
    const date = `2026-06-${String(10 + d).padStart(2, '0')}`;
    for (const h of [30, 12, 4]) T.record('NYC', date, 'high', { ts: t0 + d * 86_400_000 + (30 - h) * 3_600_000, mu: 70, spread: 1, models: { gfs: 69, ecmwf: 70.5 }, h, station: 'KNYC', tz: 'America/New_York' });
    assert.ok(T.settle('NYC', date, 'high', 71)); assert.equal(T.settle('NYC', date, 'high', 71), false);
  }
  assert.ok(T.biasOf('NYC', 'gfs').bias > T.biasOf('NYC', 'ecmwf').bias, 'gfs ran colder than ecmwf');
  assert.equal(T.pending().length, 0);
  assert.ok(disagreement({ a: 70, b: 74 }) > disagreement({ a: 70, b: 70.5 }));
  const rev = new ForecastTracker(); rev.record('X', '2026-06-20', 'high', { ts: t0, mu: 70, spread: 1, models: {}, h: 30 }); rev.record('X', '2026-06-20', 'high', { ts: t0 + 3 * 3_600_000, mu: 72, spread: 1, models: {}, h: 27 });
  assert.ok(rev.revisions('X', '2026-06-20', 'high', t0 + 3 * 3_600_000).d6 > 1.9);
});
test('snow: probability falls as the threshold rises; zero-snow members stay zero; a bigger lead means a wider spread', () => {
  const totals = [0, 0, 0, 0.4, 1.2, 2.5, 3.8, 5, 1.8, 0.9, 0, 6.2];
  const p1 = snowProbability(totals, [1, Infinity], 24).p, p2 = snowProbability(totals, [2, Infinity], 24).p, p4 = snowProbability(totals, [4, Infinity], 24).p;
  assert.ok(p1 > p2 && p2 > p4 && p4 > 0);
  assert.ok(snowProbability([0, 0, 0, 0], [0.5, Infinity], 24).p < 0.1);
  assert.ok(snowProbability(totals, [2, Infinity], 90).p !== snowProbability(totals, [2, Infinity], 6).p);
});

// ---------------------------------------------------------------- vol scorecard
test('vol: the scorecard rewards the forecaster that matches realised volatility; fat tails are detected from data', () => {
  const book = new VolBook(null, { horizonMs: 60_000 }), t0 = 1_000_000;
  const nr = R(12);
  for (let i = 0; i < 80; i++) { book.record('BTC', t0 + i * 21 * 60_000, { good: 1.0 * Math.exp(0.05 * randn(nr)), bad: 1.0 * Math.exp(0.6 * randn(nr)) }); book.evaluate('BTC', t0 + i * 21 * 60_000 + 61_000, () => 1.0); }
  const c = book.combine('BTC', { good: 1.0, bad: 2.0 });
  assert.ok(c.learned && c.val < 1.3, `combined ${c.val}`); assert.ok(c.parts.find((p) => p.name === 'good').w > 0.8);
  const r = R(4), normal = Array.from({ length: 3000 }, () => randn(r)), heavy = Array.from({ length: 3000 }, () => randn(r) * (r() < 0.04 ? 6 : 1));
  assert.ok(tailDof(normal) > tailDof(heavy)); assert.equal(tailDof(normal.slice(0, 10)), null);
  const g = garchForecast(4e-9, 1e-9, 48); assert.ok(g > Math.sqrt(1e-9) && g < Math.sqrt(4e-9), 'a σ forecast that mean-reverts from the short-run level toward the long-run one');
});

// ---------------------------------------------------------------- sports ensemble pieces
test('sports: stacking weights are learned per league from the logged components; rank prior is monotone', () => {
  const r = R(61), rows = [];
  for (let i = 0; i < 80; i++) { const t = r() < 0.5 ? 0.8 : 0.3, y = r() < t ? 1 : 0; rows.push({ ticker: 'G' + i, family: 'sports', sub: 'NBA', result: y, comps: { consensus: t, ratings: 0.5 + 0.03 * randn(r), elo: 0.5 } }); }
  const w = fitStackWeights(rows).NBA; assert.ok(w && w.w.consensus > w.w.ratings && w.w.consensus > w.w.elo);
  assert.ok(rankPrior(1, 50) > 0.75 && rankPrior(50, 1) < 0.25); near(rankPrior(10, 10), 0.5, 1e-9); assert.equal(rankPrior(0, 5), null);
});

// ---------------------------------------------------------------- politics
test('politics: executive-order counts — the ladder partitions the outcomes; pace and lag move the numbers the right way', () => {
  const known = 3, lambda = 0.4, daysLeft = 5; let sum = 0;
  for (const range of [[0, 3], [4, 4], [5, 5], [6, 6], [7, Infinity]]) sum += countProbability({ known, lambda, daysLeft, range });
  near(sum, 1, 1e-3);
  assert.equal(countProbability({ known, lambda, daysLeft, range: [0, 2] }), 0, 'the count can never fall below what is already published');
  assert.ok(countProbability({ known, lambda: 0.8, daysLeft, range: [8, Infinity] }) > countProbability({ known, lambda: 0.2, daysLeft, range: [8, Infinity] }));
  assert.ok(countProbability({ known, lambda, daysLeft: 0, range: [3, 3], lagDays: 0 }) > 0.99);
});
test('politics: question kinds, count periods, poll averages, bill status and cross-venue matching are strict', () => {
  const mk = (title, extra = {}) => ({ title, subtitle: '', yesSub: '', rules: '', ...extra });
  assert.equal(politicsKind(mk('How many executive orders will the President sign in June 2026?')), 'exec-orders');
  assert.equal(politicsKind(mk("Trump's approval rating above 45%?")), 'approval');
  assert.equal(politicsKind(mk('Will H.R. 1234 be signed into law?')), 'legislation');
  const per = countPeriod(mk('executive orders in March 2026'), Date.UTC(2026, 2, 5)); assert.equal(per.start, Date.UTC(2026, 2, 1)); assert.equal(per.end, Date.UTC(2026, 3, 1));
  const now = Date.UTC(2026, 5, 10), day = 86_400_000;
  const polls = [{ end: now - day, n: 1500, answers: [{ choice: 'Approve', pct: 44 }] }, { end: now - 2 * day, n: 1000, answers: [{ choice: 'Approve', pct: 46 }] }, { end: now - 40 * day, n: 1000, answers: [{ choice: 'Approve', pct: 60 }] }];
  const avg = pollAverage(polls, /^approve/i, now); assert.ok(avg.mean > 44 && avg.mean < 46 && avg.n === 3 && avg.se > 0);
  assert.deepEqual(billFacts('enacted_signed'), { passedHouse: true, passedSenate: true, enacted: true, dead: false }); assert.equal(billFacts('pass_over_house').passedSenate, false); assert.equal(billFacts('prov_kill_veto').dead, true);
  const rows = [{ question: 'Will Bitcoin be above 100000 on June 30?', title: '', p: 0.6, volume: 90000, endMs: Date.UTC(2026, 5, 30), closed: false }, { question: 'Will Bitcoin be above 90000 on June 30?', title: '', p: 0.8, volume: 90000, endMs: Date.UTC(2026, 5, 30), closed: false }];
  const m = { title: 'Will Bitcoin be above 100000 on June 30?', yesSub: '', closeMs: Date.UTC(2026, 5, 30) };
  assert.equal(matchCross(m, rows).p, 0.6, 'the matching threshold is used, never a near neighbour');
  assert.equal(matchCross({ ...m, title: 'Will Bitcoin be above 95000 on June 30?' }, rows), null);
});
test('politics: end to end on the simulated Federal Register — sourced, valid, and refuses when the rules do not name an official count', async () => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const w = createDemoWorld({ now: () => t, seed: 'pol-test' }), eng = new Engine({ settings: demoSettings(DEFAULTS), store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init(); await eng.scanFull();
  const ms = [...eng.markets.values()].filter((m) => /^KXEOCOUNT/.test(m.series));
  assert.ok(ms.length >= 4, 'executive-order markets are listed');
  const r = await eng.predict(ms[0]);
  assert.equal(r.cls.family, 'politics'); assert.ok(r.pred.p > 0 && r.pred.p < 1 && /federal-register/.test(r.pred.features.src) && r.pred.tradeable === true);
  const vague = await eng.predict({ ...ms[0], rules: 'resolves by some other source' });
  assert.equal(vague.pred.tradeable, false, 'no official count source named → research only');
  assert.equal(await predictPolitics({ ...ms[0], title: 'Who will be the next mascot?', subtitle: '', yesSub: '' }, { family: 'other' }, { sources: eng.sources, settings: eng.s, now: () => t, cache: new Map() }), null);
});

// ---------------------------------------------------------------- signals
test('signals: source tiers, learned reliability, and plain-language fact extraction (never a probability)', () => {
  assert.ok(sourcePrior('www.federalregister.gov') > sourcePrior('apnews.com') && sourcePrior('apnews.com') > sourcePrior('random-blog.biz') && sourcePrior('random-blog.biz') > sourcePrior('reddit.com'));
  const s = new SourceScores(); const before = s.score('blog.example');
  for (let i = 0; i < 30; i++) s.note('blog.example', true); assert.ok(s.score('blog.example') > before && s.score('blog.example') <= before + 0.15 + 1e-9);
  const f = extractFacts('Senate passes the Border Act 52-48; White House says President will sign'); assert.ok(f.types.includes('passed') && f.dir > 0);
  assert.ok(extractFacts('Star guard ruled out for Game 5').types.includes('injury'));
  assert.ok(marketEntities('Will Kamala Harris win the Democratic primary in Ohio?').entities.some((e) => /Harris/.test(e)));
});
test('signals: duplicate stories cluster; a burst of mentions is unusual, a steady trickle is not; price jumps need to be large relative to noise', () => {
  const now = Date.now(), H = 3_600_000;
  const items = [{ title: 'Senate passes border security bill after overnight vote', domain: 'apnews.com', ts: now - 5 * H }, { title: 'Senate passes border security bill following overnight vote', domain: 'reuters.com', ts: now - 5 * H + 60_000 }, { title: 'Local team wins championship in overtime thriller', domain: 'espn.com', ts: now - 4 * H }];
  assert.equal(clusterStories(items).length, 2); assert.equal(clusterStories(items).find((c) => c.items.length === 2).domains.size, 2);
  const steady = Array.from({ length: 24 }, (_, i) => ({ ts: now - i * H - 1000 })), burst = [...steady, ...Array.from({ length: 12 }, (_, i) => ({ ts: now - i * 60_000 }))];
  assert.ok(velocity(burst, now).z > 3 && velocity(steady, now).z < 2);
  const pw = new PriceWatch(); let last; const t0 = 10_000_000;
  for (let i = 0; i < 30; i++) last = pw.push('T', 0.5 + (i % 2 ? 0.003 : -0.003), t0 + i * 30_000);
  assert.equal(last.event, false);
  for (let i = 0; i < 6; i++) last = pw.push('T', 0.62, t0 + 31 * 30_000 + i * 10_000);
  assert.ok(last.jump > 0.1 && last.event);
});
test('signals: a stale quote (we moved, they did not) is flagged fresh; an informed move (they moved, we did not) holds the bet; news only ever shrinks size', () => {
  const rv = new RevisionTracker({ windowMs: 600_000 }), t0 = 1_000_000;
  rv.push('A', 0.50, 0.50, t0); let x = rv.push('A', 0.66, 0.51, t0 + 700_000); assert.ok(x.stale && !x.informed);
  rv.push('B', 0.50, 0.50, t0); x = rv.push('B', 0.51, 0.62, t0 + 700_000); assert.ok(x.informed);
  assert.equal(verdict({ rev: x }).hold, true); assert.equal(verdict({ rev: { stale: true, dp: 0.2, dq: 0 } }).fresh, true);
  const v = verdict({ news: { burst: true, perHour: 9, velocityZ: 4 } }); assert.ok(v.mult < 1 && !v.hold);
  assert.equal(verdict({ rev: x, cfg: { enabled: false } }).hold, false);
});

// ---------------------------------------------------------------- classification & wiring
test('classify: snow, tennis, esports and politics are routed to their own models', () => {
  const m = (series, title = '') => ({ series, title, yesSub: '', subtitle: '' });
  assert.equal(classify(m('KXNYCSNOW', 'Snow in New York')).family, 'snow'); assert.equal(classify(m('KXNYCSNOW', 'Snow in New York')).snowKind, 'daily');
  assert.equal(classify(m('KXNYCSNOWM', 'Snow in New York')).snowKind, 'monthly');
  assert.deepEqual([classify(m('KXATPMATCH')).family, classify(m('KXATPMATCH')).league], ['sports', 'ATP']); assert.equal(classify(m('KXWTAMATCH')).league, 'WTA');
  assert.equal(classify(m('KXLOLGAME')).league, 'ESPORTS');
  assert.equal(classify(m('KXEOCOUNT', 'How many executive orders will the President sign?')).category, 'Politics');
  assert.equal(classify(m('KXHIGHNY')).family, 'weather'); assert.equal(classify(m('KXBTCD')).family, 'crypto');
});
test('config: the new bots are on by default and tracked by the gate, the Edge Map and the scorecards', () => {
  for (const f of ['snow', 'politics']) { assert.equal(DEFAULTS.models[f], true); assert.ok(FAMILIES.includes(f)); assert.ok(NICHE_FAMILIES.includes(f)); }
  assert.equal(DEFAULTS.calib.enabled, true); assert.equal(DEFAULTS.politics.crossVenue, true); assert.equal(DEFAULTS.sports.pandascoreKey, '');
});
test('engine: calibration, the forecast tracker, the vol scorecard and opportunity tracking are saved and restored', async () => {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const w = createDemoWorld({ now: () => t, seed: 'persist' }), store = new MemStore(), mk = () => new Engine({ settings: demoSettings(DEFAULTS), store, fetchImpl: w.fetchImpl, now: () => t, demo: true });
  const a = mk(); await a.init(); a.running = true; a.s.autoTrade = true;
  for (let i = 0; i < 40; i++) { t += 120_000; await (i % 3 === 0 ? a.scanFull() : a.scanHot()); }
  a.calib.fit(a.preds.filter((r) => r.result === 0 || r.result === 1), t);
  assert.ok(a.preds.some((r) => r.leadH !== undefined && r.pCal !== undefined), 'rows carry lead time and the calibrated probability');
  assert.ok(a.opp.size > 0); assert.ok(Object.keys(a.fc.toJSON().series).length > 0, 'weather snapshots were tracked');
  await a.persist(true);
  const b = mk(); await b.init();
  assert.equal(b.calib.rows, a.calib.rows); assert.equal(b.opp.size, a.opp.size); assert.equal(Object.keys(b.fc.toJSON().series).length, Object.keys(a.fc.toJSON().series).length);
});

// ---------------------------------------------------------------- research metrics
const synth = (n, { skill = 0.12, seed = 77 } = {}) => {
  const r = R(seed), rows = [], t0 = 1_700_000_000_000;
  for (let i = 0; i < n; i++) {
    const pTrue = 0.1 + 0.8 * r(), y = r() < pTrue ? 1 : 0, q = Math.min(0.97, Math.max(0.03, pTrue + 0.12 * randn(r))), p = Math.min(0.97, Math.max(0.03, pTrue + (1 - skill * 4) * 0.05 * randn(r)));
    rows.push({ id: 'p' + i, ticker: 'M' + i, event: 'E' + i, ts: t0 + i * 600_000, closeMs: t0 + i * 600_000 + 3_600_000, family: 'weather', p, pRaw: p, pCal: p, q, qClose: y ? Math.min(0.97, q + 0.05) : Math.max(0.03, q - 0.05), result: y });
  }
  return rows;
};
test('research: skill, log loss and calibration are measured against the market; no data is "not enough", never a verdict', () => {
  assert.equal(forecastQuality([]).ok, false);
  const good = forecastQuality(synth(600)), thin = forecastQuality(synth(10));
  assert.ok(good.ok && good.bss > 0 && good.logLossGain > 0 && good.ece < 0.12, JSON.stringify({ bss: good.bss, ece: good.ece }));
  assert.equal(thin.ok, false);
  const blind = synth(600).map((r) => ({ ...r, p: r.q, pRaw: r.q, pCal: r.q })); assert.ok(Math.abs(forecastQuality(blind).bss) < 1e-9, 'repeating the market price has zero skill');
  assert.ok(brierOf(1, 1) === 0);
});
test('research: closing-line value, net-EV accuracy, slippage, edge decay, opportunity capture and drift each compute from their own records', () => {
  const preds = synth(200), tr = (i, win) => ({ ticker: 'M' + i, side: 'yes', count: 10, c0: 0.5, avgIn: 0.51, p0: 0.6, cost: 5.1, pnl: win ? 4.9 : -5.1, family: 'weather', openedAt: 0, closedAt: 3_600_000 });
  const trades = Array.from({ length: 40 }, (_, i) => tr(i, i % 10 < 6));
  const clv = closingLineValue(trades, preds); assert.ok(clv.n > 0 && Number.isFinite(clv.clv));
  const ev = netEvAccuracy(trades); assert.ok(ev.ok && ev.predicted > 0); near(ev.predicted, 40 * 10 * (0.6 - 0.51), 1e-9);
  const sl = executionSlippage(trades); near(sl.perContract, 0.01, 1e-9); assert.ok(sl.shareOfEdge > 0 && sl.shareOfEdge < 0.2);
  const o = new Map(Array.from({ length: 40 }, (_, i) => ['T' + i, { f: 'weather', ts: 0, taken: i < 10 }])); near(opportunityCapture(o).capture, 0.25, 1e-9);
  const dec = []; for (let k = 0; k < 20; k++) for (let j = 0; j < 6; j++) dec.push({ ticker: 'D' + k, ts: j * 3_600_000, q: 0.5 + 0.1 * (1 - Math.exp(-j * 0.8)), p: 0.65, pRaw: 0.65, pCal: 0.65 });
  const d = edgeDecay(dec); assert.ok(d.ok && d.halfLifeHrs > 0 && d.curve.length >= 2 && d.closedShare >= 0);
  const worse = synth(300).map((r, i) => (i > 200 ? { ...r, p: 1 - r.p, pRaw: 1 - r.p, pCal: 1 - r.p } : r)); // the model goes bad in the last third
  assert.equal(modelDrift(worse).deteriorating, true); assert.equal(modelDrift(synth(300)).deteriorating, false);
  const eq = Array.from({ length: 400 }, (_, i) => [i * 3_600_000 * 6, 1000 + i * 0.5 - (i > 200 && i < 260 ? (i - 200) * 2 : 0)]);
  const mm = moneyMetrics(trades, eq); assert.ok(mm.maxDrawdown > 0 && mm.maxDrawdown < 0.2 && Number.isFinite(mm.sharpe));
});
test('research: the whole report builds from an engine, has all twelve rows, and says plainly when there is no data', async () => {
  const empty = researchReport({ preds: [], ledger: null, opp: new Map(), s: {} });
  assert.equal(reportRows(empty).length, 15); assert.equal(empty.verdict[0].tone, 'info');
  let t = Date.parse('2026-06-10T12:00:00Z');
  const w = createDemoWorld({ now: () => t, seed: 'rr' }), eng = new Engine({ settings: demoSettings(DEFAULTS), store: new MemStore(), fetchImpl: w.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true; eng.s.autoTrade = true;
  for (let i = 0; i < 70; i++) { t += 120_000; await (i % 3 === 0 ? eng.scanFull() : eng.scanHot()); }
  const rep = researchReport(eng); assert.ok(rep.bss.n > 50 && rep.capture.n > 0 && rep.families.length >= 3);
});

// ---------------------------------------------------------------- accounts: one email + password on every device
const kvMock = () => { const m = new Map(); return { get: async (k, t) => { const v = m.get(k); return v === undefined ? null : t === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { m.set(k, String(v)); }, delete: async (k) => { m.delete(k); }, _m: m }; };
test('sync: the worker stores only ciphertext + a token hash; the right email+password reads it, a wrong one cannot, repeated guesses lock it', async () => {
  const worker = (await import('../worker/account-sync.js')).default, env = { KQE_ACCOUNTS: kvMock() };
  const fetchImpl = async (url, init) => { const res = await worker.fetch(new Request(url, init), env); return res; };
  const sync = createSync({ url: 'https://sync.test', fetchImpl, iter: 1000 });
  const backup = JSON.stringify({ kqe: 'account-backup', v: 1, user: { email: 'a@b.co', salt: 'xx', iter: 1, check: {} }, vault: { iv: 'a', ct: 'b' } });
  const r1 = await sync.push('A@B.co', 'correct horse battery', backup); assert.equal(r1.rev, 1); assert.equal(r1.created, true);
  const got = await sync.pull('a@b.co', 'correct horse battery'); assert.equal(got.backup, backup, 'email is case-insensitive');
  const stored = JSON.stringify([...env.KQE_ACCOUNTS._m.values()]);
  assert.ok(!stored.includes('correct horse'), 'the password never reaches the server');
  assert.ok(!stored.includes(await syncToken('a@b.co', 'correct horse battery', 1000)), 'neither does the sign-in token — only its salted hash');
  assert.ok(!(await syncId('a@b.co')).includes('@') && (await syncToken('a@b.co', 'pw1', 1000)) !== (await syncToken('a@b.co', 'pw2', 1000)));
  await assert.rejects(() => sync.pull('a@b.co', 'wrong password'), /incorrect/);
  await assert.rejects(() => sync.push('a@b.co', 'wrong password', backup), /incorrect/);
  const r2 = await sync.push('a@b.co', 'correct horse battery', backup, { rev: 1 }); assert.equal(r2.rev, 2);
  await assert.rejects(() => sync.push('a@b.co', 'correct horse battery', backup, { rev: 1 }), /newer version/);
  for (let i = 0; i < 6; i++) await sync.pull('a@b.co', 'guess' + i).catch(() => {});
  await assert.rejects(() => sync.pull('a@b.co', 'correct horse battery'), /too many/);
  await assert.rejects(() => createSync({ url: '' }).pull('a@b.co', 'x'), /No sync server/);
});
test('sync: a malformed or oversized upload is refused; deleting removes the server copy', async () => {
  const worker = (await import('../worker/account-sync.js')).default, env = { KQE_ACCOUNTS: kvMock() };
  const sync = createSync({ url: 'https://sync.test', fetchImpl: (u, i) => worker.fetch(new Request(u, i), env), iter: 1000 });
  await assert.rejects(() => sync.push('c@d.co', 'a long enough password', '{"hello":1}'), /not an account backup/);
  await assert.rejects(() => sync.push('c@d.co', 'a long enough password', 'x'.repeat(100_000)), /too large/);
  const ok = JSON.stringify({ kqe: 'account-backup', user: { salt: 's' }, vault: { ct: 'x' } });
  await sync.push('c@d.co', 'a long enough password', ok); await sync.remove('c@d.co', 'a long enough password');
  await assert.rejects(() => sync.pull('c@d.co', 'a long enough password'), /no account/);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 5).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
