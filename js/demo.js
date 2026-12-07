// demo.js — a self-contained SIMULATED Kalshi exchange plus simulated data feeds (weather, crypto, sports).
//
// Purpose: let you run, test and demo every strategy and bot with no account, no API key and no network.
// The world is a deterministic function of (seed, time), so the same inputs always give the same markets,
// prices and outcomes — which is what makes the self-test reproducible.
//
// HONESTY NOTES
//  * Everything here is synthetic. Results from it say NOTHING about how the strategies would do on real Kalshi.
//  * Each simulated "crowd" is independently noisy around the hidden truth, and so is each simulated forecast,
//    so strategies can win or lose here. The one deliberate quirk: the Economics history has a planted longshot
//    mispricing so the Strategy Lab has something to find (this proves the detector works; real markets rarely have it).
//
// The world speaks the same JSON shapes as the real APIs, so the unmodified engine runs against it:
//   Kalshi REST (…/trade-api/v2), Open-Meteo (ensemble + previous-runs), NWS, ESPN scoreboard, Coinbase.

import { mulberry32, gauss, normCdf, clamp, ymd } from './util.js';
import { feeDollars } from './fees.js';
import { CITIES } from './models/weather.js';
import { countProbability } from './models/politics.js';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** how often each simulated event family opens, and how long it lives before settling */
export const DEMO_SCHEDULE = {
  weather: { dur: 14 * MIN, every: 2 * MIN },
  crypto: { dur: 15 * MIN, every: 3 * MIN },
  sports: { dur: 24 * MIN, every: 8 * MIN },
  econ: { dur: 45 * MIN, every: 9 * MIN },
  politics: { dur: 40 * MIN, every: 11 * MIN }, // executive-order count markets, resolved from the (simulated) Federal Register
  tennis: { dur: 30 * MIN, every: 9 * MIN }, // ATP match winners with a live ESPN-style scoreboard
  snow: { dur: 20 * MIN, every: 7 * MIN }, // New York daily snowfall ladders with a snowfall ensemble
};
const NEW_SERIES = { KXEOCOUNT: 'politics', KXATPMATCH: 'tennis', KXNYCSNOW: 'snow' };
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const PLAYERS = [['Jannik Sinner', 1], ['Carlos Alcaraz', 2], ['Alexander Zverev', 3], ['Novak Djokovic', 5], ['Daniil Medvedev', 7], ['Taylor Fritz', 9], ['Casper Ruud', 12], ['Tommy Paul', 14], ['Holger Rune', 18], ['Ben Shelton', 22], ['Frances Tiafoe', 28], ['Sebastian Korda', 36]];
const FR_RATE = 0.35, FR_LAG_DAYS = 3; // executive orders per day; orders signed in the last 3 days are not yet published

const WX = ['NYC', 'CHI', 'MIA', 'AUS', 'LAX', 'DEN', 'PHIL'];
const WX_BASE = { NYC: 51, CHI: 44, MIA: 79, AUS: 67, LAX: 71, DEN: 49, PHIL: 52 };
const WX_SERIES = { NYC: 'KXHIGHNY', CHI: 'KXHIGHCHI', MIA: 'KXHIGHMIA', AUS: 'KXHIGHAUS', LAX: 'KXHIGHLAX', DEN: 'KXHIGHDEN', PHIL: 'KXHIGHPHIL' };
const COINS = { BTC: { series: 'KXBTCD', s0: 97000, vol: 0.55, step: 25 }, ETH: { series: 'KXETHD', s0: 3400, vol: 0.75, step: 1 } };
const TEAMS = [
  ['Boston', 'Celtics', 'BOS'], ['Denver', 'Nuggets', 'DEN'], ['Miami', 'Heat', 'MIA'], ['Phoenix', 'Suns', 'PHX'], ['Dallas', 'Mavericks', 'DAL'],
  ['Milwaukee', 'Bucks', 'MIL'], ['Chicago', 'Bulls', 'CHI'], ['Atlanta', 'Hawks', 'ATL'], ['Toronto', 'Raptors', 'TOR'], ['Memphis', 'Grizzlies', 'MEM'],
];
const HIST_SERIES = [...Object.values(WX_SERIES), 'KXBTCD', 'KXETHD', 'KXNBAGAME', 'KXCPI'];

const hstr = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const b36 = (n) => n.toString(36).toUpperCase();
const c2 = (x) => Math.round(x * 100) / 100;
const d4 = (x) => (+x).toFixed(4);
const dateParts = (ms, tz = 'UTC') => { const [y, m, d] = ymd(new Date(ms), tz).split('-'); return { y, m: +m, d, tag: `${y.slice(2)}${MON[+m - 1]}${d}` }; };
const curve = (h, max) => max - 14 * (1 - Math.exp(-((h - 15) ** 2) / 32)); // diurnal °F curve peaking at 15:00 local

export function createDemoWorld({ now = () => Date.now(), seed = 'kqe-demo-1' } = {}) {
  const rngOf = (key) => mulberry32(hstr(seed + '|' + key));
  const t0 = now();

  // ------------------------------------------------------------------ simulated crypto price paths (10 s grid, GBM)
  const gridStart = Math.floor(t0 / DAY) * DAY - 3 * DAY, GRID = 10_000;
  const paths = {};
  function logPrice(coin, t) {
    const c = COINS[coin];
    const p = (paths[coin] ||= { rng: rngOf('path' + coin), x: [0] });
    const need = Math.ceil((t - gridStart) / GRID) + 2;
    const sd = c.vol * Math.sqrt(GRID / 1000 / 31_536_000);
    while (p.x.length <= need) p.x.push(p.x[p.x.length - 1] + sd * gauss(p.rng));
    const f = Math.max(0, (t - gridStart) / GRID), i = Math.floor(f);
    return Math.log(c.s0) + p.x[i] + (p.x[i + 1] - p.x[i]) * (f - i);
  }
  const spot = (coin, t) => Math.exp(logPrice(coin, t));
  const secVol = (coin) => COINS[coin].vol / Math.sqrt(31_536_000);

  // ------------------------------------------------------------------ simulated basketball games (48 game-minutes)
  function game(n) {
    const r = rngOf('nba' + n);
    const h = TEAMS[(n * 3) % TEAMS.length];
    let a = TEAMS[(n * 3 + 1 + (n % 4)) % TEAMS.length];
    if (a === h) a = TEAMS[(n * 3 + 2) % TEAMS.length];
    const mu0 = clamp(2.5 + 5 * gauss(r), -12, 12);
    const M = [0];
    for (let k = 1; k <= 48; k++) M.push(M[k - 1] + mu0 / 48 + 1.73 * gauss(r));
    if (Math.round(M[48]) === 0) M[48] += 1;
    return { n, home: h, away: a, mu0, M, odds0: mu0 + 1.4 * gauss(r), open: n * DEMO_SCHEDULE.sports.every, close: n * DEMO_SCHEDULE.sports.every + DEMO_SCHEDULE.sports.dur, em: 1.5 * gauss(r) };
  }
  const gameProgress = (g, t) => clamp(((t - g.open) / DEMO_SCHEDULE.sports.dur - 0.08) / 0.92, 0, 1);
  const marginAt = (g, gp) => { const k = gp * 48, i = Math.min(47, Math.floor(k)); return g.M[i] + (g.M[i + 1] - g.M[i]) * (k - i); };
  function gameState(g, t) {
    const gp = gameProgress(g, t), k = gp * 48, mar = marginAt(g, gp);
    const total = gp === 0 ? 0 : 4.6 * k + 3 * Math.sin(k);
    const home = Math.max(0, Math.round((total + mar) / 2)), away = Math.max(0, Math.round((total - mar) / 2));
    const state = gp === 0 ? 'pre' : gp >= 1 ? 'post' : 'in';
    const period = Math.min(4, Math.floor(k / 12) + 1), rem = Math.max(0, 12 - (k % 12)) * 60;
    return { gp, margin: mar, home, away, state, period, clockSec: state === 'in' ? rem : 0 };
  }
  const isHomeWin = (g) => g.M[48] > 0;
  function mlFrom(p) { const q = clamp(p * 1.03, 0.05, 0.95); return q >= 0.5 ? Math.round((-100 * q) / (1 - q)) : Math.round((100 * (1 - q)) / q); }
  const win0 = (mu) => normCdf(mu / (1.73 * Math.sqrt(48)));

  // ------------------------------------------------------------------ simulated Federal Register + snowfall truth
  const poissonOf = (r, l) => { const L = Math.exp(-l); let k = 0, p = 1; do { k++; p *= r(); } while (p > L); return k - 1; };
  /** executive orders signed per calendar day are a fixed function of the date (so the "published" list and the final count agree) */
  const frDay = (date) => poissonOf(rngOf('fr|' + date), FR_RATE);
  function frDocs(fromYmd, toYmd) {
    const out = [];
    for (let d = Date.parse(fromYmd + 'T00:00:00Z'); d <= Date.parse(toYmd + 'T00:00:00Z'); d += DAY) {
      const date = ymd(new Date(d), 'UTC');
      for (let k = 0; k < frDay(date); k++) out.push({ executive_order_number: 14000 + (hstr(date) % 900) + k, document_number: `2026-${hstr(date + k) % 90000}`, signing_date: date, publication_date: date, title: `Simulated Executive Order ${date}#${k}` });
    }
    return out;
  }
  function snowDay(date) {
    const r = rngOf('snowd|' + date), wet = r() < 0.45;
    const S = wet ? Math.min(14, Math.round(Math.exp(0.7 * gauss(r) + 0.4) * 10) / 10) : 0;
    const F = wet ? S * Math.exp(0.35 * gauss(r)) : r() < 0.1 ? 0.3 : 0; // what the forecast models believe
    return { S, F };
  }

  // ------------------------------------------------------------------ event builders
  // A market object carries static fields + `fair(t)` (the simulated crowd's probability at time t) and `result`.
  const cache = new Map(); // eventTicker -> event
  const evByIndex = (fam, n) => { const k = fam + n; if (!cache.has(k)) { const e = BUILD[fam](n); cache.set(k, e); cache.set(e.ticker, e); } return cache.get(k); };

  const BUILD = {
    weather(n) {
      const key = WX[n % WX.length], city = CITIES[key], r = rngOf('wx' + n);
      const truth = WX_BASE[key] + 4 * gauss(r), fcst = truth + 1.8 * gauss(r), mkt = truth + 1.8 * gauss(r);
      const open = n * DEMO_SCHEDULE.weather.every, close = open + DEMO_SCHEDULE.weather.dur;
      const dp = dateParts(open + 40 * HOUR, city.tz);
      const ticker = `${WX_SERIES[key]}-${dp.tag}${b36(n)}`;
      const K = Math.round(WX_BASE[key] / 2) * 2 - 5;
      const defs = [{ sfx: `T${K}`, st: 'less', cap: K, lo: -Infinity, hi: K - 1 }];
      for (let i = 0; i < 5; i++) defs.push({ sfx: `B${K + 2 * i + 0.5}`, st: 'between', floor: K + 2 * i, cap: K + 2 * i + 1, lo: K + 2 * i, hi: K + 2 * i + 1 });
      defs.push({ sfx: `T${K + 9}`, st: 'greater', floor: K + 9, lo: K + 9 + 1, hi: Infinity });
      const glitch = n % 31 === 4; // rare deliberate mispricing: the whole bracket set is quoted too cheap (arbitrage demo)
      const actual = Math.round(truth);
      const markets = defs.map((d) => {
        const base = clamp(normCdf((d.hi + 0.5 - mkt) / 2.0) - normCdf((d.lo - 0.5 - mkt) / 2.0), 0.01, 0.98);
        const mt = `${ticker}-${d.sfx}`;
        return {
          ticker: mt, title: `Highest temperature in ${city.name.split(' (')[0]} on ${dp.y}-${String(dp.m).padStart(2, '0')}-${dp.d}?`, strike_type: d.st, floor_strike: d.floor, cap_strike: d.cap,
          result: actual >= d.lo && actual <= d.hi ? 'yes' : 'no', expiration_value: String(actual), spread: 0.02,
          fair: (t) => clamp(base + 0.007 * gauss(rngOf(mt + Math.floor(t / 30_000))) - (glitch && base > 0.08 ? 0.035 : 0), 0.01, 0.97),
        };
      });
      return { fam: 'weather', n, ticker, series: WX_SERIES[key], open, close, markets, truth: { city: key, actual, fcst, truthF: truth, label: ymd(new Date(open + 40 * HOUR), city.tz) } };
    },
    crypto(n) {
      const coin = n % 2 ? 'BTC' : 'ETH', c = COINS[coin], r = rngOf('cr' + n);
      const open = n * DEMO_SCHEDULE.crypto.every, close = open + DEMO_SCHEDULE.crypto.dur;
      const dp = dateParts(open), ticker = `${c.series}-${dp.tag}${b36(n)}`;
      const mult = [0.8, 1, 1, 1.3][n % 4], S0 = spot(coin, open);
      const Sclose = () => spot(coin, close);
      const markets = [];
      for (let k = -3; k <= 3; k++) {
        const K = Math.round((S0 * (1 + 0.0012 * k)) / c.step) * c.step, mt = `${ticker}-T${K}`;
        markets.push({
          ticker: mt, title: `${coin === 'BTC' ? 'Bitcoin' : 'Ethereum'} price above $${K.toLocaleString('en-US')} at ${new Date(close).toISOString().slice(11, 16)} UTC?`, strike_type: 'greater', floor_strike: K, cap_strike: null, spread: 0.03,
          result: null, resultFn: () => (Sclose() > K ? 'yes' : 'no'), expiration_value: null,
          fair: (t) => {
            const tau = Math.max(1, (close - t) / 1000), sd = secVol(coin) * mult * Math.sqrt(tau);
            const z = Math.log(K / spot(coin, Math.min(t, close))) / sd + 0.5 * sd;
            return clamp(1 - normCdf(z) + 0.01 * gauss(rngOf(mt + Math.floor(t / 20_000))), 0.02, 0.98);
          },
        });
      }
      void r;
      return { fam: 'crypto', n, ticker, series: c.series, open, close, markets, truth: { coin, S0 } };
    },
    sports(n) {
      const g = game(n), dp = dateParts(g.open), ticker = `KXNBAGAME-${dp.tag}${g.away[2]}${g.home[2]}${b36(n)}`;
      const lag = 45_000; // the simulated crowd reacts to scores ~45 s late
      const pHome = (t) => {
        const gp = gameProgress(g, t - lag), mar = marginAt(g, gp), rem = 48 * (1 - gp);
        const mu = mar + (g.mu0 + g.em) * (rem / 48), s = Math.max(0.5, 1.73 * Math.sqrt(rem));
        const hi = 1 - normCdf((0.5 - mu) / s), tie = normCdf((0.5 - mu) / s) - normCdf((-0.5 - mu) / s);
        return clamp(hi + 0.5 * tie, 0.02, 0.98);
      };
      const mk = (team, home) => {
        const mt = `${ticker}-${team[2]}`;
        return {
          ticker: mt, title: `${g.away[0]} ${g.away[1]} at ${g.home[0]} ${g.home[1]} Winner?`, yes_sub_title: `${team[0]} ${team[1]}`, no_sub_title: `${team[0]} ${team[1]}`, strike_type: 'structured', floor_strike: null, cap_strike: null, spread: 0.03,
          result: (isHomeWin(g) === home) ? 'yes' : 'no', expiration_value: null,
          fair: (t) => clamp((home ? pHome(t) : 1 - pHome(t)) + 0.008 * gauss(rngOf(mt + Math.floor(t / 20_000))), 0.02, 0.98),
        };
      };
      return { fam: 'sports', n, ticker, series: 'KXNBAGAME', open: g.open, close: g.close, markets: [mk(g.home, true), mk(g.away, false)], truth: { game: g } };
    },
    politics(n) {
      const open = n * DEMO_SCHEDULE.politics.every, close = open + DEMO_SCHEDULE.politics.dur;
      const dp = dateParts(open), ticker = `KXEOCOUNT-${dp.tag}${b36(n)}`;
      const mStart = Date.UTC(+dp.y, dp.m - 1, 1), monthName = MONTH_NAMES[dp.m - 1];
      const vis = frDocs(ymd(new Date(mStart), 'UTC'), ymd(new Date(open - FR_LAG_DAYS * DAY), 'UTC')).length; // what the Federal Register shows at open
      const total = frDocs(ymd(new Date(mStart), 'UTC'), ymd(new Date(close), 'UTC')).length; // what actually got signed
      const lamC = FR_RATE * Math.exp(0.25 * gauss(rngOf('eoc' + n))); // the simulated crowd's own (slightly off) idea of the pace
      const defs = [{ sfx: `B${vis}`, st: 'between', floor: vis, cap: vis, lo: vis, hi: vis }, { sfx: `B${vis + 1}`, st: 'between', floor: vis + 1, cap: vis + 1, lo: vis + 1, hi: vis + 1 }, { sfx: `B${vis + 2}`, st: 'between', floor: vis + 2, cap: vis + 2, lo: vis + 2, hi: vis + 2 }, { sfx: `T${vis + 2}`, st: 'greater', floor: vis + 2, lo: vis + 3, hi: Infinity }];
      const markets = defs.map((d) => {
        const mt = `${ticker}-${d.sfx}`, base = countProbability({ known: vis, lambda: lamC, daysLeft: 0, lagDays: FR_LAG_DAYS, range: [d.lo, d.hi] });
        return { ticker: mt, title: `How many executive orders will the President sign in ${monthName} ${dp.y}?`, strike_type: d.st, floor_strike: d.floor, cap_strike: d.st === 'between' ? d.cap : null, spread: 0.03, rules: 'Resolves to the number of executive orders signed in the month, per the Federal Register presidential documents (SIMULATED).', result: total >= d.lo && total <= d.hi ? 'yes' : 'no', expiration_value: String(total), fair: (t) => clamp(base + 0.01 * gauss(rngOf(mt + Math.floor(t / 40_000))), 0.02, 0.97) };
      });
      return { fam: 'politics', n, ticker, series: 'KXEOCOUNT', open, close, markets, truth: { vis, total } };
    },
    tennis(n) {
      const r = rngOf('tn' + n), open = n * DEMO_SCHEDULE.tennis.every, close = open + DEMO_SCHEDULE.tennis.dur;
      const ia = (n * 5) % PLAYERS.length; let ib = (n * 5 + 1 + (n % 5)) % PLAYERS.length; if (ib === ia) ib = (ib + 1) % PLAYERS.length;
      const A = PLAYERS[ia], B = PLAYERS[ib];
      const pa0 = 1 / (1 + Math.exp(-0.35 * Math.log(B[1] / A[1]))), pTrue = clamp(pa0 + 0.07 * gauss(r), 0.05, 0.95), aWins = r() < pTrue;
      const sets = r() < 0.55 ? 2 : 3, win = [[6, 3], [6, 4], [7, 5], [6, 2]];
      const list = []; // [gamesA, gamesB] per set, in order; the winner takes the last set
      for (let k = 0; k < sets; k++) { const w = win[Math.floor(r() * win.length)], aTakes = k === sets - 1 ? aWins : sets === 3 && k === 0 ? !aWins : aWins; list.push(aTakes ? [w[0], w[1]] : [w[1], w[0]]); }
      const dp = dateParts(open), ticker = `KXATPMATCH-${dp.tag}${b36(n)}`, lag = 30_000;
      const pA = (t) => { const gp = clamp((t - lag - open) / DEMO_SCHEDULE.tennis.dur, 0, 1); return clamp(pTrue + ((aWins ? 1 : 0) - pTrue) * Math.pow(gp, 1.5) * 0.92, 0.02, 0.98); };
      const last3 = (nm) => nm.split(' ').slice(-1)[0].slice(0, 3).toUpperCase();
      const mk = (P, isA) => { const mt = `${ticker}-${last3(P[0])}`; return { ticker: mt, title: `${A[0]} vs ${B[0]} winner?`, yes_sub_title: P[0], no_sub_title: P[0], strike_type: 'structured', floor_strike: null, cap_strike: null, spread: 0.03, result: aWins === isA ? 'yes' : 'no', expiration_value: null, fair: (t) => clamp((isA ? pA(t) : 1 - pA(t)) + 0.008 * gauss(rngOf(mt + Math.floor(t / 20_000))), 0.02, 0.98) }; };
      return { fam: 'tennis', n, ticker, series: 'KXATPMATCH', open, close, markets: [mk(A, true), mk(B, false)], truth: { A, B, aWins, list, sets, pTrue } };
    },
    snow(n) {
      const open = n * DEMO_SCHEDULE.snow.every, close = open + DEMO_SCHEDULE.snow.dur, city = CITIES.NYC;
      const dp = dateParts(open + 40 * HOUR, city.tz), date = `${dp.y}-${String(dp.m).padStart(2, '0')}-${dp.d}`, ticker = `KXNYCSNOW-${dp.tag}${b36(n)}`;
      const day = snowDay(date);
      const markets = [1, 2, 4].map((thr) => {
        const mt = `${ticker}-T${thr}`, base = clamp(normCdf(Math.log((day.F + 0.05) / thr) / 0.55), 0.02, 0.97);
        return { ticker: mt, title: `Snowfall in New York City on ${date} above ${thr} inches?`, strike_type: 'greater', floor_strike: thr, cap_strike: null, spread: 0.04, rules: `Resolves yes if the NWS daily climate report for Central Park shows more than ${thr} inches of snow (SIMULATED).`, result: day.S > thr ? 'yes' : 'no', expiration_value: String(day.S), fair: (t) => clamp(base + 0.01 * gauss(rngOf(mt + Math.floor(t / 40_000))), 0.02, 0.97) };
      });
      return { fam: 'snow', n, ticker, series: 'KXNYCSNOW', open, close, markets, truth: { date, ...day } };
    },
    econ(n) {
      // one latent value x; the three thresholds are a consistent ladder (a higher threshold can never be likelier)
      const r = rngOf('ec' + n), open = n * DEMO_SCHEDULE.econ.every, close = open + DEMO_SCHEDULE.econ.dur;
      const dp = dateParts(open), ticker = `KXCPI-${dp.tag}${b36(n)}`;
      const mean = 3.0 + 0.45 * gauss(r), x = mean + 0.2 * gauss(r);
      const markets = [2.8, 3.0, 3.2].map((thr) => {
        const p = clamp(1 - normCdf((thr - mean) / 0.2), 0.02, 0.97), q = econQuote(p), mt = `${ticker}-T${thr}`;
        return { ticker: mt, title: `Will annual CPI inflation be above ${thr}%?`, strike_type: 'greater', floor_strike: thr, cap_strike: null, spread: 0.03, result: x > thr ? 'yes' : 'no', expiration_value: null, fair: (t) => clamp(q + 0.006 * gauss(rngOf(mt + Math.floor(t / 60_000))), 0.03, 0.97) };
      });
      return { fam: 'econ', n, ticker, series: 'KXCPI', open, close, markets, truth: {} };
    },
  };
  // planted longshot mispricing (Economics only): contracts truly worth <25¢ are quoted ~5¢ too high
  function econQuote(p) { return p < 0.25 ? p + 0.05 : p; }

  // ------------------------------------------------------------------ live listing
  const activeEvents = (t, from = t, to = t + 24 * HOUR) => {
    const out = [];
    for (const fam of Object.keys(DEMO_SCHEDULE)) {
      const { dur, every } = DEMO_SCHEDULE[fam];
      for (let n = Math.floor((t - dur - 2 * HOUR) / every); n <= Math.floor(t / every); n++) {
        const open = n * every, close = open + dur;
        if (open <= t && close > t && close >= from && close <= to) out.push(evByIndex(fam, n));
      }
    }
    return out;
  };
  const parseEvent = (ticker) => {
    const parts = ticker.split('-');
    if (parts.length < 2) return null;
    const ev = parts.slice(0, 2).join('-');
    if (cache.has(ev)) return cache.get(ev);
    const series = parts[0], fam = NEW_SERIES[series] || (series.startsWith('KXHIGH') ? 'weather' : series === 'KXNBAGAME' ? 'sports' : series === 'KXCPI' ? 'econ' : series === 'KXBTCD' || series === 'KXETHD' ? 'crypto' : null);
    if (!fam || !(HIST_SERIES.includes(series) || NEW_SERIES[series])) return null;
    // event id = <7-char date tag> [+ 6-char team codes for games] + base-36 event index
    const n = parseInt(parts[1].slice(fam === 'sports' ? 13 : 7), 36);
    if (!Number.isFinite(n) || n < 1e5 || n > 1e9) return null;
    const e = evByIndex(fam, n);
    return e.ticker === ev ? e : null;
  };

  function quote(mk, ev, t) {
    const settled = t >= ev.close;
    const res = settled ? (mk.result ?? mk.resultFn()) : '';
    const rr = rngOf(mk.ticker + 'sz');
    const size = 120 + Math.floor(rr() * 380);
    const mid = mk.fair(Math.min(t, ev.close));
    const half = mk.spread / 2;
    const bid = clamp(c2(mid - half), 0.01, 0.98), ask = clamp(c2(mid + half), bid + 0.01, 0.99);
    return { settled, res, bid, ask, size };
  }
  function rawMarket(mk, ev, t) {
    const q = quote(mk, ev, t);
    const o = {
      ticker: mk.ticker, event_ticker: ev.ticker, series_ticker: ev.series, title: mk.title, subtitle: '', yes_sub_title: mk.yes_sub_title || (!String(ev.series).startsWith('KXHIGH') ? '' : mk.strike_type === 'between' ? `${mk.floor_strike}° to ${mk.cap_strike}°` : mk.strike_type === 'greater' ? `${mk.floor_strike + 1}° or above` : mk.strike_type === 'less' ? `${mk.cap_strike - 1}° or below` : ''), no_sub_title: mk.no_sub_title || '',
      status: q.settled ? 'finalized' : 'active', market_type: 'binary', open_time: new Date(ev.open).toISOString(), close_time: new Date(ev.close).toISOString(),
      strike_type: mk.strike_type === 'structured' ? undefined : mk.strike_type, floor_strike: mk.floor_strike ?? undefined, cap_strike: mk.cap_strike ?? undefined,
      result: q.res, expiration_value: q.settled ? mk.expiration_value ?? '' : '', rules_primary: mk.rules || 'SIMULATED market — demo data.',
      yes_bid_dollars: d4(q.bid), yes_ask_dollars: d4(q.ask), no_bid_dollars: d4(1 - q.ask), no_ask_dollars: d4(1 - q.bid),
      yes_bid_size_fp: String(q.size), yes_ask_size_fp: String(q.size), last_price_dollars: d4((q.bid + q.ask) / 2), volume_fp: String(q.size * 12), volume_24h_fp: String(q.size * 12), open_interest_fp: String(q.size * 4),
    };
    return o;
  }
  const findMarket = (ticker) => { const ev = parseEvent(ticker); const mk = ev?.markets.find((m) => m.ticker === ticker); return mk ? { ev, mk } : null; };

  // ------------------------------------------------------------------ history (settled markets + hourly candles)
  const hist = { bySeries: new Map(), byTicker: new Map() };
  function histMarkets(series) {
    if (hist.bySeries.has(series)) return hist.bySeries.get(series);
    const t = now(), out = [];
    const push = (m) => { out.push(m); hist.byTicker.set(m.ticker, m); };
    const wxKey = Object.keys(WX_SERIES).find((k) => WX_SERIES[k] === series);
    if (wxKey) {
      const city = CITIES[wxKey];
      for (let d = 1; d <= 100; d++) {
        const date = ymd(new Date(t - d * DAY), city.tz), [yy, mm, dd] = date.split('-');
        const hh = histWeatherDay(wxKey, date), tag = `${yy.slice(2)}${MON[+mm - 1]}${dd}`, ev = `${series}-${tag}`;
        const K = Math.round(WX_BASE[wxKey] / 2) * 2 - 5;
        const defs = [{ sfx: `T${K}`, st: 'less', cap: K, lo: -Infinity, hi: K - 1 }];
        for (let i = 0; i < 5; i++) defs.push({ sfx: `B${K + 2 * i + 0.5}`, st: 'between', floor: K + 2 * i, cap: K + 2 * i + 1, lo: K + 2 * i, hi: K + 2 * i + 1 });
        defs.push({ sfx: `T${K + 9}`, st: 'greater', floor: K + 9, lo: K + 10, hi: Infinity });
        const closeMs = Date.parse(`${date}T00:00:00Z`) + DAY + 5 * HOUR;
        for (const df of defs) {
          const p = clamp(normCdf((df.hi + 0.5 - hh.mkt) / 2.0) - normCdf((df.lo - 0.5 - hh.mkt) / 2.0), 0.02, 0.97);
          push({ ticker: `${ev}-${df.sfx}`, event: ev, series, closeMs, q: p, result: hh.actual >= df.lo && hh.actual <= df.hi ? 'yes' : 'no', strike: df.st, floor: df.floor, cap: df.cap, value: String(hh.actual), title: `Highest temperature in ${city.name.split(' (')[0]} on ${date}?` });
        }
      }
    } else if (HIST_SERIES.includes(series)) {
      const r = rngOf('hist' + series), N = 240;
      for (let i = 0; i < N; i++) {
        const ev = `${series}-H${b36(i + 1000)}`, mean = 3.0 + 0.45 * gauss(r), x = mean + 0.2 * gauss(r);
        [2.8, 3.0, 3.2].forEach((thr, k) => {
          const p = clamp(1 - normCdf((thr - mean) / 0.2), 0.02, 0.97), q = series === 'KXCPI' ? econQuote(p) : p;
          push({ ticker: `${ev}-T${thr}`, event: ev, series, closeMs: t - (i + 1) * 20 * MIN, q: clamp(q + 0.01 * gauss(r), 0.03, 0.97), result: x > thr ? 'yes' : 'no', strike: 'greater', floor: thr, cap: null, value: '', title: `${series} simulated history #${i}.${k}` });
        });
      }
    }
    hist.bySeries.set(series, out);
    return out;
  }
  function histWeatherDay(key, date) {
    const r = rngOf(`wxh|${key}|${date}`);
    const truth = WX_BASE[key] + 4 * gauss(r);
    return { truth, actual: Math.round(truth), fcst: truth + 1.8 * gauss(r), mkt: truth + 1.8 * gauss(r) };
  }
  const rawHist = (h) => ({
    ticker: h.ticker, event_ticker: h.event, series_ticker: h.series, title: h.title, yes_sub_title: '', status: 'finalized', market_type: 'binary', result: h.result,
    close_time: new Date(h.closeMs).toISOString(), strike_type: h.strike, floor_strike: h.floor ?? undefined, cap_strike: h.cap ?? undefined, expiration_value: h.value,
    yes_bid_dollars: '0.0000', yes_ask_dollars: '0.0000', volume_fp: '500',
  });
  function histCandles(h, startTs, endTs) {
    const out = [];
    for (let ts = Math.ceil(startTs / 3600) * 3600; ts <= endTs; ts += 3600) {
      const j = 0.004 * gauss(rngOf(h.ticker + ts)), bid = clamp(c2(h.q - 0.015 + j), 0.01, 0.97), ask = clamp(c2(h.q + 0.015 + j), bid + 0.01, 0.99);
      out.push({ end_period_ts: ts, yes_bid: { close_dollars: d4(bid) }, yes_ask: { close_dollars: d4(ask) }, volume_fp: '120' });
    }
    return out;
  }

  // ------------------------------------------------------------------ simulated trading account
  // failNextOrder: { status, afterMatch } — the next V2 order request fails with `status`; with afterMatch the order IS matched first and only the response is lost (the dangerous case)
  const demoExchange = { active: true, trading: true, failNextOrder: null };
  const acct = { cash: 1000, orders: new Map(), seq: 1, fillSeq: 1, positions: new Map(), costs: new Map(), fills: [], deposits: [], withdrawals: [], orderRequests: 0 };
  const cashMove = (kind, usd) => { // a deposit (+) or withdrawal (−) applied to the balance, as Kalshi lists it
    acct.cash += kind === 'deposit' ? usd : -usd;
    const rec = { id: `${kind[0]}${acct.seq++}`, status: 'applied', type: 'ach', amount_cents: Math.round(usd * 100), fee_cents: 0, created_ts: Math.floor(now() / 1000), finalized_ts: Math.floor(now() / 1000) };
    (kind === 'deposit' ? acct.deposits : acct.withdrawals).push(rec);
    return rec;
  };
  const orderJson = (o) => ({
    order_id: o.id, client_order_id: o.cid, ticker: o.ticker, side: o.side, action: o.action, type: 'limit', status: o.status, initial_count: o.count, fill_count: o.filled, remaining_count: o.status === 'resting' ? o.count - o.filled : 0,
    fill_count_fp: o.filled.toFixed(2), remaining_count_fp: (o.status === 'resting' ? o.count - o.filled : 0).toFixed(2), initial_count_fp: o.count.toFixed(2),
    taker_fill_cost_dollars: d4(o.takerCost), maker_fill_cost_dollars: d4(o.makerCost), taker_fees_dollars: d4(o.takerFee), maker_fees_dollars: d4(o.makerFee), created_time: new Date(o.ts).toISOString(),
  });
  function placeOrder(b, t) {
    const f = findMarket(b.ticker);
    if (!f) return [404, { error: { message: 'market not found' } }];
    const q = quote(f.mk, f.ev, t);
    if (q.settled) return [409, { error: { message: 'market closed' } }];
    const side = b.side, buy = b.action === 'buy';
    const limit = b.limit ?? ((side === 'yes' ? b.yes_price : b.no_price) ?? NaN) / 100;
    if (!(b.count >= 1) || !(limit > 0 && limit < 1)) return [400, { error: { message: 'invalid count or price' } }];
    const bestAsk = side === 'yes' ? q.ask : 1 - q.bid, bestBid = side === 'yes' ? q.bid : 1 - q.ask;
    const px = buy ? bestAsk : bestBid;
    const o = { id: `sim-${acct.seq++}`, cid: b.client_order_id, ticker: b.ticker, side, action: b.action, count: b.count, filled: 0, status: 'canceled', takerCost: 0, makerCost: 0, takerFee: 0, makerFee: 0, ts: t, limit, post: !!b.post_only };
    const crosses = buy ? px <= limit + 1e-9 : px >= limit - 1e-9;
    if (b.post_only) {
      if (crosses) return [400, { error: { message: 'post only order would cross' } }];
      o.status = 'resting'; acct.orders.set(o.id, o);
      return [201, { order: orderJson(o) }];
    }
    if (crosses) {
      const n = Math.min(b.count, q.size), fee = feeDollars({ price: px, count: n });
      const cost = n * px;
      if (buy && cost + fee > acct.cash + 1e-9) return [400, { error: { message: 'insufficient balance' } }];
      applyFill(o, n, px, fee, true);
      o.status = n === b.count ? 'executed' : 'canceled';
    }
    acct.orders.set(o.id, o);
    return [201, { order: orderJson(o) }];
  }
  /** V2 (single YES-book) request → our internal buy/sell yes/no order, then back into the V2 response shape */
  function placeOrderV2(b, t) {
    acct.orderRequests++;
    const fail = demoExchange.failNextOrder;
    if (fail) {
      demoExchange.failNextOrder = null;
      if (!fail.afterMatch) return [fail.status, { error: { code: 'internal_server_error', message: 'simulated failure before matching' } }];
      placeOrderV2(b, t); // matched…
      return [fail.status, { error: { code: 'internal_server_error', message: 'simulated failure after matching (response lost)' } }]; // …but we never hear about it
    }
    if (!b.ticker || !['bid', 'ask'].includes(b.side) || !(+b.count >= 1) || !(+b.price > 0 && +b.price < 1)) return [400, { error: { message: 'invalid V2 order' } }];
    if (!b.time_in_force || !b.self_trade_prevention_type) return [400, { error: { message: 'time_in_force and self_trade_prevention_type are required' } }];
    const yp = +b.price, n = Math.floor(+b.count);
    const hasYes = (acct.positions.get(`${b.ticker}|yes`) || 0) > 0, hasNo = (acct.positions.get(`${b.ticker}|no`) || 0) > 0;
    let side, action, limit;
    if (b.side === 'bid') { if (b.reduce_only && hasNo) { side = 'no'; action = 'sell'; limit = 1 - yp; } else { side = 'yes'; action = 'buy'; limit = yp; } }
    else if (b.reduce_only && hasYes) { side = 'yes'; action = 'sell'; limit = yp; } else if (b.reduce_only) return [400, { error: { message: 'reduce_only with nothing to reduce' } }]; else { side = 'no'; action = 'buy'; limit = 1 - yp; }
    const [st, body] = placeOrder({ ticker: b.ticker, side, action, count: n, limit, client_order_id: b.client_order_id, post_only: !!b.post_only }, t);
    if (st >= 400) return [st, body];
    const o = body.order, filled = o.fill_count, px = filled ? (+o.taker_fill_cost_dollars + +o.maker_fill_cost_dollars) / filled : null;
    const fee = +o.taker_fees_dollars + +o.maker_fees_dollars;
    const rest = o.status === 'resting' ? n - filled : 0;
    return [201, { order_id: o.order_id, client_order_id: o.client_order_id, fill_count: filled.toFixed(2), remaining_count: rest.toFixed(2), ...(filled ? { average_fill_price: d4(side === 'yes' ? px : 1 - px), average_fee_paid: d4(fee / filled) } : {}), ts_ms: t }];
  }
  function applyFill(o, n, px, fee, taker) {
    const key = `${o.ticker}|${o.side}`, sgn = o.action === 'buy' ? 1 : -1;
    acct.cash += o.action === 'buy' ? -(n * px + fee) : n * px - fee;
    const had = acct.positions.get(key) || 0, c0 = acct.costs.get(key) || 0;
    acct.costs.set(key, o.action === 'buy' ? c0 + n * px + fee : had > 0 ? c0 * Math.max(0, 1 - n / had) : 0);
    acct.positions.set(key, had + sgn * n);
    o.filled += n;
    if (taker) { o.takerCost += n * px; o.takerFee += fee; } else { o.makerCost += n * px; o.makerFee += fee; }
    // the fills ledger: every fill carries BOTH prices (px is the price of the side being traded); outcome_side is the exposure gained (buy yes / sell no → yes)
    const yesP = o.side === 'yes' ? px : 1 - px, outcome = (o.action === 'buy') === (o.side === 'yes') ? 'yes' : 'no';
    acct.fills.push({ fill_id: `fill-${acct.fillSeq++}`, order_id: o.id, ticker: o.ticker, outcome_side: outcome, book_side: outcome === 'yes' ? 'bid' : 'ask', yes_price_dollars: d4(yesP), no_price_dollars: d4(1 - yesP), count_fp: n.toFixed(2), fee_cost: d4(fee), is_taker: !!taker, created_time: new Date(now()).toISOString(), ts: Math.floor(now() / 1000) });
  }
  function refreshOrder(o, t) {
    if (o.status !== 'resting') return;
    const f = findMarket(o.ticker);
    if (!f) return;
    const q = quote(f.mk, f.ev, t);
    if (q.settled || t - o.ts > 5 * MIN) { o.status = 'canceled'; return; }
    const px = o.action === 'buy' ? (o.side === 'yes' ? q.ask : 1 - q.bid) : (o.side === 'yes' ? q.bid : 1 - q.ask);
    const crossed = o.action === 'buy' ? px <= o.limit + 1e-9 : px >= o.limit - 1e-9;
    if (crossed) { applyFill(o, o.count, o.limit, 0, false); o.status = 'executed'; }
  }

  // ------------------------------------------------------------------ data-source simulators
  const cityAt = (lat, lon) => WX.map((k) => [k, CITIES[k]]).sort((a, b) => Math.hypot(a[1].lat - lat, a[1].lon - lon) - Math.hypot(b[1].lat - lat, b[1].lon - lon))[0][0];
  function weatherPlan(cityKey, t) {
    const idx = WX.indexOf(cityKey);
    let n = Math.floor(t / DEMO_SCHEDULE.weather.every);
    while (n % WX.length !== idx) n--;
    const ev = evByIndex('weather', n);
    return { label: ev.truth.label, fcst: ev.truth.fcst };
  }
  function weatherDays(cityKey, t, extra = 0) {
    const city = CITIES[cityKey], plan = weatherPlan(cityKey, t), days = [];
    for (let d = 0; d < 4; d++) {
      const date = ymd(new Date(t + d * DAY), city.tz);
      const max = date === plan.label ? plan.fcst : WX_BASE[cityKey] + 3 * gauss(rngOf(`wxd|${cityKey}|${date}`));
      days.push({ date, max: max + extra });
    }
    if (!days.some((x) => x.date === plan.label)) days.push({ date: plan.label, max: plan.fcst + extra });
    return days.sort((a, b) => a.date.localeCompare(b.date));
  }
  const hourlyTimes = (days) => days.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d.date}T${String(h).padStart(2, '0')}:00`));
  function ensemble(url, t) {
    const u = new URL(url), key = cityAt(+u.searchParams.get('latitude'), +u.searchParams.get('longitude'));
    const model = u.searchParams.get('models') || 'gfs025';
    const days = weatherDays(key, t), times = hourlyTimes(days), hourly = { time: times };
    const off = (hstr(model) % 7) / 10 - 0.3;
    for (let m = 0; m < 16; m++) {
      const adj = 0.9 * gauss(rngOf(`mem|${key}|${model}|${m}|${Math.floor(t / (10 * MIN))}`)) + off;
      hourly[`temperature_2m${m ? '_member' + String(m).padStart(2, '0') : ''}`] = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => +curve(h, d.max + adj).toFixed(1)));
    }
    return { latitude: u.searchParams.get('latitude'), hourly_units: { temperature_2m: '°F' }, hourly };
  }
  /** NBM / HRRR (Open-Meteo forecast API): one deterministic run near the truth with a per-system offset; HRRR stops after 36 h (nulls) */
  function hires(url, t) {
    const u = new URL(url), key = cityAt(+u.searchParams.get('latitude'), +u.searchParams.get('longitude'));
    const model = u.searchParams.get('models') || 'ncep_nbm_conus';
    const days = weatherDays(key, t), times = hourlyTimes(days);
    const off = (hstr(model) % 5) / 10 - 0.2, horizonMs = /hrrr/.test(model) ? 36 * 3600_000 : Infinity;
    const adj = 0.6 * gauss(rngOf(`hires|${key}|${model}|${Math.floor(t / (15 * MIN))}`)) + off;
    const vals = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => +curve(h, d.max + adj).toFixed(1)));
    const tz = CITIES[key].tz, hr = parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date(t)), 10) % 24;
    const nowIdx = Math.max(0, times.indexOf(`${ymd(new Date(t), tz)}T${String(hr).padStart(2, '0')}:00`));
    const lastIdx = Number.isFinite(horizonMs) ? nowIdx + horizonMs / 3600_000 : Infinity;
    return { hourly_units: { temperature_2m: '°F' }, hourly: { time: times, temperature_2m: vals.map((v, i) => (i > lastIdx ? null : v)) } };
  }
  function nwsPoints(url) { const m = /points\/([-\d.]+),([-\d.]+)/.exec(url); return { properties: { forecastHourly: `https://api.weather.gov/gridpoints/SIM/${cityAt(+m[1], +m[2])}/forecast/hourly` } }; }
  function nwsHourly(url, t) {
    const key = /gridpoints\/SIM\/([A-Z]+)\//.exec(url)[1], days = weatherDays(key, t, 0.4);
    const periods = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => ({ startTime: `${d.date}T${String(h).padStart(2, '0')}:00:00-05:00`, temperature: Math.round(curve(h, d.max)), temperatureUnit: 'F' })));
    return { properties: { periods } };
  }
  function previousRuns(url, t) {
    const u = new URL(url), key = cityAt(+u.searchParams.get('latitude'), +u.searchParams.get('longitude')), city = CITIES[key];
    const past = +u.searchParams.get('past_days') || 7, times = [], vals = [];
    for (let d = past; d >= 0; d--) {
      const date = ymd(new Date(t - d * DAY), city.tz), max = d === 0 ? WX_BASE[key] : histWeatherDay(key, date).fcst;
      for (let h = 0; h < 24; h++) { times.push(`${date}T${String(h).padStart(2, '0')}:00`); vals.push(+curve(h, max).toFixed(1)); }
    }
    return { hourly_units: { temperature_2m_previous_day1: '°F' }, hourly: { time: times, temperature_2m_previous_day1: vals } };
  }
  function espn(path, t) {
    if (!/basketball\/nba\/scoreboard/.test(path)) return { events: [] };
    const events = [];
    for (let n = Math.floor((t - 3 * HOUR) / DEMO_SCHEDULE.sports.every); n <= Math.floor(t / DEMO_SCHEDULE.sports.every); n++) {
      const g = game(n);
      if (g.open > t || g.close < t - 3 * HOUR) continue;
      const s = gameState(g, t), comp = (team, ha, score) => ({ homeAway: ha, score: String(score), team: { name: team[1], displayName: `${team[0]} ${team[1]}`, shortDisplayName: team[1], abbreviation: team[2], location: team[0] } });
      const ph = win0(g.odds0);
      events.push({
        id: String(n), date: new Date(g.open).toISOString(),
        status: { type: { state: s.state, completed: s.state === 'post', detail: s.state === 'pre' ? 'Scheduled' : s.state === 'post' ? 'Final' : `Q${s.period}` }, period: s.state === 'pre' ? 0 : s.period, clock: s.clockSec, displayClock: `${Math.floor(s.clockSec / 60)}:${String(Math.floor(s.clockSec % 60)).padStart(2, '0')}` },
        competitions: [{ competitors: [comp(g.home, 'home', s.home), comp(g.away, 'away', s.away)], odds: [{ details: '', homeTeamOdds: { moneyLine: mlFrom(ph), favorite: ph > 0.5 }, awayTeamOdds: { moneyLine: mlFrom(1 - ph), favorite: ph <= 0.5 } }] }],
      });
    }
    return { events };
  }
  function espnTennis(t) {
    const events = [];
    for (let n = Math.floor((t - 2 * HOUR) / DEMO_SCHEDULE.tennis.every); n <= Math.floor(t / DEMO_SCHEDULE.tennis.every); n++) {
      const ev = evByIndex('tennis', n), { A, B, list, aWins } = ev.truth;
      if (ev.open > t || ev.close < t - 2 * HOUR) continue;
      const gp = clamp((t - ev.open) / DEMO_SCHEDULE.tennis.dur, 0, 1), state = gp <= 0.05 ? 'pre' : gp >= 1 ? 'post' : 'in';
      const done = state === 'post' ? list.length : state === 'pre' ? 0 : Math.min(list.length - 1, Math.floor(gp * list.length)), partial = state === 'in' ? clamp((gp * list.length) % 1, 0.15, 0.95) : 0;
      const rowsA = [], rowsB = [];
      for (let k = 0; k < done; k++) { rowsA.push({ value: list[k][0] }); rowsB.push({ value: list[k][1] }); }
      if (state === 'in') { const [ga, gb] = list[done]; rowsA.push({ value: Math.floor(ga * partial) }); rowsB.push({ value: Math.floor(gb * partial) }); }
      const comp = (P, rows, w, id) => ({ id, athlete: { displayName: P[0], shortName: P[0].split(' ').slice(-1)[0] }, curatedRank: { current: P[1] }, linescores: rows, winner: state === 'post' && w });
      events.push({ id: String(n), name: 'Demo Open', date: new Date(ev.open).toISOString(), competitions: [{ id: String(n), date: new Date(ev.open).toISOString(), status: { type: { state, completed: state === 'post', detail: state } }, round: { displayName: 'Round of 16' }, competitors: [comp(A, rowsA, aWins, 'a' + n), comp(B, rowsB, !aWins, 'b' + n)] }] });
    }
    return { events };
  }
  function federalRegister(url, t) {
    const u = new URL(url), gte = u.searchParams.get('conditions[signing_date][gte]'), lte = u.searchParams.get('conditions[signing_date][lte]') || ymd(new Date(t), 'UTC');
    const pub = ymd(new Date(t - FR_LAG_DAYS * DAY), 'UTC'); // signed but not yet published orders are not in the register
    const to = lte < pub ? lte : pub;
    return { results: gte && gte <= to ? frDocs(gte, to).reverse() : [] };
  }
  function snowEnsemble(url, t) {
    const days = []; for (let d = 0; d < 6; d++) days.push(ymd(new Date(t + d * DAY), 'America/New_York'));
    const times = days.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`)), hourly = { time: times };
    for (let m = 0; m < 16; m++) {
      const rm = rngOf(`snowmem|${m}|${Math.floor(t / (30 * MIN))}`);
      hourly[m ? `snowfall_member${String(m).padStart(2, '0')}` : 'snowfall'] = days.flatMap((d) => { const { F } = snowDay(d), tot = F > 0 ? F * Math.exp(0.25 * gauss(rm)) * 2.54 : rm() < 0.05 ? 0.4 : 0; return Array.from({ length: 24 }, (_, h) => (h >= 3 && h < 21 ? +(tot / 18).toFixed(3) : 0)); });
    }
    return { hourly_units: { snowfall: 'cm' }, hourly };
  }
  function coinbase(url, t) {
    const m = /products\/(BTC|ETH)-USD\/(ticker|candles)/.exec(url);
    if (!m) return null;
    if (m[2] === 'ticker') return { price: spot(m[1], t).toFixed(2), time: new Date(t).toISOString() };
    const gran = +(/granularity=(\d+)/.exec(url)?.[1] || 300), rows = [], end = Math.floor(t / (gran * 1000)) * gran;
    for (let i = 0; i < 300; i++) {
      const ts = end - i * gran, o = spot(m[1], ts * 1000), c = spot(m[1], (ts + gran) * 1000 - 1);
      rows.push([ts, Math.min(o, c), Math.max(o, c), o, c, 10]);
    }
    return rows;
  }

  // ------------------------------------------------------------------ HTTP router
  function kalshi(method, path, qs, bodyText, t) {
    const p = path.replace(/^.*\/trade-api\/v2/, '');
    const q = Object.fromEntries(qs.entries());
    let m;
    if (method === 'GET' && p === '/markets') {
      if (q.tickers) {
        const out = [];
        for (const tk of q.tickers.split(',')) { const f = findMarket(tk) || null; if (f) out.push(rawMarket(f.mk, f.ev, t)); }
        return [200, { markets: out, cursor: '' }];
      }
      if (q.status === 'settled' && q.series_ticker) return [200, { markets: histMarkets(q.series_ticker).map(rawHist), cursor: '' }];
      if (q.status === 'settled') { // the whole exchange, by settlement time (what the deep scan lists)
        const lo = (+q.min_settled_ts || 0) * 1000, hi = q.max_settled_ts ? +q.max_settled_ts * 1000 : Infinity;
        const all = HIST_SERIES.flatMap((sr) => histMarkets(sr).map(rawHist)).filter((x) => { const ts = Date.parse(x.close_time); return ts >= lo && ts <= hi; });
        return [200, { markets: all.slice(0, +q.limit || 1000), cursor: '' }];
      }
      // GET /markets?series_ticker=X&status=open — every open market of one series (what the scanner uses to reach the model-backed series by name)
      if (q.series_ticker && q.status === 'open') {
        const list = [];
        for (const ev of activeEvents(t, t, t + 14 * 24 * HOUR)) if (ev.series === q.series_ticker) for (const mk of ev.markets) list.push(rawMarket(mk, ev, t));
        return [200, { markets: list, cursor: '' }];
      }
      const from = q.min_close_ts ? +q.min_close_ts * 1000 : t, to = q.max_close_ts ? +q.max_close_ts * 1000 : t + 24 * HOUR;
      const list = [];
      for (const ev of activeEvents(t, from, to)) for (const mk of ev.markets) list.push(rawMarket(mk, ev, t));
      return [200, { markets: list, cursor: '' }];
    }
    if (method === 'GET' && p === '/markets/candlesticks') {
      const markets = String(q.market_tickers || '').split(',').slice(0, 100).map((tk) => {
        let h = hist.byTicker.get(tk);
        if (!h) { histMarkets(tk.split('-')[0]); h = hist.byTicker.get(tk); }
        return { market_ticker: tk, candlesticks: h ? histCandles(h, +q.start_ts, +q.end_ts) : [] };
      });
      return [200, { markets }];
    }
    if (method === 'GET' && (m = /^\/events\/([^/]+)$/.exec(p))) {
      const tk = decodeURIComponent(m[1]);
      for (const ev of activeEvents(t, t - 7 * DAY, t + 14 * 24 * HOUR)) if (ev.markets.some((mk) => mk.ticker.startsWith(tk + '-'))) return [200, { event: { event_ticker: tk, title: ev.markets[0].title || ev.title || tk, sub_title: ev.subTitle || '' } }];
      return [200, { event: { event_ticker: tk, title: tk + ' (demo event)', sub_title: '' } }];
    }
    if (method === 'GET' && (m = /^\/series\/([^/]+)\/markets\/([^/]+)\/candlesticks$/.exec(p))) {
      const h = hist.byTicker.get(decodeURIComponent(m[2])) || (histMarkets(decodeURIComponent(m[1])), hist.byTicker.get(decodeURIComponent(m[2])));
      return [200, { candlesticks: h ? histCandles(h, +q.start_ts, +q.end_ts) : [] }];
    }
    if (method === 'GET' && /^\/historical\/markets/.test(p)) return [200, { markets: [], candlesticks: [], cursor: '' }];
    if (method === 'GET' && p === '/series') { // the bulk series list (optionally one category), as Kalshi returns it
      const catOf = (sr) => (/^KX(HIGH|LOW)/.test(sr) || /SNOW/.test(sr) ? 'Climate and Weather' : /^KX(BTC|ETH)/.test(sr) ? 'Crypto' : /NBA|NFL|ATP/.test(sr) ? 'Sports' : sr === 'KXCPI' ? 'Economics' : 'Politics');
      const all = [...new Set([...HIST_SERIES, ...Object.keys(NEW_SERIES)])].map((sr) => ({ ticker: sr, fee_type: 'quadratic', fee_multiplier: 1, category: catOf(sr), title: sr + ' (demo)' }));
      return [200, { series: q.category ? all.filter((x) => x.category === q.category) : all }];
    }
    if (method === 'GET' && (m = /^\/series\/([^/]+)$/.exec(p))) return [200, { series: { ticker: m[1], fee_type: 'quadratic', fee_multiplier: 1, category: 'Simulated', title: m[1] + ' (demo)' } }];
    if (method === 'GET' && (m = /^\/markets\/([^/]+)\/orderbook$/.exec(p))) {
      const f = findMarket(decodeURIComponent(m[1]));
      if (!f) return [404, { error: { message: 'market not found' } }];
      const x = quote(f.mk, f.ev, t), yes = [], no = [];
      for (let i = 0; i < 3; i++) { yes.push([d4(x.bid - 0.01 * i), String(x.size + 80 * i)]); no.push([d4(1 - x.ask - 0.01 * i), String(x.size + 80 * i)]); }
      return [200, { orderbook_fp: { yes_dollars: yes.filter((r) => +r[0] > 0), no_dollars: no.filter((r) => +r[0] > 0) } }];
    }
    if (method === 'GET' && p === '/historical/cutoff') return [200, { market_settled_ts: new Date(t - 90 * DAY).toISOString() }];
    if (method === 'GET' && p === '/portfolio/balance') return [200, { balance: Math.round(acct.cash * 100), balance_dollars: d4(acct.cash), portfolio_value: 0 }];
    if (method === 'GET' && p === '/exchange/status') return [200, { exchange_active: demoExchange.active, trading_active: demoExchange.trading }];
    if (method === 'GET' && p === '/portfolio/positions') return [200, { market_positions: [...acct.positions].filter(([, v]) => v > 0).map(([k, v]) => { const [tk, sd] = k.split('|'); return { ticker: tk, position_fp: ((sd === 'no' ? -1 : 1) * v).toFixed(2), market_exposure_dollars: d4(acct.costs.get(k) || 0), total_traded_dollars: d4(acct.costs.get(k) || 0), fees_paid_dollars: '0.0000', realized_pnl_dollars: '0.0000' }; }), event_positions: [], cursor: '' }];
    if (method === 'GET' && p === '/portfolio/fills') return [200, { fills: acct.fills.filter((f) => (!q.order_id || f.order_id === q.order_id) && (!q.ticker || q.ticker.split(',').includes(f.ticker))), cursor: '' }];
    if (method === 'GET' && p === '/portfolio/deposits') return [200, { deposits: acct.deposits, cursor: '' }];
    if (method === 'GET' && p === '/portfolio/withdrawals') return [200, { withdrawals: acct.withdrawals, cursor: '' }];
    if (method === 'GET' && p === '/portfolio/orders') return [200, { orders: [...acct.orders.values()].filter((o) => o.status === 'resting').map(orderJson), cursor: '' }];
    if (method === 'GET' && (m = /^\/portfolio\/orders\/([^/]+)$/.exec(p))) {
      const o = acct.orders.get(decodeURIComponent(m[1]));
      if (!o) return [404, { error: { message: 'order not found' } }];
      refreshOrder(o, t);
      return [200, { order: orderJson(o) }];
    }
    if (method === 'POST' && p === '/portfolio/events/orders') return placeOrderV2(JSON.parse(bodyText || '{}'), t);
    if (method === 'DELETE' && (m = /^\/portfolio\/events\/orders\/([^/]+)$/.exec(p))) {
      const o = acct.orders.get(decodeURIComponent(m[1]));
      if (!o) return [404, { error: { message: 'order not found' } }];
      const left = o.status === 'resting' ? o.count - o.filled : 0;
      o.status = 'canceled';
      return [200, { order_id: o.id, client_order_id: o.cid, reduced_by: left.toFixed(2), ts_ms: t }];
    }
    if (method === 'POST' && p === '/portfolio/orders') return placeOrder(JSON.parse(bodyText || '{}'), t);
    if (method === 'DELETE' && (m = /^\/portfolio\/orders\/([^/]+)$/.exec(p))) {
      const o = acct.orders.get(decodeURIComponent(m[1]));
      if (o) o.status = 'canceled';
      return [200, { order: o ? orderJson(o) : null }];
    }
    return [404, { error: { message: `demo exchange: no route for ${method} ${p}` } }];
  }

  function route(url, init = {}) {
    const t = now(), u = new URL(url), method = (init.method || 'GET').toUpperCase();
    if (/\/trade-api\/v2\//.test(u.pathname)) return kalshi(method, u.pathname, u.searchParams, init.body, t);
    if (u.host.startsWith('ensemble-api.open-meteo')) return [200, /snowfall/.test(u.searchParams.get('hourly') || '') ? snowEnsemble(url, t) : ensemble(url, t)];
    if (u.host === 'www.federalregister.gov') return [200, federalRegister(url, t)];
    if (u.host.startsWith('previous-runs-api.open-meteo')) return [200, previousRuns(url, t)];
    if (u.host === 'api.weather.gov') {
      if (/\/points\//.test(u.pathname)) return [200, nwsPoints(url)];
      if (/forecast\/hourly/.test(u.pathname)) return [200, nwsHourly(url, t)];
      if (/observations/.test(u.pathname)) return [200, { features: [] }];
    }
    if (u.host === 'site.api.espn.com') return [200, /tennis\/atp\/scoreboard/.test(u.pathname) ? espnTennis(t) : espn(u.pathname, t)];
    if (u.host === 'www.deribit.com') { // simulated DVOL = the simulated true vol, in percent (what the real index publishes)
      const cur = u.searchParams.get('currency'), c = COINS[cur];
      if (!c) return [400, { error: 'unknown currency' }];
      return [200, { result: { data: [[t - 3600_000, 0, 0, 0, c.vol * 100]], continuation: null } }];
    }
    if (u.host === 'api.exchange.coinbase.com') { const r = coinbase(url, t); return r ? [200, r] : [404, { message: 'unknown product' }]; }
    if (u.host === 'api.open-meteo.com' && u.pathname === '/v1/forecast') return [200, hires(url, t)];
    // the other BRTI constituent venues quote the same simulated index price to within a basis point
    if (u.host === 'api.kraken.com' && /Ticker/.test(u.pathname)) { const pair = u.searchParams.get('pair') || '', c = pair === 'XBTUSD' ? 'BTC' : pair.replace(/USD$/, ''); if (!COINS[c]) return [200, { error: ['EQuery:Unknown asset pair'] }]; return [200, { error: [], result: { [pair]: { c: [(spot(c, t) * (1 + 0.00003)).toFixed(2), '0.1'] } } }]; }
    if (u.host === 'www.bitstamp.net') { const c = /ticker\/([a-z]+)usd/.exec(u.pathname)?.[1]?.toUpperCase(); if (!COINS[c]) return [404, {}]; return [200, { last: (spot(c, t) * (1 - 0.00003)).toFixed(2), timestamp: String(Math.floor(t / 1000)) }]; }
    if (u.host === 'api.gemini.com') { const c = /pubticker\/([a-z]+)usd/.exec(u.pathname)?.[1]?.toUpperCase(); if (!COINS[c]) return [400, {}]; return [200, { last: (spot(c, t) * (1 + 0.00001)).toFixed(2), volume: { timestamp: t } }]; }
    if (u.host === 'api.crypto.com') { const c = /([A-Z]+)_USD/.exec(u.searchParams.get('instrument_name') || '')?.[1]; if (!COINS[c]) return [400, { code: 40004 }]; const p = spot(c, t) * (1 + 0.00005); return [200, { code: 0, result: { data: [{ i: `${c}_USD`, a: p.toFixed(2), b: (p - 0.5).toFixed(2), k: (p + 0.5).toFixed(2), t }] } }]; }
    if (u.host === 'api.exchange.bullish.com') { const c = /markets\/([A-Z]+?)USDC?\/tick/.exec(u.pathname)?.[1]; if (!COINS[c]) return [404, { message: 'market not found' }]; const p = spot(c, t) * (1 - 0.00005); return [200, { last: p.toFixed(4), bestBid: (p - 0.5).toFixed(4), bestAsk: (p + 0.5).toFixed(4), createdAtTimestamp: String(t) }]; }
    return [404, { message: 'demo world: host not simulated: ' + u.host }];
  }

  const fetchImpl = async (url, init) => {
    let status, body;
    try { [status, body] = route(String(url), init); } catch (e) { status = 500; body = { error: { message: 'demo world error: ' + (e.message || e) } }; }
    const text = JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
  };

  return {
    fetchImpl, seed, schedule: DEMO_SCHEDULE,
    account: acct, exchange: demoExchange,
    /** move money in or out of the simulated account the way a real deposit / withdrawal would show up */
    deposit: (usd) => cashMove('deposit', usd), withdraw: (usd) => cashMove('withdrawal', usd),
    /** every simulated event open right now (for tests / the UI) */
    events: (t = now()) => activeEvents(t),
    /** look a simulated market up by ticker (settled or open) */
    market: (ticker) => findMarket(ticker),
    hasHistory: (series) => HIST_SERIES.includes(series),
    historySeries: HIST_SERIES,
  };
}

/** settings overrides that make the engine feel lively against the simulated exchange */
/** settings the simulated exchange needs regardless of what was saved (its fixed scan pace and weather systems) */
const DEMO_FIXED = ['env', 'mode', 'liveArmed', 'keyId', 'rememberKey', 'proxy', 'scan', 'weather'];
/** demo settings with the owner's saved choices (bankroll, style, risk, models, auto-trade …) laid back on top, so they survive a refresh */
export function mergeDemoSettings(base, saved) {
  const s = demoSettings(base);
  if (!saved) return s;
  for (const k of Object.keys(saved)) if (!DEMO_FIXED.includes(k) && k in s) s[k] = structuredClone(saved[k]);
  s.liveArmed = false;
  return s;
}
export function demoSettings(base) {
  const s = structuredClone(base);
  s.env = 'demo';
  s.mode = 'paper';
  s.liveArmed = false;
  s.autoTrade = false;
  s.keyId = '';
  s.rememberKey = false;
  s.proxy = '';
  s.paperBankroll = 1000;
  s.scan = { ...s.scan, horizonHours: 2, fullEverySec: 20, hotEverySec: 6, maxPages: 2 };
  s.models = { ...s.models };
  // the simulated exchange only models these three systems, and its simulated forecasts are ~30% more accurate than the textbook prior curve assumes
  s.weather = { ...s.weather, ensembleModels: ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps'], sigmaByLeadDays: s.weather.sigmaByLeadDays.map((x) => +(x * 0.7).toFixed(2)) };
  return s;
}
