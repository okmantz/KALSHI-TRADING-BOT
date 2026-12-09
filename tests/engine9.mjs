// tests/engine9.mjs — v4.7: the new correlated sources (NOAA NBM + HRRR weather systems, Crypto.com + Bullish crypto venues) and a
// check of every request/response shape the bot uses against Kalshi's current API reference (docs.kalshi.com, read Dec 2026).
// Everything runs offline (mock fetch / simulated exchange). It proves the machinery, not live-market profitability.
import assert from 'node:assert/strict';
import { Sources, DETERMINISTIC_ALIASES, parseCryptoCom, parseBullish } from '../js/sources.js';
import { gatherForecast, CITIES } from '../js/models/weather.js';
import { KalshiClient, normalizeMarket, normalizeOrderbook, normalizePositions, aggregateFills, parseFill } from '../js/kalshi.js';
import { DEFAULTS, loadSettings } from '../js/config.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import { sourcesFor, FEEDS } from '../js/provenance.js';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body, headers: new Map() });
const clone = (x) => JSON.parse(JSON.stringify(x));

// ---------------------------------------------------------------- weather: NBM + HRRR
const T0 = Date.parse('2026-12-03T15:00:00Z'); // 09:00 Chicago
const hoursOf = (dates) => dates.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`));

test('deterministic(): reads a single-model answer, converts °C, keeps nulls past the horizon', async () => {
  const times = hoursOf(['2026-12-03', '2026-12-04']);
  const fetchImpl = async (url) => {
    const u = new URL(url);
    assert.equal(u.host, 'api.open-meteo.com'); assert.equal(u.pathname, '/v1/forecast');
    assert.equal(u.searchParams.get('models'), 'ncep_hrrr_conus');
    return res(200, { hourly_units: { temperature_2m: '°C' }, hourly: { time: times, temperature_2m: times.map((_, i) => (i < 30 ? 10 : null)) } });
  };
  const s = new Sources({ fetchImpl, now: () => T0 });
  const d = await s.deterministic(41.78, -87.75, 'America/Chicago', 'ncep_hrrr_conus');
  assert.equal(d.label, 'HRRR');
  assert.equal(d.members.length, 1);
  assert.equal(d.members[0][0], 50);
  assert.equal(d.members[0][40], null);
  assert.ok(s.health['open-meteo-hires']?.ok);
});

test('deterministic(): a model-suffixed key (temperature_2m_ncep_nbm_conus) is read too', async () => {
  const times = hoursOf(['2026-12-03']);
  const s = new Sources({ fetchImpl: async () => res(200, { hourly_units: { temperature_2m_ncep_nbm_conus: '°F' }, hourly: { time: times, temperature_2m_ncep_nbm_conus: times.map(() => 41.5) } }), now: () => T0 });
  const d = await s.deterministic(41.78, -87.75, 'America/Chicago', 'ncep_nbm_conus');
  assert.equal(d.label, 'NBM'); assert.equal(d.members[0][5], 41.5);
});

test('deterministic(): a rejected model name falls back to its alias (and is remembered); an outage does NOT try aliases', async () => {
  const seen = [];
  const s = new Sources({ fetchImpl: async (url) => { const m = new URL(url).searchParams.get('models'); seen.push(m); return m === DETERMINISTIC_ALIASES.ncep_hrrr_conus[0] ? res(200, { hourly: { time: ['2026-12-03T00:00'], temperature_2m: [40] } }) : res(400, { reason: 'unknown model' }); }, now: () => T0 });
  await s.deterministic(41.78, -87.75, 'America/Chicago', 'ncep_hrrr_conus');
  assert.deepEqual(seen, ['ncep_hrrr_conus', DETERMINISTIC_ALIASES.ncep_hrrr_conus[0]]);
  assert.equal(s.modelAlias.ncep_hrrr_conus, DETERMINISTIC_ALIASES.ncep_hrrr_conus[0]);
  const seen2 = [];
  const s2 = new Sources({ fetchImpl: async (url) => { seen2.push(new URL(url).searchParams.get('models')); return res(503, {}); }, now: () => T0 });
  await assert.rejects(s2.deterministic(41.78, -87.75, 'America/Chicago', 'ncep_nbm_conus'));
  assert.equal(new Set(seen2).size, 1, 'a 503 is an outage, not a wrong name: no alias is tried');
  assert.ok(seen2.length <= 2, 'one retry of the same name at most (v6.7), never a loop');
});

/** a fake ctx for gatherForecast with fixed source answers */
function wxCtx({ ensMax = 40, nbm = 44, hrrr = 46, hrrrHours = 48, det = ['ncep_nbm_conus', 'ncep_hrrr_conus'] }) {
  const times = hoursOf(['2026-12-03', '2026-12-04', '2026-12-05']);
  const curve = (mx) => times.map((t) => { const h = +t.slice(11, 13); return +(mx - 10 * (1 - Math.exp(-((h - 15) ** 2) / 32))).toFixed(1); });
  const settings = clone(DEFAULTS); settings.weather.ensembleModels = ['gfs025']; settings.weather.deterministicModels = det;
  return {
    now: () => T0, settings, fc: null,
    sources: {
      ensemble: async () => ({ model: 'gfs025', times, members: [curve(ensMax - 1), curve(ensMax + 1)] }),
      deterministic: async (lat, lon, tz, m) => {
        const label = m === 'ncep_nbm_conus' ? 'NBM' : 'HRRR', v = curve(m === 'ncep_nbm_conus' ? nbm : hrrr);
        const nowIdx = times.indexOf('2026-12-03T09:00');
        return { model: m, label, times, members: [label === 'HRRR' ? v.map((x, i) => (i > nowIdx + hrrrHours ? null : x)) : v] };
      },
      nwsHourly: async () => { throw new Error('offline'); },
      nwsObservations: async () => [],
    },
  };
}
const chi = { key: 'CHI', ...CITIES.CHI };

test('weather: NBM and HRRR join the forecast as their own systems and move the mean', async () => {
  const base = await gatherForecast(chi, '2026-12-04', 'high', wxCtx({ det: [] }));
  const withHi = await gatherForecast(chi, '2026-12-04', 'high', wxCtx({}));
  assert.ok(base && withHi);
  const s = JSON.stringify(withHi);
  assert.ok(/NBM/.test(s) && /HRRR/.test(s), 'both systems are named in the forecast bundle');
  assert.ok(withHi.mu > base.mu + 1.5, `mean moves toward NBM/HRRR (${base.mu.toFixed(2)} → ${withHi.mu.toFixed(2)})`);
});

test('weather: HRRR is NOT used for a day its horizon does not fully cover (a truncated maximum would be biased low)', async () => {
  // 09:00 + 30 h = 15:00 tomorrow → tomorrow's evening is missing → HRRR must sit out for tomorrow but still vote for today
  const tomorrow = await gatherForecast(chi, '2026-12-04', 'high', wxCtx({ hrrrHours: 30 }));
  assert.ok(!/HRRR/.test(JSON.stringify(tomorrow)), 'HRRR excluded for tomorrow');
  assert.ok(/NBM/.test(JSON.stringify(tomorrow)), 'NBM still used');
  const today = await gatherForecast(chi, '2026-12-03', 'high', wxCtx({ hrrrHours: 30 }));
  assert.ok(/HRRR/.test(JSON.stringify(today)), 'HRRR used for today, which it covers');
});

test('weather: deterministic systems are on by default and survive an old saved settings file', () => {
  assert.deepEqual(DEFAULTS.weather.deterministicModels, ['ncep_nbm_conus', 'ncep_hrrr_conus', 'gem_seamless', 'ukmo_seamless']);
  const store = new Map([['kqe.settings', JSON.stringify({ weather: { ensembleModels: ['gfs025'] } })]]);
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  try {
    const s = loadSettings();
    assert.deepEqual(s.weather.deterministicModels, DEFAULTS.weather.deterministicModels);
  } finally { delete globalThis.localStorage; }
});

// ---------------------------------------------------------------- crypto: BRTI constituents
test('venue parsers: Crypto.com and Bullish (mid of a tight book, else last trade; unreadable → NaN)', () => {
  assert.equal(parseCryptoCom({ result: { data: [{ i: 'BTC_USD', a: '65000.10', b: '64999.5', k: '65000.5', t: 1 }] } }, 'BTC', 0).price, 65000);
  assert.equal(parseCryptoCom({ result: { data: [{ i: 'BTC_USD', a: '65000.10' }] } }, 'BTC', 0).price, 65000.1);
  assert.ok(Number.isNaN(parseCryptoCom({ code: 10004 }, 'BTC', 0).price));
  assert.equal(parseBullish({ last: '65010', bestBid: '65009', bestAsk: '65011', createdAtTimestamp: '1700000000000' }, 0).price, 65010);
  assert.equal(parseBullish({ last: '65010', bestBid: '1', bestAsk: '99999' }, 0).price, 65010, 'a crossed / absurd book falls back to the last trade');
  assert.ok(Number.isNaN(parseBullish(null, 0).price));
});

function venueFetch(prices, { garbage = [] } = {}) {
  return async (url) => {
    const h = new URL(url).host, p = (k) => prices[k];
    const bad = (k) => garbage.includes(k);
    if (h === 'api.exchange.coinbase.com') return res(200, { price: String(p('coinbase')), time: new Date(T0).toISOString() });
    if (h === 'api.kraken.com') return res(200, { result: { XXBTZUSD: { c: [String(p('kraken'))] } } });
    if (h === 'www.bitstamp.net') return res(200, { last: String(p('bitstamp')), timestamp: String(T0 / 1000) });
    if (h === 'api.gemini.com') return res(200, { last: String(p('gemini')), volume: { timestamp: T0 } });
    if (h === 'api.crypto.com') return bad('cryptocom') ? res(200, { weird: true }) : res(200, { result: { data: [{ i: 'BTC_USD', a: String(p('cryptocom')), t: T0 }] } });
    if (h === 'api.exchange.bullish.com') return p('bullish') ? res(200, { last: String(p('bullish')), createdAtTimestamp: String(T0) }) : res(404, {});
    return res(404, {});
  };
}

test('spot(): six of the seven BRTI venues vote; the median is the price', async () => {
  const s = new Sources({ fetchImpl: venueFetch({ coinbase: 65000, kraken: 65010, bitstamp: 64990, gemini: 65005, cryptocom: 64995, bullish: 65002 }), now: () => T0 });
  const r = await s.spot('BTC');
  assert.equal(r.n, 6);
  assert.deepEqual(r.venues.slice().sort(), ['bitstamp', 'bullish', 'coinbase', 'cryptocom', 'gemini', 'kraken']);
  assert.equal(r.price, 65001);
  assert.ok(r.dispersion < 0.001);
});

test('spot(): a wildly wrong new venue is out-voted, and an unreadable one is dropped and backed off — neither blocks trading', async () => {
  let calls = 0;
  const f = venueFetch({ coinbase: 65000, kraken: 65010, bitstamp: 64990, gemini: 65005, cryptocom: 64995, bullish: 71000 }, { garbage: ['cryptocom'] });
  const s = new Sources({ fetchImpl: async (u) => { if (new URL(u).host === 'api.crypto.com') calls++; return f(u); }, now: () => T0 });
  const r = await s.spot('BTC');
  assert.ok(!r.venues.includes('bullish'), 'a venue 9% off is out-voted');
  assert.ok(!r.venues.includes('cryptocom'), 'an answer with no price is dropped');
  assert.ok(Math.abs(r.price - 65002.5) < 1e-6);
  assert.ok(r.dispersion < 0.004, 'remaining venues agree, so crypto stays tradeable');
  s.cache.clear();
  await s.spot('BTC');
  assert.equal(calls, 1, 'the broken venue is not asked again for 10 minutes');
});

test('spot(): Bullish falls back from <coin>USD to <coin>USDC when the USD pair is not listed', async () => {
  const seen = [];
  const base = venueFetch({ coinbase: 3000, kraken: 3001, bitstamp: 2999, gemini: 3000, cryptocom: 3000 });
  const s = new Sources({ fetchImpl: async (u) => { const x = new URL(u); if (x.host === 'api.exchange.bullish.com') { seen.push(x.pathname); return /USDC/.test(x.pathname) ? res(200, { last: '3000.5' }) : res(404, {}); } return base(u); }, now: () => T0 });
  const r = await s.spot('ETH');
  assert.deepEqual(seen, ['/trading-api/v1/markets/ETHUSD/tick', '/trading-api/v1/markets/ETHUSDC/tick']);
  assert.ok(r.venues.includes('bullish'));
});

test('provenance: the Data page lists the new feeds; a weather prediction credits NBM/HRRR only when they were used', () => {
  const keys = FEEDS.map((f) => f.key);
  assert.ok(keys.includes('open-meteo-hires') && keys.includes('bitstamp'));
  const used = sourcesFor({ family: 'weather', series: 'KXHIGHCHI', features: { src: 'gfs025(30)+NBM+HRRR+NWS' } }).find((x) => x.key === 'open-meteo-hires');
  const unused = sourcesFor({ family: 'weather', series: 'KXHIGHCHI', features: { src: 'gfs025(30)+NWS' } }).find((x) => x.key === 'open-meteo-hires');
  assert.equal(used.used, true); assert.equal(unused.used, false);
});

// ---------------------------------------------------------------- Kalshi API shapes (docs.kalshi.com, Dec 2026)
test('Kalshi shapes: market (dollar strings, _fp counts, status "active"), orderbook_fp, positions, fills, order', () => {
  const m = normalizeMarket({ ticker: 'KXHIGHCHI-26DEC04-B45.5', event_ticker: 'KXHIGHCHI-26DEC04', status: 'active', market_type: 'binary', close_time: '2026-12-05T05:59:00Z', yes_bid_dollars: '0.4100', yes_ask_dollars: '0.4300', no_bid_dollars: '0.5700', no_ask_dollars: '0.5900', last_price_dollars: '0.4200', yes_bid_size_fp: '120.00', yes_ask_size_fp: '80.00', volume_fp: '1500.00', volume_24h_fp: '300.00', open_interest_fp: '900.00', price_ranges: [{ start: '0.0000', end: '1.0000', step: '0.0100' }], strike_type: 'between', floor_strike: 45, cap_strike: 46, rules_primary: 'Chicago Midway' });
  assert.equal(m.bid, 0.41); assert.equal(m.ask, 0.43); assert.equal(m.last, 0.42); assert.equal(m.bidSize, 120); assert.equal(m.volume, 1500); assert.equal(m.openInterest, 900);
  assert.equal(m.series, 'KXHIGHCHI'); assert.equal(m.status, 'active'); assert.deepEqual(m.priceRanges, [{ start: 0, end: 1, step: 0.01 }]);
  const ob = normalizeOrderbook({ orderbook_fp: { yes_dollars: [['0.4000', '10.00'], ['0.4100', '5.00']], no_dollars: [['0.5700', '7.00']] } });
  assert.equal(ob.bestYesBid, 0.41); assert.ok(Math.abs(ob.bestYesAsk - 0.43) < 1e-9); assert.equal(ob.yesAskSize, 7);
  // positions: the current schema has NO `side` and NO integer `position` — the sign of position_fp is the side
  const pos = normalizePositions({ market_positions: [{ ticker: 'A', position_fp: '-3.00', market_exposure_dollars: '1.7400', fees_paid_dollars: '0.0500', realized_pnl_dollars: '0.0000', total_traded_dollars: '1.74', exchange_index: 0, last_updated_ts: 1 }], event_positions: [] });
  assert.deepEqual(pos, [{ ticker: 'A', side: 'no', count: 3, exposure: 1.74, fees: 0.05, realized: 0 }]);
  // fills: no `count`, no `side`/`action` (deprecated) — only count_fp, outcome_side/book_side and both prices
  const g = aggregateFills([{ fill_id: 'f', order_id: 'o', ticker: 'A', outcome_side: 'no', book_side: 'ask', count_fp: '3.00', yes_price_dollars: '0.4200', no_price_dollars: '0.5800', fee_cost: '0.0600', is_taker: true }], 'no');
  assert.equal(g.count, 3); assert.ok(Math.abs(g.cost - 1.74) < 1e-9); assert.equal(g.fees, 0.06); assert.equal(g.incomplete, false);
  // order: only the _fp counts exist now
  const f = parseFill({ fill_count_fp: '3.00', remaining_count_fp: '0.00', taker_fill_cost_dollars: '1.7400', maker_fill_cost_dollars: '0.0000', taker_fees_dollars: '0.0600', maker_fees_dollars: '0.0000', outcome_side: 'no', book_side: 'ask' });
  assert.deepEqual(f, { count: 3, cost: 1.74, fees: 0.06 });
});

test('Kalshi shapes: V2 create body matches CreateOrderV2Request; cancel passes market_ticker (needed for shard auto-routing)', async () => {
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push({ url: new URL(url), method: o.method, body: o.body ? JSON.parse(o.body) : null }); return o.method === 'POST' ? res(201, { order_id: 'x', client_order_id: 'kqe-1', fill_count: '2.00', remaining_count: '0.00', average_fill_price: '0.4300', average_fee_paid: '0.0200', ts_ms: 1 }) : res(200, { order_id: 'x', reduced_by: '2.00', ts_ms: 1 }); };
  const c = new KalshiClient({ env: 'prod', signer: { sign: async () => ({}) }, fetchImpl, rps: 1000 });
  assert.equal(c.base, 'https://external-api.kalshi.com/trade-api/v2');
  assert.equal(new KalshiClient({ env: 'demo' }).base, 'https://external-api.demo.kalshi.co/trade-api/v2');
  const r = await c.placeOrder({ ticker: 'A', side: 'no', action: 'buy', count: 2, price: 0.57, tif: 'ioc', reduceOnly: false, clientOrderId: 'kqe-1' });
  const b = calls[0].body;
  assert.equal(calls[0].url.pathname, '/trade-api/v2/portfolio/events/orders');
  assert.deepEqual(Object.keys(b).sort(), ['client_order_id', 'count', 'price', 'self_trade_prevention_type', 'side', 'ticker', 'time_in_force'].sort());
  assert.equal(b.side, 'ask', 'buying NO = selling YES'); assert.equal(b.price, '0.4300'); assert.equal(b.count, '2.00');
  assert.ok(['fill_or_kill', 'good_till_canceled', 'immediate_or_cancel'].includes(b.time_in_force));
  assert.ok(['taker_at_cross', 'maker'].includes(b.self_trade_prevention_type));
  assert.ok(Math.abs(r.avgPrice - 0.57) < 1e-9, 'YES-quoted average converted to the NO side'); assert.ok(Math.abs(r.fee - 0.04) < 1e-9);
  // reduce_only is only valid with IOC, expiration_time only with GTC
  await c.placeOrder({ ticker: 'A', side: 'yes', action: 'sell', count: 1, price: 0.5, tif: 'gtc', reduceOnly: true, expiresAtS: 2e9 });
  assert.equal(calls[1].body.reduce_only, undefined); assert.equal(calls[1].body.expiration_time, 2e9);
  await c.placeOrder({ ticker: 'A', side: 'yes', action: 'sell', count: 1, price: 0.5, tif: 'ioc', reduceOnly: true, expiresAtS: 2e9 });
  assert.equal(calls[2].body.reduce_only, true); assert.equal(calls[2].body.expiration_time, undefined);
  await c.cancelOrder('x', 'A');
  assert.equal(calls[3].method, 'DELETE'); assert.equal(calls[3].url.pathname, '/trade-api/v2/portfolio/events/orders/x'); assert.equal(calls[3].url.searchParams.get('market_ticker'), 'A');
});

// ---------------------------------------------------------------- end to end on the simulated exchange
test('demo world: diagnostics include NBM, HRRR and the six-venue crypto consensus, all green', async () => {
  let t = Date.parse('2026-12-03T16:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'e9-diag' });
  const s = demoSettings(clone(DEFAULTS));
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t });
  const d = await eng.diagnostics();
  const by = (re) => d.filter((x) => re.test(x.name));
  assert.equal(by(/high-res/).length, 4); // NBM, HRRR, GEM, UK Met Office
  for (const x of d) if (x.ok === false) assert.fail(`${x.name}: ${x.detail}`);
  const cs = by(/Crypto spot/)[0];
  assert.ok(/6 venue/.test(cs.detail), cs.detail);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
