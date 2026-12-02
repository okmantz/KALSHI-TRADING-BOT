// classify.js — turns a raw normalised market into a model family + strike semantics.
// This is the "universal scanner" front-end: unknown market types fall into the generic
// 'other' family where only data-driven (calibration lab) and structural (arbitrage) logic applies.

import { assetForSeries } from './models/finance.js';

const LEAGUES = {
  NBA: { path: 'basketball/nba', kind: 'margin', sigmaMin: 1.73, T: 48, home: 2.5, unit: 'min', periods: 4, plen: 12 },
  WNBA: { path: 'basketball/wnba', kind: 'margin', sigmaMin: 1.82, T: 40, home: 2.0, unit: 'min', periods: 4, plen: 10 },
  NCAAMB: { path: 'basketball/mens-college-basketball', kind: 'margin', sigmaMin: 1.74, T: 40, home: 3.5, unit: 'min', periods: 2, plen: 20, q: 'groups=50&limit=400' },
  NCAAB: { path: 'basketball/mens-college-basketball', kind: 'margin', sigmaMin: 1.74, T: 40, home: 3.5, unit: 'min', periods: 2, plen: 20, q: 'groups=50&limit=400' },
  NFL: { path: 'football/nfl', kind: 'margin', sigmaMin: 1.743, T: 60, home: 2.0, unit: 'min', periods: 4, plen: 15 },
  NCAAF: { path: 'football/college-football', kind: 'margin', sigmaMin: 2.07, T: 60, home: 2.5, unit: 'min', periods: 4, plen: 15, q: 'groups=80&limit=400' },
  NHL: { path: 'hockey/nhl', kind: 'margin', sigmaMin: 0.297, T: 60, home: 0.15, unit: 'min', periods: 3, plen: 20 },
  MLB: { path: 'baseball/mlb', kind: 'baseball', sigmaInn: 1.55, T: 9, home: 0.25 },
  EPL: { path: 'soccer/eng.1', kind: 'soccer' },
  MLS: { path: 'soccer/usa.1', kind: 'soccer' },
  UCL: { path: 'soccer/uefa.champions', kind: 'soccer' },
  LALIGA: { path: 'soccer/esp.1', kind: 'soccer' },
  BUNDESLIGA: { path: 'soccer/ger.1', kind: 'soccer' },
  SERIEA: { path: 'soccer/ita.1', kind: 'soccer' },
  LIGUE1: { path: 'soccer/fra.1', kind: 'soccer' },
};
export { LEAGUES };

const COIN_RE = /^KX(BTC|ETH|SOL|XRP|DOGE|ADA|LINK|AVAX|LTC|DOT)(D|U|H|15M|)$/;

export function classify(m) {
  const s = (m.series || '').toUpperCase();
  const t = `${m.title} ${m.yesSub}`.toLowerCase();
  let g;
  if (/^KX[A-Z]*SNOW/.test(s)) return { family: 'snow', category: 'Weather', snowKind: /SNOWM|MONTH/.test(s) || /\bmonth(ly)?\b/.test(t) ? 'monthly' : 'daily' };
  if (/^KX(HIGH|LOW)/.test(s)) return { family: 'weather', category: 'Weather', dir: /^KXLOW/.test(s) ? 'low' : 'high' };
  if (/^KXRAIN[A-Z]+$/.test(s) && !/^KXRAINM/.test(s)) return { family: 'rain', category: 'Weather', rainKind: 'daily' };
  if (/^KXATP/.test(s) || /^KXWTA/.test(s)) return { family: 'sports', category: 'Sports', league: s.startsWith('KXWTA') ? 'WTA' : 'ATP', market: 'winner' };
  if (/^KX(LOL|CS2|CSGO|VALORANT|DOTA2?|ESPORT|R6|OVERWATCH|COD)/.test(s)) return { family: 'sports', category: 'Sports', league: 'ESPORTS', market: 'winner' };
  if ((g = COIN_RE.exec(s))) return { family: 'crypto', category: 'Crypto', coin: g[1] };
  if ((g = /^KX([A-Z0-9]+?)(GAME|SPREAD|WINNER)$/.exec(s)) && LEAGUES[g[1]]) return { family: 'sports', category: 'Sports', league: g[1], market: g[2] === 'SPREAD' ? 'spread' : 'winner' };
  if (/^KX(CPI|PAYROLL|FED|GDP|UNRATE|JOBS|INFL|RATE|FOMC|PCE)/.test(s) || /\b(cpi|inflation|unemployment|fed funds|gdp|payrolls)\b/.test(t)) return { family: 'other', category: 'Economics' };
  if ((g = assetForSeries(s))) return { family: 'finance', category: 'Financials', asset: g };
  if (/^KX(INX|NASDAQ|DOW|SPX|OIL|GOLD|WTI)/.test(s)) return { family: 'other', category: 'Financials' };
  if (/^KX(PRES|SENATE|HOUSE|GOV|ELECT|TRUMP|BIDEN|POL|EO|APPROVAL|BILL|SHUTDOWN|CONGRESS)/.test(s) || /\b(president|senate|election|congress|governor|executive orders?|approval rating|bill|shutdown|veto|nominee|confirmed)\b/.test(t)) return { family: 'other', category: 'Politics' };
  if (/^KX(NBA|NFL|NHL|MLB|NCAA|EPL|MLS|UFC|PGA|TENNIS|F1|WNBA)/.test(s)) return { family: 'other', category: 'Sports' };
  return { family: 'other', category: 'Other' };
}

/**
 * Integer-valued underlying (temperatures): convert Kalshi strike semantics to an inclusive integer range [kLo, kHi].
 * greater: x > floor  | greater_or_equal: x >= floor | less: x < cap | less_or_equal: x <= cap | between: floor <= x <= cap
 */
export function strikeToIntRange(m) {
  const { strikeType: st, floor: f, cap: c } = m;
  const FLO = f === null ? null : f, CAP = c === null ? null : c;
  switch (st) {
    case 'greater': return FLO === null ? null : [Math.floor(FLO) + 1, Infinity];
    case 'greater_or_equal': return FLO === null ? null : [Math.ceil(FLO), Infinity];
    case 'less': return CAP === null ? null : [-Infinity, Math.ceil(CAP) - 1];
    case 'less_or_equal': return CAP === null ? null : [-Infinity, Math.floor(CAP)];
    case 'between': return FLO === null || CAP === null ? null : [Math.ceil(FLO), Math.floor(CAP)];
    default: return null;
  }
}

/** Continuous underlying (prices): [lo, hi) bounds in natural units */
export function strikeToRange(m) {
  const { strikeType: st, floor: f, cap: c } = m;
  switch (st) {
    case 'greater': case 'greater_or_equal': return f === null ? null : [f, Infinity];
    case 'less': case 'less_or_equal': return c === null ? null : [-Infinity, c];
    case 'between': return f === null || c === null ? null : [f, c];
    default: return null;
  }
}
