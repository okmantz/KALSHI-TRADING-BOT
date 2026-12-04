// tests/mock.mjs — deterministic fake network used by the offline tests and the UI smoke test.
/** the mock market is "tomorrow's NYC high"; its edge depends on hours-to-settlement, so every test pins the clock to the same
 *  time of day (23:00 UTC; the mock was designed around ~1 day to settlement) — otherwise the result changes with the time the test happens to run. Pass `now` to the Engine too. */
export const mockNow = (t = Date.now()) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23); };
export function mockWorld({ now = mockNow() } = {}) {
  const tz = 'America/New_York';
  const fmt = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const tomorrow = fmt(new Date(now + 26 * 3600_000));
  const [yy, mm, dd] = tomorrow.split('-');
  const mon = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][+mm - 1];
  const event = `KXHIGHNY-${yy.slice(2)}${mon}${dd}`;
  const close = new Date(now + 30 * 3600_000).toISOString();
  const mk = (suffix, st, floor, cap, bid, ask) => ({ ticker: `${event}-${suffix}`, event_ticker: event, title: `Highest temperature in NYC on ${tomorrow}?`, status: 'active', close_time: close, strike_type: st, floor_strike: floor, cap_strike: cap, yes_bid_dollars: bid.toFixed(4), yes_ask_dollars: ask.toFixed(4), yes_ask_size_fp: '200.00', yes_bid_size_fp: '200.00', volume_fp: '5000', market_type: 'binary' });
  // forecast: ensemble centred on 50°F. Market badly underprices 50–51 and overprices the tails.
  const markets = [
    mk('T45', 'less', null, 45, 0.16, 0.18), mk('B45.5', 'between', 45, 46, 0.12, 0.14), mk('B47.5', 'between', 47, 48, 0.2, 0.22),
    mk('B49.5', 'between', 49, 50, 0.12, 0.14), mk('B51.5', 'between', 51, 52, 0.2, 0.22), mk('T52', 'greater', 52, null, 0.2, 0.22),
  ];
  const members = Array.from({ length: 30 }, (_, i) => 50 + 1.4 * Math.sin(i * 2.399)); // spread ±1.4°F around 50
  const times = []; const hourly = {};
  for (let d = 0; d < 4; d++) for (let h = 0; h < 24; h++) { const day = fmt(new Date(now + (d - 0) * 86400_000)); times.push(`${day}T${String(h).padStart(2, '0')}:00`); }
  const arr = (off) => times.map((t) => { const h = +t.slice(11, 13); return members[0] * 0 + 40 + 10 * Math.exp(-((h - 15) ** 2) / 18) + off; });
  hourly.time = times; hourly.temperature_2m = arr(0);
  members.forEach((v, i) => { hourly['temperature_2m_member' + String(i + 1).padStart(2, '0')] = arr(v - 50); });
  const calls = [];
  const respond = (url) => {
    calls.push(url);
    const ok = (obj) => ({ ok: true, status: 200, body: obj });
    if (url.includes('/markets?') && url.includes('min_close_ts')) return ok({ markets, cursor: '' });
    if (url.includes('/markets?') && url.includes('tickers=')) return ok({ markets, cursor: '' });
    if (url.includes('/series/')) return ok({ series: { ticker: 'KXHIGHNY', fee_type: 'quadratic', fee_multiplier: 1, category: 'Climate and Weather', title: 'NYC high' } });
    if (url.includes('/orderbook')) { const t = decodeURIComponent(url.split('/markets/')[1].split('/orderbook')[0]); const m = markets.find((x) => x.ticker === t); const ask = +m.yes_ask_dollars, bid = +m.yes_bid_dollars; return ok({ orderbook_fp: { yes_dollars: [[bid.toFixed(2), '200']], no_dollars: [[(1 - ask).toFixed(2), '200']] } }); }
    if (url.includes('ensemble-api.open-meteo.com')) return ok({ hourly_units: { temperature_2m: '°F' }, hourly });
    if (url.includes('api.weather.gov/points')) return ok({ properties: { forecastHourly: 'https://api.weather.gov/gridpoints/OKX/33,37/forecast/hourly' } });
    if (url.includes('forecast/hourly')) return ok({ properties: { periods: times.map((t, i) => ({ startTime: t + ':00-05:00', temperature: Math.round(hourly.temperature_2m[i]), temperatureUnit: 'F' })) } });
    if (url.includes('/observations')) return ok({ features: [] });
    if (url.includes('/historical/cutoff')) return ok({ market_settled_ts: '2026-01-01T00:00:00Z' });
    if (url.includes('previous-runs-api')) return ok({ hourly_units: {}, hourly: { time: [], temperature_2m_previous_day1: [] } });
    if (url.includes('espn.com')) return ok({ events: [] });
    if (url.includes('coinbase.com') && url.includes('ticker')) return ok({ price: '97000.5', time: new Date().toISOString() });
    if (url.includes('coinbase.com')) return ok([]);
    if (url.includes('/portfolio/balance')) return ok({ balance: 100000, balance_dollars: '1000.0000', portfolio_value: 0 });
    return { ok: false, status: 404, body: { message: 'not found' } };
  };
  const fetchImpl = async (url) => { const r = respond(url); return { ok: r.ok, status: r.status, text: async () => JSON.stringify(r.body), json: async () => r.body }; };
  return { fetchImpl, respond, markets, event, calls, now, t0: Date.now() };
}
