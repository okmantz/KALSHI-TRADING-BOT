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

/**
 * Kalshi's own series category (GET /series) → this app's category + model family. Kalshi tags every series, so this is far more
 * accurate than guessing from the ticker. Categories without a dedicated quantitative model use the cross-venue event model
 * (models/events.js) plus the price-pattern rules mined from Kalshi's own settled history (models/calibration.js).
 */
export const KALSHI_CATEGORY = {
  'elections': ['Elections', 'elections'],
  'politics': ['Politics', 'politics'],
  'economics': ['Economics', 'economics'],
  'entertainment': ['Culture', 'culture'], 'social': ['Culture', 'culture'], 'mentions': ['Culture', 'culture'], 'culture': ['Culture', 'culture'], 'music': ['Culture', 'culture'], 'media': ['Culture', 'culture'],
  'science and technology': ['Tech & Science', 'techsci'], 'science & technology': ['Tech & Science', 'techsci'], 'companies': ['Tech & Science', 'techsci'], 'technology': ['Tech & Science', 'techsci'], 'science': ['Tech & Science', 'techsci'], 'ai': ['Tech & Science', 'techsci'],
  'world': ['World', 'world'], 'health': ['World', 'world'], 'transportation': ['World', 'world'],
  'financials': ['Financials', 'other'], 'crypto': ['Crypto', 'other'], 'sports': ['Sports', 'other'], 'climate and weather': ['Weather', 'other'],
};
/** every category the scanner can put a market in, in display order */
export const CATEGORIES = ['Weather', 'Crypto', 'Financials', 'Sports', 'Elections', 'Politics', 'Economics', 'Culture', 'Tech & Science', 'World', 'Other'];

const ELECTION_WORDS = /\b(win|wins|winner|elected|election|primary|runoff|nominee|nomination|electoral|ballot|caucus|seats?|majority|mayor(al)?|governor(ship)?|senate race|house race)\b/;

/** m: normalised market. meta (optional): the series record from Kalshi ({ category }) */
export function classify(m, meta = null) {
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
  if ((g = assetForSeries(s))) return { family: 'finance', category: 'Financials', asset: g };
  // Kalshi's own category for the series, when we have it
  const kc = KALSHI_CATEGORY[String(meta?.category || '').trim().toLowerCase()];
  if (kc) {
    let [category, family] = kc;
    if (family === 'politics' && ELECTION_WORDS.test(t)) { category = 'Elections'; family = 'elections'; }
    return { family, category, kalshiCategory: meta.category };
  }
  // fall back on the ticker and the title
  if (/^KX(CPI|PAYROLL|FED|GDP|UNRATE|JOBS|INFL|RATE|FOMC|PCE|JOBLESS|ISM|PPI|RETAIL|HOUSING|MORTGAGE|RECESS|TARIFF)/.test(s) || /\b(cpi|inflation|unemployment|fed funds|gdp|payrolls|jobless claims|interest rates?|recession|tariffs?|pce)\b/.test(t)) return { family: 'economics', category: 'Economics' };
  if (/^KX(INX|NASDAQ|DOW|SPX|OIL|GOLD|WTI)/.test(s)) return { family: 'other', category: 'Financials' };
  if (/^KX(PRES|SENATE|HOUSE|GOV|ELECT|MAYOR|PRIMARY)/.test(s) || (/\b(president(ial)?|senate|congress(ional)?|governor|mayor|parliament|prime minister)\b/.test(t) && ELECTION_WORDS.test(t))) return { family: 'elections', category: 'Elections' };
  if (/^KX(TRUMP|BIDEN|POL|EO|APPROVAL|BILL|SHUTDOWN|CONGRESS|SCOTUS|CABINET)/.test(s) || /\b(president|senate|congress|executive orders?|approval rating|bill|shutdown|veto|confirmed|supreme court|cabinet|impeach(ed|ment)?)\b/.test(t)) return { family: 'politics', category: 'Politics' };
  if (/^KX(NBA|NFL|NHL|MLB|NCAA|EPL|MLS|UFC|PGA|TENNIS|F1|WNBA)/.test(s)) return { family: 'other', category: 'Sports' };
  if (/^KX(OSCAR|GRAMMY|EMMY|GOLDENGLOBE|BILLBOARD|SPOTIFY|NETFLIX|BOXOFFICE|MOVIE|ALBUM|SONG|TIKTOK|YOUTUBE|MENTION|TWEET|SNL|TOPMODEL|BACHELOR)/.test(s) || /\b(oscars?|grammys?|emmys?|box office|billboard|spotify|netflix|album|song|movie|film|tv show|celebrity|rotten tomatoes|say|mention|tweet|post on x)\b/.test(t)) return { family: 'culture', category: 'Culture' };
  if (/^KX(AI|OPENAI|GPT|APPLE|TESLA|SPACEX|NASA|LAUNCH|IPO|NVIDIA|GOOGLE|META|MSFT|STARSHIP|TECH)/.test(s) || /\b(ai model|openai|chatgpt|gpt-?\d|gemini|claude|apple|iphone|tesla|spacex|starship|nasa|rocket|launch|ipo|nvidia|quantum|robotaxi|app store|chip)\b/.test(t)) return { family: 'techsci', category: 'Tech & Science' };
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
