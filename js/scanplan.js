// scanplan.js — which Kalshi series must be asked for BY NAME on every full scan.
//
// Why this exists: the general scan reads a fixed number of pages (1,000 markets each) of "everything that closes in the next N hours".
// On a busy sports day Kalshi lists far more than that (every player prop and exact-total bracket), so the pages fill up with sports
// props and the series the bot has a real model for — daily temperature highs/lows, rain, snow, crypto ranges, index levels, league
// game winners — never reach the models at all. The symptom is a Markets page with "Weather 0" and weather data feeds that say
// "not called yet". The fix is to ask for those series directly (GET /markets?series_ticker=…&status=open), which needs a list of which
// series they are. That list comes from Kalshi's own series list (GET /series) filtered through the same classifier the scanner uses.
// Pure: no network, no clock.

import { classify } from './classify.js';

/** families that have a dedicated quantitative model — their series are always fetched by name */
export const PRIORITY_FAMILIES = ['weather', 'rain', 'snow', 'crypto', 'finance', 'sports'];
const RANK = Object.fromEntries(PRIORITY_FAMILIES.map((f, i) => [f, i]));

/** Kalshi categories to ask GET /series about when the unfiltered series list is not available */
export const PRIORITY_CATEGORIES = ['Climate and Weather', 'Crypto', 'Financials', 'Sports'];

/** used only when Kalshi's series list could not be read at all, so the bot still looks at the most important series */
export const SEED_PRIORITY_SERIES = [
  'KXHIGHNY', 'KXHIGHCHI', 'KXHIGHMIA', 'KXHIGHAUS', 'KXHIGHLAX', 'KXHIGHDEN', 'KXHIGHPHIL',
  // v6.10: the rest of the validated overnight universe (24 daily-high series) and the single any-rain series
  'KXHIGHTATL', 'KXHIGHTBOS', 'KXHIGHTDAL', 'KXHIGHTDC', 'KXHIGHTEWR', 'KXHIGHTHOU', 'KXHIGHTLV', 'KXHIGHTMIN', 'KXHIGHTNOLA', 'KXHIGHTOKC', 'KXHIGHTPHX', 'KXHIGHTSAN', 'KXHIGHTSATX', 'KXHIGHTSDF', 'KXHIGHTSEA', 'KXHIGHTSFO', 'KXHIGHTTTN', 'KXRAIN',
  'KXLOWNY', 'KXLOWCHI', 'KXLOWMIA', 'KXLOWAUS', 'KXLOWLAX', 'KXLOWDEN', 'KXLOWPHIL',
  'KXBTCD', 'KXBTC', 'KXETHD', 'KXETH', 'KXSOLD', 'KXXRPD', 'KXDOGED',
  'KXINXU', 'KXINX', 'KXNASDAQ100U', 'KXNASDAQ100',
  'KXNBAGAME', 'KXNFLGAME', 'KXNHLGAME', 'KXNCAAMBGAME', 'KXNCAAFGAME',
];

/**
 * The series to fetch by name, most important first (temperature, rain, snow, crypto, indices, sports), at most `max`.
 * `meta`: Map of series ticker → series record ({ category, … }), as the engine keeps it. `extra`: series tickers to add regardless.
 */
export function prioritySeries(meta, { max = 160, extra = [] } = {}) {
  const found = new Map();
  const consider = (series, m) => {
    const sr = String(series || '').toUpperCase();
    if (!sr || found.has(sr)) return;
    const fam = classify({ series: sr, title: '', yesSub: '' }, m || null).family;
    if (fam in RANK) found.set(sr, fam);
  };
  for (const [sr, m] of meta || []) consider(sr, m);
  for (const sr of extra) consider(sr, meta?.get?.(sr));
  // dedicated temperature / rain / snow series come first, then crypto, indices, sports; ties by name so the order is stable
  return [...found.entries()].sort((a, b) => RANK[a[1]] - RANK[b[1]] || (a[0] < b[0] ? -1 : 1)).map(([sr]) => sr).slice(0, max);
}

/**
 * Does the series list already hold a temperature series? Those are the series the general sweep misses first, so their absence means Kalshi's
 * series list could not be read (or the sweep never reached them) and the per-category request / seed list is used instead.
 */
export function hasPriorityMeta(meta) {
  for (const [sr, m] of meta || []) if (classify({ series: String(sr).toUpperCase(), title: '', yesSub: '' }, m || null).family === 'weather') return true;
  return false;
}
