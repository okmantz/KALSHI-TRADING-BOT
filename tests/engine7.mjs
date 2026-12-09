// tests/engine7.mjs — v4.5: regression tests for the bugs found in the v4.4 audit, plus a per-family pipeline check.
// Everything runs offline (mock fetch / simulated exchange). It proves the machinery, not live-market profitability.
import assert from 'node:assert/strict';
import { KalshiClient, KalshiError, v2RouteMissing } from '../js/kalshi.js';
import { Sources, ENSEMBLE_ALIASES } from '../js/sources.js';
import { matchGame, yesSide, gameDays } from '../js/models/sports.js';
import { parseEspnEvent } from '../js/sources.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { DEFAULTS, applyPreset } from '../js/config.js';
import { NICHE_FAMILIES, clusterKey, subOf } from '../js/niche.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { feeDollars } from '../js/fees.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body, headers: new Map() });
const noSign = { sign: async () => ({}) };

// ---------------------------------------------------------------- order endpoint selection
test('v2RouteMissing: a V2 404 that carries a Kalshi error code is an ANSWER, not a missing route', () => {
  assert.equal(v2RouteMissing(new KalshiError('x', 404, { error: { code: 'market_not_found' } })), false);
  assert.equal(v2RouteMissing(new KalshiError('x', 404, { error: { code: 'insufficient_shard_balance' } })), false);
  assert.equal(v2RouteMissing(new KalshiError('x', 404, { code: 'not_found' })), false);
  assert.equal(v2RouteMissing(new KalshiError('x', 404, 'Not Found')), true, 'a bare route 404 (no code) means the host has no such path');
  assert.equal(v2RouteMissing(new KalshiError('x', 405, null)), true);
  assert.equal(v2RouteMissing(new KalshiError('x', 501, null)), true);
  assert.equal(v2RouteMissing(new KalshiError('x', 409, { error: { code: 'order_already_exists' } })), false);
  assert.equal(v2RouteMissing(new KalshiError('x', 500, null)), false);
});
test('client: a V2 "market_not_found" never switches the session to the retired legacy endpoint', async () => {
  const paths = [];
  let n = 0;
  const fetchImpl = async (url, o) => {
    const p = new URL(url).pathname; paths.push(p);
    if (p.endsWith('/portfolio/events/orders') && o.method === 'POST') { n++; return n === 1 ? json(404, { error: { code: 'market_not_found', message: 'no such market' } }) : json(201, { order_id: 'o2', fill_count: '1.00', remaining_count: '0.00', average_fill_price: '0.5000', average_fee_paid: '0.02' }); }
    return json(404, {});
  };
  const c = new KalshiClient({ env: 'demo', signer: noSign, fetchImpl, rps: 1000 });
  await assert.rejects(c.placeOrder({ ticker: 'A-1', side: 'yes', count: 1, price: 0.5 }), (e) => e.code === 'market_not_found');
  const r = await c.placeOrder({ ticker: 'B-1', side: 'yes', count: 1, price: 0.5 });
  assert.equal(r.api, 'v2'); assert.equal(r.filled, 1);
  assert.ok(!paths.some((p) => p.endsWith('/portfolio/orders')), 'the legacy endpoint was never called');
  assert.notEqual(c._v2, false);
});
test('client: a host that really has no V2 route (bare 404) falls back to legacy, and a 410 from legacy brings V2 back', async () => {
  const paths = [];
  const fetchImpl = async (url, o) => {
    const p = new URL(url).pathname; paths.push(p + ':' + o.method);
    if (p.endsWith('/portfolio/events/orders')) return json(404, null);
    if (p.endsWith('/portfolio/orders') && o.method === 'POST') return json(201, { order: { order_id: 'L1', fill_count: 1, taker_fill_cost: 50, taker_fees: 2, remaining_count: 0, status: 'executed' } });
    return json(404, {});
  };
  const c = new KalshiClient({ env: 'demo', signer: noSign, fetchImpl, rps: 1000 });
  const r = await c.placeOrder({ ticker: 'A-1', side: 'yes', count: 1, price: 0.5 });
  assert.equal(r.api, 'legacy'); assert.equal(c._v2, false);
  const gone = async (url, o) => (new URL(url).pathname.endsWith('/portfolio/orders') ? json(410, { error: { code: 'deprecated_v1_order_endpoint' } }) : json(404, null));
  const c2 = new KalshiClient({ env: 'demo', signer: noSign, fetchImpl: gone, rps: 1000 });
  c2._v2 = false;
  await assert.rejects(c2.placeOrder({ ticker: 'A-1', side: 'yes', count: 1, price: 0.5 }), (e) => e.status === 410);
  assert.notEqual(c2._v2, false, 'V2 is tried again after the legacy endpoint says it is retired');
});
test('client: V2 body — NO orders are expressed from the YES side with the right bid/ask and a never-worse price grid', async () => {
  const bodies = [];
  const fetchImpl = async (url, o) => { bodies.push(JSON.parse(o.body)); return json(201, { order_id: 'x', fill_count: '0.00', remaining_count: '0.00' }); };
  const c = new KalshiClient({ env: 'demo', signer: noSign, fetchImpl, rps: 1000 });
  await c.placeOrder({ ticker: 'T', side: 'no', action: 'buy', count: 3, price: 0.37 });   // buy NO @37 = sell YES (ask) @63
  await c.placeOrder({ ticker: 'T', side: 'no', action: 'sell', count: 3, price: 0.37, reduceOnly: true }); // sell NO @37 = buy YES (bid) @63
  await c.placeOrder({ ticker: 'T', side: 'yes', action: 'buy', count: 2, price: 0.414 });  // never pay more than asked: 41.4¢ snaps DOWN on the cent grid
  assert.deepEqual([bodies[0].side, bodies[0].price, bodies[0].count], ['ask', '0.6300', '3.00']);
  assert.deepEqual([bodies[1].side, bodies[1].price, bodies[1].reduce_only], ['bid', '0.6300', true]);
  assert.deepEqual([bodies[2].side, bodies[2].price], ['bid', '0.4100']);
  for (const b of bodies) assert.equal(b.time_in_force, 'immediate_or_cancel');
});

// ---------------------------------------------------------------- Open-Meteo model names
const ensembleBody = (n = 3) => ({ hourly_units: { temperature_2m: '°F' }, hourly: { time: ['2026-06-10T00:00', '2026-06-10T01:00'], temperature_2m: [60, 61], ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`temperature_2m_member${String(i + 1).padStart(2, '0')}`, [60 + i, 61 + i]])) } });
test('ensemble: a model name the API rejects (HTTP 400) is retried under its known alias, and the working name is remembered', async () => {
  const seen = [];
  const fetchImpl = async (url) => { const m = new URL(url).searchParams.get('models'); seen.push(m); return m === 'dwd_icon_seamless_eps' ? json(200, ensembleBody()) : json(400, { error: true, reason: `Cannot initialize from invalid String value ${m}` }); };
  const src = new Sources({ fetchImpl });
  const e = await src.ensemble(40.7, -74, 'America/New_York', 'icon_seamless_eps');
  assert.equal(e.model, 'icon_seamless_eps', 'callers keep the configured name (the bias tracker is keyed by it)');
  assert.equal(e.members.length, 4, 'control + 3 members');
  assert.deepEqual(seen, ['icon_seamless_eps', 'dwd_icon_seamless_eps']);
  assert.equal(src.modelAlias.icon_seamless_eps, 'dwd_icon_seamless_eps');
  assert.equal(src.health['open-meteo-ensemble'].ok, true);
  seen.length = 0; src.cache.clear();
  await src.ensemble(41.8, -87.7, 'America/Chicago', 'icon_seamless_eps');
  assert.deepEqual(seen, ['dwd_icon_seamless_eps'], 'the next request goes straight to the name that works');
});
test('ensemble: a server error or an outage is NOT a wrong name — it throws at once and tries no alias', async () => {
  const seen = [];
  const fetchImpl = async (url) => { seen.push(new URL(url).searchParams.get('models')); return json(503, {}); };
  const src = new Sources({ fetchImpl });
  await assert.rejects(src.ensemble(40.7, -74, 'America/New_York', 'icon_seamless_eps'), /503/);
  assert.equal(new Set(seen).size, 1, 'no alias tried'); assert.ok(seen.length <= 2, 'one retry of the same name at most (v6.7)');
  assert.equal(src.health['open-meteo-ensemble'].ok, false);
  const seen2 = [];
  await assert.rejects(new Sources({ fetchImpl: async (u) => { seen2.push(u); throw new TypeError('fetch failed'); } }).ensemble(1, 2, 'UTC', 'gfs025'), /fetch failed/);
  assert.equal(seen2.length, 2, 'a dropped connection gets one fresh attempt');
  assert.equal(new Set(seen2).size, 1, '…under the same name: no alias is tried');
  assert.ok(Object.values(ENSEMBLE_ALIASES).every((a) => Array.isArray(a)));
});
test('ensemble: when every name is rejected the failure is reported (health goes red), not hidden', async () => {
  const src = new Sources({ fetchImpl: async () => json(400, { error: true }) });
  await assert.rejects(src.ensemble(40.7, -74, 'America/New_York', 'gfs025'), /400/);
  assert.equal(src.health['open-meteo-ensemble'].ok, false);
});

// ---------------------------------------------------------------- sports: the right game
const team = (name, loc, abbr, score = 0) => ({ team: { displayName: `${loc} ${name}`, shortDisplayName: name, name, location: loc, abbreviation: abbr, id: abbr }, score: String(score) });
const game = ({ id, date, state = 'pre', completed = false, home, away, hs = 0, as = 0 }) => parseEspnEvent({ id, date, status: { period: state === 'pre' ? 0 : 4, clock: 0, displayClock: '0:00', type: { state, completed, detail: state === 'post' ? 'Final' : '' } }, competitions: [{ competitors: [{ homeAway: 'home', ...team(...home, hs) }, { homeAway: 'away', ...team(...away, as) }] }] });
const mkt = (ticker, over = {}) => ({ ticker, event: ticker.split('-').slice(0, 2).join('-'), title: 'Yankees at Red Sox Winner?', subtitle: '', yesSub: 'Boston', noSub: 'New York', closeMs: Date.parse('2026-06-11T04:00:00Z'), ...over });
test('sports: a market for TOMORROW\'s game is never priced from TODAY\'s finished game of the same two teams', () => {
  const today = game({ id: 'g1', date: '2026-06-10T23:10:00Z', state: 'post', completed: true, home: ['Red Sox', 'Boston', 'BOS'], away: ['Yankees', 'New York', 'NYY'], hs: 2, as: 7 });
  assert.equal(matchGame(mkt('KXMLBGAME-26JUN11NYYBOS-BOS'), [today]), null, 'series game on the 11th ≠ the final from the 10th');
  assert.equal(matchGame(mkt('KXMLBGAME-26JUN10NYYBOS-BOS'), [today]), today, 'the 10th\'s market matches the 10th\'s game');
  assert.equal(matchGame(mkt('KXMLBGAME-NYYBOS-BOS'), [today]), today, 'no date in the ticker → cannot tell, not blocked');
});
test('sports: a late-night game matches under any of the UTC / Eastern / Pacific dates, and a doubleheader prefers the right date', () => {
  const late = game({ id: 'g2', date: '2026-06-11T02:30:00Z', home: ['Lakers', 'Los Angeles', 'LAL'], away: ['Suns', 'Phoenix', 'PHX'] }); // 7:30pm PT on the 10th
  const m = (d) => ({ ticker: `KXNBAGAME-${d}PHXLAL-LAL`, event: `KXNBAGAME-${d}PHXLAL`, title: 'Phoenix at Los Angeles Winner?', yesSub: 'Los Angeles', noSub: 'Phoenix', subtitle: '', closeMs: 0 });
  assert.ok(gameDays(late).has('2026-06-10') && gameDays(late).has('2026-06-11'));
  assert.equal(matchGame(m('26JUN10'), [late]), late); assert.equal(matchGame(m('26JUN11'), [late]), late);
  assert.equal(matchGame(m('26JUN12'), [late]), null); assert.equal(matchGame(m('26JUN09'), [late]), null);
  const g1 = game({ id: 'a', date: '2026-06-10T17:00:00Z', home: ['Red Sox', 'Boston', 'BOS'], away: ['Yankees', 'New York', 'NYY'] });
  const g2 = game({ id: 'b', date: '2026-06-12T01:00:00Z', home: ['Red Sox', 'Boston', 'BOS'], away: ['Yankees', 'New York', 'NYY'], state: 'in' });
  assert.equal(matchGame(mkt('KXMLBGAME-26JUN10NYYBOS-BOS', { closeMs: 0 }), [g1, g2]).id, 'a', 'a game on the evening of the 11th (live, or not) does not steal the 10th\'s market');
});
test('sports: "Texas Tech" is not "Texas" — the more specific team-name match wins, for the game and for the YES side', () => {
  const texas = game({ id: 'tx', date: '2026-02-10T01:00:00Z', home: ['Longhorns', 'Texas', 'TEX'], away: ['Jayhawks', 'Kansas', 'KU'] });
  const tech = game({ id: 'tt', date: '2026-02-10T01:00:00Z', home: ['Red Raiders', 'Texas Tech', 'TTU'], away: ['Jayhawks', 'Kansas', 'KU'] });
  const m = { ticker: 'KXNCAAMBGAME-26FEB10TTUKU-TTU', event: 'KXNCAAMBGAME-26FEB10TTUKU', title: 'Kansas at Texas Tech Winner?', yesSub: 'Texas Tech', noSub: 'Kansas', subtitle: '', closeMs: 0 };
  assert.equal(matchGame(m, [texas, tech]).id, 'tt');
  assert.equal(yesSide(m, tech), 'home');
  assert.equal(yesSide({ ...m, yesSub: 'Texas Tech' }, { ...texas, home: { ...texas.home } }), 'home', 'only Texas is on the board: still resolves, by the match it can make');
  assert.equal(yesSide({ ...m, yesSub: 'Kansas' }, tech), 'away');
  assert.equal(yesSide({ ...m, yesSub: 'Draw' }, tech), 'tie');
  assert.equal(yesSide({ ...m, yesSub: '', ticker: 'KXNCAAMBGAME-26FEB10TTUKU-KU' }, tech), 'away', 'falls back to the ticker suffix');
});

// ---------------------------------------------------------------- Edge Map honesty
async function newEngine() {
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'v45' });
  const s = demoSettings(DEFAULTS); applyPreset(s, 'balanced'); s.paperBankroll = 50;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  return { eng, advance: (ms) => { t += ms; }, world };
}
test('Edge Map: a family whose bet size the settled trades have cut says so in plain words (no "sized at 100%" next to 0%)', async () => {
  const { eng } = await newEngine();
  const now = eng.now();
  // seven straight losses of a crypto model that said ~70%: not enough trades to stand it down, but the realised-edge feedback sizes it to ~zero
  for (let i = 0; i < 7; i++) eng.ledger.closed.push({ id: 'c' + i, family: 'crypto', p0: 0.7, count: 2, cost: 1.3, proceeds: 0, pnl: -1.3, closedAt: now - 3600_000 + i * 1000, reason: 'settle:loss', ticker: 'C' + i, side: 'yes', mode: 'paper' });
  eng.refreshLearn();
  const c = eng.niche.crypto;
  assert.ok(c.effMult < 0.1, `effMult=${c.effMult}`);
  assert.match(c.why, /Right now only \d+% of that is used/);
  assert.match(c.why, /7 settled trades earned \$-?9\.10 against a predicted/);
  assert.equal(eng.niche.weather.why.includes('Right now only'), false, 'families with no cut are untouched');
});

// ---------------------------------------------------------------- the runner never guesses which Kalshi it talks to
const runner = (env) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kqe-env-'));
  const r = spawnSync(process.execPath, [path.resolve('cli/run.mjs'), '--minutes', '0.01', '--state', 's.json'], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, KQE_STATUS_PORT: '', ...env } });
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};
test('runner: an unknown KALSHI_ENV is refused (it used to fall through to the real-money host), and live mode needs the environment named on purpose', () => {
  const bad = runner({ KALSHI_ENV: 'production' });
  assert.equal(bad.code, 2); assert.match(bad.out, /KALSHI_ENV must be one of: prod, prod_legacy, demo, demo_legacy/);
  const typo = runner({ KQE_MODE: 'live', KQE_ARM_LIVE: 'I_UNDERSTAND', KALSHI_KEY_ID: 'x' }); // KALSHI_ENV forgotten (or mistyped as KQE_ENV)
  assert.equal(typo.code, 2); assert.match(typo.out, /Live mode needs KALSHI_ENV set on purpose/);
  assert.equal(runner({ KQE_MODE: 'live', KQE_ENV: 'demo' }).code, 2, 'KQE_ENV is not a thing — it must not be mistaken for KALSHI_ENV');
});
test('deploy files only mention environment variables the runner really reads', () => {
  const run = fs.readFileSync('cli/run.mjs', 'utf8') + fs.readFileSync('.github/workflows/bot.yml', 'utf8'); // the workflow has its own switches (KQE_ENABLED)
  for (const f of ['deploy/fly.toml', 'docker-compose.yml', '.env.example', 'docs/ALWAYS-ON.md', 'deploy/kalshi-bot.service']) {
    const txt = fs.readFileSync(f, 'utf8');
    for (const name of new Set(txt.match(/\b(?:KQE|KALSHI)_[A-Z_]+/g) || [])) assert.ok(run.includes(name) || name === 'KALSHI_PRIVATE_KEY_FILE', `${f} mentions ${name}, which cli/run.mjs never reads`);
  }
});

// ---------------------------------------------------------------- every family through sizing → order → ledger → settlement
const FAMILY_SAMPLES = {
  weather: { category: 'Weather', features: { city: 'NYC', date: '2026-06-11' } },
  rain: { category: 'Weather', features: { city: 'SEA', date: '2026-06-11' } },
  snow: { category: 'Weather', features: { city: 'DEN', date: '2026-06-11' } },
  crypto: { category: 'Crypto', features: { coin: 'BTC' } },
  finance: { category: 'Financials', features: { asset: 'SPX' } },
  sports: { category: 'Sports', features: { league: 'NBA' } },
  politics: { category: 'Politics', features: {} },
  elections: { category: 'Elections', features: {} },
  economics: { category: 'Economics', features: {} },
  culture: { category: 'Culture', features: {} },
  techsci: { category: 'Tech & Science', features: {} },
  world: { category: 'World', features: {} },
};
test('every market family: classify keys → size → paper order → position meta → settlement, with the fee booked exactly', async () => {
  assert.deepEqual([...NICHE_FAMILIES].sort(), Object.keys(FAMILY_SAMPLES).sort(), 'a new family must be added to this test');
  for (const [family, sample] of Object.entries(FAMILY_SAMPLES)) {
    const { eng } = await newEngine();
    eng.s.exec.style = 'taker';
    const ticker = `KXTEST${family.toUpperCase()}-26JUN11-T1`;
    const closeMs = eng.now() + 6 * 3600_000;
    const price = 0.42, pSide = 0.62, lcb = 0.55;
    const meta = { feeType: 'quadratic', multiplier: 1 };
    const fee1 = feeDollars({ price, count: 20, ...meta }) / 20;
    const cand = { ticker, event: `KXTEST${family.toUpperCase()}-26JUN11`, series: `KXTEST${family.toUpperCase()}`, title: `${family} sample`, family, category: sample.category, features: sample.features, side: 'yes', price, pSide, p: pSide, lcb, fee1, evCons: lcb - price - fee1, evPoint: pSide - price - fee1, closeMs, feeMeta: meta, sub: subOf(family, sample.features), q: 0.45 };
    cand.cluster = clusterKey(cand);
    assert.ok(cand.cluster && !/undefined/.test(cand.cluster), `${family}: cluster key ${cand.cluster}`);
    eng.markets.set(ticker, { ticker, event: cand.event, series: cand.series, bid: 0.41, ask: 0.43, bidSize: 100, askSize: 100, closeMs, status: 'active', cls: { family, category: sample.category }, title: cand.title });
    const sz = eng.freshSize(cand);
    assert.ok(sz.count >= 1 && sz.stake <= eng.ledger.cash + 1e-9, `${family}: sized ${sz.count} for $${sz.stake}`);
    const cash0 = eng.ledger.cash;
    const r = await eng.executor.submit({ ...cand, count: sz.count, stake: sz.stake }, { gatePass: true });
    assert.equal(r.ok, true, `${family}: ${r.reason}`);
    const p = eng.ledger.positions.get(`${ticker}|yes`);
    assert.ok(p && p.family === family && p.category === sample.category && p.count === sz.count, `${family}: position recorded with its family`);
    const expectCost = sz.count * price + feeDollars({ price, count: sz.count, ...meta });
    assert.ok(Math.abs((cash0 - eng.ledger.cash) - expectCost) < 0.011, `${family}: cash fell by ${(cash0 - eng.ledger.cash).toFixed(2)}, expected ${expectCost.toFixed(2)}`);
    const closed = eng.ledger.settle(ticker, 'yes', eng.now() + 7 * 3600_000);
    assert.equal(closed.length, 1); assert.ok(Math.abs(closed[0].pnl - (sz.count - expectCost)) < 0.011, `${family}: winning settlement pays $1 per contract`);
    assert.equal(eng.ledger.positions.size, 0);
  }
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
