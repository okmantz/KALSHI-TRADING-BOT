// provenance.js — "where did this prediction come from?" for every market the bot prices.
// Pure data: each entry names the feed, what it contributed, a link a person can open to check it, and whether the
// bot actually used it for THIS prediction. Live feed health (last success, latency) is merged in by the UI.

const tick = (s) => String(s || '').toLowerCase();

/** [{ key, role, name, url, detail, used }]  key matches a Sources.health entry where one exists */
export function sourcesFor(c) {
  const f = c.features || {};
  const out = [];
  const kalshi = { key: 'kalshi', role: 'Prices & rules', name: 'Kalshi', url: `https://kalshi.com/markets/${tick(c.series)}`, detail: 'Order book, price grid and the settlement rules that decide what pays.', used: true };
  switch (c.family) {
    case 'weather':
      out.push(
        { key: 'open-meteo-ensemble', role: 'Forecast', name: `Open-Meteo ensembles${f.src ? ` (${String(f.src).replace(/\(\d+\)/g, '').split('+').filter((x) => !['NWS', 'NBM', 'HRRR', 'GEM', 'UKMO'].includes(x)).join(', ')})` : ''}`, url: 'https://open-meteo.com/en/docs/ensemble-api', detail: 'Dozens of GFS / ECMWF / ICON model runs for the same day; their spread is the forecast uncertainty.', used: true },
        { key: 'open-meteo-hires', role: 'Forecast', name: 'NOAA NBM + HRRR, Canada GEM, UK Met Office (single high-resolution runs)', url: 'https://open-meteo.com/en/docs/gfs-api', detail: 'NBM is the calibrated blend NWS forecasters start from; HRRR is a 3 km model refreshed every hour (best for same-day highs/lows). Each one\'s bias in this city is learned from settled days.', used: /NBM|HRRR|GEM|UKMO/.test(String(f.src || '')) },
        ...(f.skillW ? [{ key: 'open-meteo-prev', role: 'Learned weights', name: 'Forecast systems weighted by their settled accuracy', url: 'https://open-meteo.com/en/docs/previous-runs-api', detail: `Systems that have been closer to the settled temperature at this lead time count for more: ${Object.entries(f.skillW).map(([k, w]) => `${k} ×${(+w).toFixed(2)}`).join(', ')}.`, used: true }] : []),
        { key: 'nws', role: 'Forecast', name: 'National Weather Service hourly forecast', url: f.lat ? `https://forecast.weather.gov/MapClick.php?lat=${f.lat}&lon=${f.lon}` : 'https://forecast.weather.gov', detail: 'The official US forecast, blended with the ensembles.', used: /NWS/.test(f.src || '') },
        { key: 'nws-obs', role: 'Live observation', name: `NWS station ${f.station || ''} observations`, url: f.station ? `https://www.weather.gov/wrh/timeseries?site=${f.station}` : 'https://www.weather.gov', detail: 'Temperatures already recorded today at the settlement station lock in part of the answer.', used: f.obs !== null && f.obs !== undefined },
        { key: 'nws-climate', role: 'Settlement source', name: 'NWS Daily Climate Report', url: 'https://www.weather.gov/wrh/climate', detail: `Kalshi settles on this report. Station check: ${f.stationCheck === 'match' ? "the market's rules name this station" : f.stationCheck === 'mismatch' ? 'the rules name a DIFFERENT station — not traded' : 'rules do not name a station; city on the verified list'}.`, used: true },
        { key: 'open-meteo-prev', role: 'Calibration', name: 'Open-Meteo previous-runs archive + Kalshi settled results', url: 'https://open-meteo.com/en/docs/previous-runs-api', detail: f.calibrated ? `This city's forecast bias and error were fitted from past forecasts versus Kalshi's own settled temperatures.` : 'Not fitted for this city yet — using default forecast error by lead time.', used: !!f.calibrated },
      );
      break;
    case 'rain':
      out.push({ key: 'open-meteo-ensemble', role: 'Forecast', name: `Open-Meteo precipitation ensembles${f.src ? ` (${String(f.src).replace(/\(\d+\)/g, '').split('+').join(', ')})` : ''}`, url: 'https://open-meteo.com/en/docs/ensemble-api', detail: `${f.wet ?? '—'} of ${f.members ?? '—'} model runs put the day's total at or above ${f.thr ?? 0.01}".`, used: true },
        { key: 'nws-climate', role: 'Settlement source', name: 'NWS Daily Climate Report', url: 'https://www.weather.gov/wrh/climate', detail: 'Rain markets settle on recorded precipitation; the rules text decides the exact threshold.', used: true });
      break;
    case 'crypto':
      out.push(
        { key: f.src === 'kraken' ? 'kraken' : 'coinbase', role: 'Live price', name: f.src === 'composite' ? `Median of ${f.venues || 'several'} exchanges (Coinbase, Kraken, Bitstamp, Gemini, Crypto.com, Bullish — the index's own constituents)` : f.src === 'kraken' ? 'Kraken' : 'Coinbase Exchange', url: f.src === 'kraken' ? 'https://www.kraken.com/prices' : `https://exchange.coinbase.com/trade/${f.coin}-USD`, detail: 'Spot price (the median across venues, like the index Kalshi settles on; venues that disagree stop the bot trading) and 5-minute / hourly candles for realised volatility.', used: true },
        { key: 'deribit', role: 'Implied volatility', name: 'Deribit volatility index (DVOL)', url: `https://www.deribit.com/statistics/${f.coin || 'BTC'}/volatility-index`, detail: 'What the options market expects — blended with realised volatility so the model sees events before price does.', used: f.impliedVol !== null && f.impliedVol !== undefined },
      );
      break;
    case 'finance':
      out.push({ key: 'yahoo', role: 'Live level & implied volatility', name: 'Yahoo Finance chart data (index/commodity + its VIX-type volatility index)', url: `https://finance.yahoo.com/quote/${encodeURIComponent(f.asset === 'SPX' ? '^GSPC' : f.asset === 'NDX' ? '^NDX' : f.asset === 'DJI' ? '^DJI' : f.asset === 'WTI' ? 'CL=F' : 'GC=F')}`, detail: 'Latest level, 5-minute bars for realised volatility, and the options market\'s own volatility index. Works in the desktop app, Android app and 24/7 runner (web pages cannot call it).', used: true });
      break;
    case 'sports':
      out.push(
        { key: 'espn', role: 'Live score & clock', name: 'ESPN scoreboard', url: `https://www.espn.com/${tick(f.league).replace('ncaamb', 'mens-college-basketball')}/scoreboard`, detail: 'Score, period and game clock turn into a win probability.', used: true },
        { key: 'odds-api', role: 'Sportsbook consensus', name: 'The Odds API (average of US books, margin removed)', url: 'https://the-odds-api.com', detail: f.prior === 'consensus' ? `Pre-game price from ${f.books} bookmakers.` : 'Not used — add a free key in Settings → Data sources for a sharper pre-game line.', used: f.prior === 'consensus' },
      );
      break;
    case 'calibration':
      out.push({ key: 'lab', role: 'Your own history', name: 'Strategy Lab rule', url: '#strategies', detail: `Price band "${f.rule}" held up out-of-sample on ${f.n} settled markets.`, used: true });
      break;
    default: break;
  }
  out.push(kalshi);
  return out;
}

/** merge live feed health into a source list */
export function withHealth(list, health = {}) {
  return list.map((s) => ({ ...s, health: health[s.key] || null }));
}

/** the full catalogue for the Data page: every feed the bot can use, what it is for, and its link */
export const FEEDS = [
  { key: 'kalshi', name: 'Kalshi API', feeds: 'Everything', url: 'https://docs.kalshi.com', cost: 'Free', detail: 'Markets, order books, rules, your balance and orders.' },
  { key: 'open-meteo-ensemble', name: 'Open-Meteo ensembles', feeds: 'Weather · Rain', url: 'https://open-meteo.com/en/docs/ensemble-api', cost: 'Free', detail: 'GFS, ECMWF IFS and ICON ensemble members — the same model runs professional forecasters use.' },
  { key: 'open-meteo-prev', name: 'Open-Meteo previous runs', feeds: 'Weather calibration', url: 'https://open-meteo.com/en/docs/previous-runs-api', cost: 'Free', detail: 'What the forecast said yesterday vs what happened — used to measure each city\'s forecast bias and error.' },
  { key: 'open-meteo-hires', name: 'NBM · HRRR · GEM · UK Met Office', feeds: 'Weather', url: 'https://open-meteo.com/en/docs/gfs-api', cost: 'Free', detail: 'NOAA\'s National Blend of Models and 3 km HRRR, Environment Canada\'s GEM and the UK Met Office model — four more independent votes on each day\'s high/low, each with its own learned per-city bias.' },
  { key: 'nws', name: 'NWS hourly forecast', feeds: 'Weather', url: 'https://www.weather.gov/documentation/services-web-api', cost: 'Free', detail: 'The official US National Weather Service forecast.' },
  { key: 'nws-obs', name: 'NWS station observations', feeds: 'Weather', url: 'https://www.weather.gov/documentation/services-web-api', cost: 'Free', detail: 'Live readings at the exact station Kalshi settles on.' },
  { key: 'coinbase', name: 'Coinbase Exchange', feeds: 'Crypto', url: 'https://docs.cdp.coinbase.com/exchange/introduction/welcome', cost: 'Free', detail: 'Spot price and candles.' },
  { key: 'kraken', name: 'Kraken', feeds: 'Crypto', url: 'https://docs.kraken.com/api/', cost: 'Free', detail: 'Second core venue of the price consensus (and fallback if Coinbase is unreachable).' },
  { key: 'bitstamp', name: 'Bitstamp · Gemini · Crypto.com · Bullish', feeds: 'Crypto', url: 'https://www.cfbenchmarks.com/data/indices/BRTI', cost: 'Free', detail: 'With Coinbase and Kraken: six of the seven exchanges in the CME CF Real Time Index that Kalshi settles crypto on. Median of all that answer; a venue >0.5% off is out-voted.' },
  { key: 'deribit', name: 'Deribit DVOL', feeds: 'Crypto', url: 'https://www.deribit.com/statistics/BTC/volatility-index', cost: 'Free', detail: 'Implied volatility from the BTC / ETH options market.' },
  { key: 'yahoo', name: 'Yahoo Finance charts', feeds: 'Indices & commodities', url: 'https://finance.yahoo.com', cost: 'Free', detail: 'S&P 500 / Nasdaq / Dow / oil / gold levels and the VIX-type volatility indices. Web pages cannot call it: it works in the desktop app, the Android app and the 24/7 runner.' },
  { key: 'espn', name: 'ESPN scoreboard', feeds: 'Sports', url: 'https://www.espn.com', cost: 'Free', detail: 'Live scores, clocks and a pre-game line.' },
  { key: 'odds-api', name: 'The Odds API', feeds: 'Sports (optional)', url: 'https://the-odds-api.com', cost: 'Free tier, your own key', detail: 'Consensus of many sportsbooks, margin removed — the best free pre-game probability.' },
  { key: 'espn-history', name: 'ESPN team history', feeds: 'Sports', url: 'https://www.espn.com', cost: 'Free', detail: 'Recent results used to rate each team.', onDemand: true },
  { key: 'espn-injuries', name: 'ESPN injury report', feeds: 'Sports', url: 'https://www.espn.com', cost: 'Free', detail: 'Who is out or doubtful.', onDemand: true },
  { key: 'espn-tennis', name: 'ESPN tennis', feeds: 'Sports · tennis', url: 'https://www.espn.com/tennis', cost: 'Free', detail: 'Live tennis scores.', onDemand: true },
  { key: 'pandascore', name: 'PandaScore', feeds: 'Esports (optional key)', url: 'https://pandascore.co', cost: 'Free tier, your own key', detail: 'Esports schedules and results.', onDemand: true, needsKey: 'pandascoreKey' },
  { key: 'polymarket', name: 'Polymarket', feeds: 'Politics · Economics · Culture · World', url: 'https://polymarket.com', cost: 'Free', detail: 'A second market\'s price on the same question, used only when the wording matches closely.' },
  { key: 'votehub', name: 'VoteHub polls', feeds: 'Politics', url: 'https://votehub.com', cost: 'Free', detail: 'Approval and election polls.' },
  { key: 'federal-register', name: 'Federal Register', feeds: 'Politics', url: 'https://www.federalregister.gov', cost: 'Free', detail: 'Official record of executive orders and other presidential documents.' },
  { key: 'govtrack', name: 'GovTrack', feeds: 'Politics', url: 'https://www.govtrack.us', cost: 'Free', detail: 'Where each bill stands.' },
  { key: 'gdelt', name: 'GDELT news search', feeds: 'News guard', url: 'https://www.gdeltproject.org', cost: 'Free', detail: 'Breaking-news bursts that make the bot stand aside.' },
  { key: 'rss', name: 'News feeds (RSS)', feeds: 'News guard', url: 'https://www.federalreserve.gov/feeds/feeds.htm', cost: 'Free', detail: 'Official and newswire headlines.', onDemand: true },
];
