// tests/engine24.mjs — v6.7: steadier data connections, and forecast systems weighted by how accurate they have actually been.
//   • data feeds: a 5xx / 429 is retried once (Retry-After honoured, capped); a 404 is not; slow-moving feeds fall back to their
//     last good answer when the source is down (marked stale in the health table); live prices never do
//   • ForecastTracker.skillWeights: systems with a smaller settled error at this lead time count for more, shrunk toward equal
//     weights with little data and clamped so one system can never take over; gatherForecast uses them
// Offline: fake fetch, fake clock.
import assert from 'node:assert/strict';
import { Sources } from '../js/sources.js';
import { ForecastTracker } from '../js/models/wxplus.js';
import { gatherForecast, CITIES } from '../js/models/weather.js';
import { DEFAULTS } from '../js/config.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const res = (status, body, hdrs = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: (k) => hdrs[k.toLowerCase()] ?? null } });

test('a 503 is retried once and the second answer is used', async () => {
  let n = 0;
  const s = new Sources({ fetchImpl: async () => (++n === 1 ? res(503, {}) : res(200, { v: 7 })) });
  assert.deepEqual(await s.json('x', 'https://a.test/1'), { v: 7 });
  assert.equal(n, 2); assert.equal(s.health.x.ok, true);
});

test('a 429 honours Retry-After (capped at 3 s) and is retried only once — never a loop', async () => {
  let n = 0; const t0 = Date.now();
  const s = new Sources({ fetchImpl: async () => { n++; return res(429, {}, { 'retry-after': '1' }); } });
  await assert.rejects(s.json('x', 'https://a.test/2'), /HTTP 429/);
  assert.equal(n, 2); assert.ok(Date.now() - t0 >= 900, 'waited for Retry-After');
  assert.equal(s.health.x.ok, false);
});

test('a 429 with no Retry-After (a used-up quota) is reported at once', async () => {
  let n = 0;
  const s = new Sources({ fetchImpl: async () => { n++; return res(429, {}); } });
  await assert.rejects(s.json('x', 'https://a.test/q'), /HTTP 429/);
  assert.equal(n, 1);
});

test('a 404 is an answer: no retry', async () => {
  let n = 0;
  const s = new Sources({ fetchImpl: async () => { n++; return res(404, {}); } });
  await assert.rejects(s.json('x', 'https://a.test/3'), /HTTP 404/);
  assert.equal(n, 1);
});

test('stale-if-error: a slow-moving feed that goes down reuses its last good answer, says so, and asks again within a minute', async () => {
  let t = 1_000_000, up = true, n = 0;
  const s = new Sources({ now: () => t, fetchImpl: async () => { n++; return up ? res(200, { run: n }) : res(500, {}); } });
  const url = 'https://a.test/forecast';
  assert.deepEqual(await s.json('grid', url, 20 * 60_000, { staleMs: 20 * 60_000 }), { run: 1 });
  up = false; t += 25 * 60_000; // past its 20-minute life, source down
  assert.deepEqual(await s.json('grid', url, 20 * 60_000, { staleMs: 20 * 60_000 }), { run: 1 }, 'last good answer reused');
  assert.equal(s.health.grid.ok, true); assert.equal(s.health.grid.stale, true); assert.ok(s.health.grid.ageMs >= 25 * 60_000);
  const calls = n;
  await s.json('grid', url, 20 * 60_000, { staleMs: 20 * 60_000 });
  assert.equal(n, calls, 'not hammered on every call');
  t += 61_000;
  await s.json('grid', url, 20 * 60_000, { staleMs: 20 * 60_000 }).catch(() => {});
  assert.ok(n > calls, 'asked again after a minute');
  t += 30 * 60_000; // now older than life + stale allowance
  await assert.rejects(s.json('grid', url, 20 * 60_000, { staleMs: 20 * 60_000 }), /HTTP 500/, 'too old: the error is reported');
  assert.equal(s.health.grid.ok, false);
});

test('live prices never use a stale answer (no staleMs)', async () => {
  let t = 0, up = true;
  const s = new Sources({ now: () => t, fetchImpl: async () => (up ? res(200, { price: '100' }) : res(500, {})) });
  await s.json('coinbase', 'https://a.test/px', 3_000);
  up = false; t += 5_000;
  await assert.rejects(s.json('coinbase', 'https://a.test/px', 3_000));
});

// ---------------------------------------------------------------- forecast skill weights
const fillSkill = (T, city, sys, bucket, errs) => { T.s.skill[`${city}|${sys}|${bucket}`] = errs.slice(); };
const noisy = (sd, n, seed = 1) => { let a = seed; const out = []; for (let i = 0; i < n; i++) { a = (a * 16807) % 2147483647; const u = a / 2147483647; out.push(+((u - 0.5) * sd * 3.46).toFixed(2)); } return out; };

test('skill weights: no settled record → every system weighs 1', () => {
  const T = new ForecastTracker();
  assert.deepEqual(T.skillWeights('CHI', ['gfs025', 'NBM', 'NWS'], 20), { gfs025: 1, NBM: 1, NWS: 1 });
});

test('skill weights: the more accurate system counts for more, the worse one for less, both within [0.5, 2]', () => {
  const T = new ForecastTracker();
  fillSkill(T, 'CHI', 'NBM', 'L4', noisy(1.0, 80, 3));
  fillSkill(T, 'CHI', 'gfs025', 'L4', noisy(2.0, 80, 5));
  fillSkill(T, 'CHI', 'NWS', 'L4', noisy(1.4, 80, 7));
  const w = T.skillWeights('CHI', ['NBM', 'gfs025', 'NWS', 'HRRR'], 20); // 20 h → bucket L4
  assert.ok(w.NBM > 1 && w.gfs025 < 1, JSON.stringify(w));
  for (const v of Object.values(w)) assert.ok(v >= 0.5 && v <= 2);
  assert.equal(w.HRRR, 1, 'a system with no record stays at 1');
});

test('skill weights: a persistent bias counts as error until it is learned away', () => {
  const T = new ForecastTracker();
  fillSkill(T, 'CHI', 'A', 'L4', noisy(1.0, 30, 3).map((x) => x + 3)); // runs 3 °F cold, only 30 days
  fillSkill(T, 'CHI', 'B', 'L4', noisy(1.0, 30, 9));
  const w = T.skillWeights('CHI', ['A', 'B'], 20);
  assert.ok(w.B > w.A, JSON.stringify(w));
});

test('skill weights: with only a few settled days the weights stay close to equal (shrinkage)', () => {
  const T = new ForecastTracker();
  fillSkill(T, 'CHI', 'A', 'L4', noisy(0.5, 9, 3)); fillSkill(T, 'CHI', 'B', 'L4', noisy(3, 9, 9));
  const few = T.skillWeights('CHI', ['A', 'B'], 20);
  fillSkill(T, 'CHI', 'A', 'L4', noisy(0.5, 120, 3)); fillSkill(T, 'CHI', 'B', 'L4', noisy(3, 120, 9));
  const many = T.skillWeights('CHI', ['A', 'B'], 20);
  assert.ok(Math.abs(few.A - few.B) < Math.abs(many.A - many.B), `${JSON.stringify(few)} vs ${JSON.stringify(many)}`);
});

test('skill weights are learned from settled days: settle() records per system and lead', () => {
  const T = new ForecastTracker(), t0 = Date.parse('2026-06-10T00:00:00Z');
  for (let d = 0; d < 12; d++) {
    const date = `2026-06-${String(10 + d).padStart(2, '0')}`;
    T.record('CHI', date, 'high', { ts: t0 + d * 86_400_000, mu: 80, spread: 1, models: { A: 80 + (d % 2 ? 0.5 : -0.5), B: 80 + (d % 2 ? 4 : -4) }, h: 16 });
    T.settle('CHI', date, 'high', 80);
  }
  const w = T.skillWeights('CHI', ['A', 'B'], 16);
  assert.ok(w.A > 1 && w.B < 1, JSON.stringify(w));
});

test('gatherForecast: the pooled forecast moves toward the system with the better record', async () => {
  const T0 = Date.parse('2026-12-03T15:00:00Z');
  const hrs = []; for (const d of ['2026-12-03', '2026-12-04', '2026-12-05']) for (let h = 0; h < 24; h++) hrs.push(`${d}T${String(h).padStart(2, '0')}:00`);
  const curve = (mx) => hrs.map((t) => { const h = +t.slice(11, 13); return +(mx - 10 * (1 - Math.exp(-((h - 15) ** 2) / 32))).toFixed(1); });
  const ctx = (fc, skillOn = true) => {
    const settings = structuredClone(DEFAULTS); settings.weather.ensembleModels = ['gfs025']; settings.weather.deterministicModels = ['ncep_nbm_conus']; settings.weather.skillWeights = skillOn;
    return { now: () => T0, settings, fc, sources: {
      ensemble: async () => ({ model: 'gfs025', times: hrs, members: [curve(39), curve(41)] }),
      deterministic: async () => ({ model: 'ncep_nbm_conus', label: 'NBM', times: hrs, members: [curve(46)] }),
      nwsHourly: async () => { throw new Error('offline'); }, nwsObservations: async () => [],
    } };
  };
  const chi = { key: 'CHI', ...CITIES.CHI };
  const T = new ForecastTracker();
  for (const b of ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7']) { fillSkill(T, 'CHI', 'NBM', b, noisy(0.8, 100, 3)); fillSkill(T, 'CHI', 'gfs025', b, noisy(2.5, 100, 5)); }
  const off = await gatherForecast(chi, '2026-12-04', 'high', ctx(T, false));
  const on = await gatherForecast(chi, '2026-12-04', 'high', ctx(T, true));
  assert.ok(off && on);
  assert.ok(on.mu > off.mu + 0.5, `pool moves toward NBM (${off.mu.toFixed(2)} → ${on.mu.toFixed(2)})`);
  assert.ok(on.skill.NBM > 1 && on.skill.gfs025 < 1);
  assert.equal(off.skill, null);
});

for (const [n, f] of tests) {
  try { await f(); passed++; console.log(`  ✓ ${n}`); } catch (e) { failed++; console.log(`  ✗ ${n}\n    ${e?.stack || e}`); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
