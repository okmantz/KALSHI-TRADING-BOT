// config.js — defaults + settings persistence.
// Everything that can change risk lives here so the UI, engine, CLI and tests all share it.

import { TICKFLOOR } from './tickfloor.js';

/** bump when a default changes in a way saved settings must follow (see migrateSettings) */
export const SETTINGS_VERSION = 10;

export const DEFAULTS = {
  version: SETTINGS_VERSION,
  env: 'prod', // prod | prod_legacy | demo | demo_legacy
  proxy: '', // optional CORS proxy (see worker/cors-proxy.js)
  keyId: '',
  rememberKey: false, // store the private key in localStorage (off by default)
  style: 'balanced', // safe | balanced | active — one-tap trading style (see PRESETS)
  mode: 'paper', // paper | live
  liveArmed: false, // must be explicitly armed every session
  autoTrade: false,
  paperBankroll: 1000,

  // Small-account Turbo: with a small balance the normal percentage caps round down to one contract per bet and growth
  // crawls. While it is on, sizing/loss limits are widened (never tightened) per trading style — see GROWTH below.
  //   mode: 'auto' = on while equity <= threshold (tapering off over the next `taper` share above it) | 'always' | 'off'
  growth: { mode: 'auto', threshold: 100, taper: 0.25 },

  scan: {
    maxPages: 6, // pages of 1000 open markets per full scan (the general sweep; model-backed series are also fetched by name — see prioritySeries)
    horizonHours: 72, // only consider markets closing within this window
    // Ask for the series that have a dedicated model (temperature, rain, snow, crypto, indices, league games) by name on every full scan, so a flood of
    // sports props in the general pages can never push them out. priorityMax = most series per scan, priorityPages = pages (of 1000) per series.
    prioritySeries: true, priorityMax: 160, priorityPages: 2,
    fullEverySec: 150,
    hotEverySec: 20,
    maxSpread: 0.10,
    minAskSize: 5,
    includeCombos: false,
    // Elections, politics, economics, culture, tech & science and world questions usually close weeks out. They are scanned up to this
    // many days ahead as well (liquid ones only: ≥ longMinVolume contracts traded in the last 24 h). 0 = off.
    longHorizonDays: 45, longMaxPages: 3, longMinVolume: 200,
  },

  edge: {
    minEdge: 0.04, // required conservative net EV per contract (dollars)
    zConf: 1.28, // one-sided 90% lower confidence bound on probability
    priorStrength: 30, // Bayesian pseudo-count given to the market price
    minPrice: 0.04, // never buy contracts costing less than this
    maxPrice: 0.96,
    requireGate: true, // live orders only for model families that passed the statistical gate
    minWinProb: 0.60, // only take bets the model says win at least this often — the main lever for a high win rate
    maxDisagree: 0.30, // a model may not claim to know more than this many points better than the market price (unproven families)
    maxDisagreeProven: 0.45, // …and this many once the family has passed the statistical gate. Huge claimed edges are usually model error, not alpha.
    // "Learn with small real bets": in Live, a strategy that has not passed the gate yet may still place REAL orders — but only bets that clear
    // the full conservative edge above, each capped at risk.probationMaxUsd, at most risk.probationMaxOpen at a time. Off = unproven strategies paper-trade only.
    probationLive: true,
    // Exploration: a bet that clears every rule EXCEPT the full edge bar, but still has a positive conservative edge after fees (≥ exploreMinEdge), may be
    // placed as a tiny bet (≤ exploreUsd) so the bot gathers real fills and settled results fast instead of waiting for a perfect setup. Hard budget:
    // exploreMaxOpen at a time and exploreDailyUsd a day; a strategy whose exploration bets lose clearly is dropped from exploring (see Engine.exploreBets).
    explore: true, exploreMinEdge: 0.01, exploreUsd: 1.5, exploreMaxOpen: 12, exploreDailyUsd: 15, exploreDailyPct: 0.16,
    // Probe z: exploration bets are judged with a LOOSER confidence margin than full-size bets (0.5 standard errors instead of zConf), because
    // they are tiny and exist to find out. Starter bets: until the bot has this many SETTLED trades of its own, it may place a few tiny bets whose
    // estimated edge after fees is no worse than starterMinEdge (a cent or so of expected cost each) so that real results start arriving within
    // hours instead of never. They stop by themselves once the record exists. starterBets: 0 switches them off.
    probeZ: 0.5, probeMinTable: 150, starterBets: 30, starterMinEdge: 0,
    // Activity floor (v6.4): on real Kalshi, crossing the spread and paying the fee costs about 2–3¢ a contract on a liquid market, so a market that merely
    // matches its price can never meet the starter bar (≥ -1¢) and the bot sat idle for days. The floor keeps the bot trading: it spreads `floorPerDay`
    // small bets (≤ floorUsd each) across the UTC day, only on markets the models can price, with a win chance above minWinProb, a tight spread
    // (≤ floorMaxSpread) and an estimated cost no worse than floorMaxCost per contract. HARD CAP: the estimated expected cost of the day's floor bets
    // never exceeds min(floorDailyCostUsd, floorDailyCostPct × equity). It is the price of staying active, not a source of profit — switch it off
    // (floor: false) to trade only when a real edge exists. Bets are tagged 'activity' everywhere.
    floor: true, floorPerDay: 10, floorMaxOpen: 10, floorUsd: 1.5, floorMaxCost: 0, floorMaxSpread: 0.03, floorDailyCostUsd: 1.25, floorDailyCostPct: 0.025,
  },

  // Realised-edge feedback (see js/realism.js). The bot compares what its settled trades actually earned with what the model
  // said they would, shrinks every bet by that ratio, and stands a model family down when its results are significantly worse
  // than it predicted. This applies in every trading style and with Turbo on or off.
  realism: {
    enabled: true,
    prior: 0.9, // before any evidence, assume 90% of the claimed edge is real (on top of learn.js trust); Kelly is computed on the shrunk edge
    priorN: 30, // …worth this many trades of evidence
    expRoi: 0.10, // typical expected return per $ staked (scales the prior)
    cap: 1.1, // never size up by more than this on a lucky run
    floor: 0.0,
    window: 40, // most recent settled trades per family that count
    breakerZ: -1.75, // z-score of (actual − predicted) profit at which a family that is also losing money is stood down
    breakerMin: 12, // …but only once it has this many settled trades
    pauseHours: 4, // how long a stood-down family sits out (then restarts at half size on a clean slate)
  },

  learn: {
    enabled: true, // scale each model by how it has actually performed vs the market on resolved predictions
    priorK: 0.7, // trust given to a brand-new model (0 = ignore it, 1 = fully trust it)
    priorN: 30, // how many resolved predictions it takes for the track record to outweigh that starting trust
    minResolved: 15, // below this the starting trust is used as-is
    // Quick Learn: on start (then every few hours) replay the models over Kalshi's own recently settled markets, so the scorecards fill in
    // minutes instead of weeks. Uses real settled results + real pre-close prices + archived forecasts / price history (see quicklearn.js).
    quickLearn: true, quickDays: 21, quickEveryHours: 2, lightEveryMin: 20, // a light top-up (the last two days, markets not yet known) runs between the full replays
    // Auto-tune: re-pick the minimum edge and the confidence margin from settled results — only when the held-out half agrees.
    autoTune: true,
    // Deep scan (deepscan.js): on first start, then weekly, read thousands of settled markets and their pre-close prices, and train on all of it.
    deepScan: true, deepDays: 45, deepMaxMarkets: 12000, deepEveryDays: 7,
  },

  gate: {
    minEvents: 30, // distinct settled events with logged predictions
    minT: 1.65, // paired t-stat of Brier improvement vs market (one-sided 95%)
    minRoi: 0, // paper ROI after fees must exceed this
    minPaperTrades: 20,
  },

  risk: {
    kellyFraction: 0.25,
    maxTradePct: 0.02, // of bankroll, per order
    maxMarketPct: 0.03,
    maxEventPct: 0.05, // correlated bracket/ladder positions share this cap
    maxCategoryPct: 0.20,
    maxTotalPct: 0.50,
    dailyLossPct: 0.05, // stop trading for the day
    maxDrawdownPct: 0.15, // hard kill-switch from peak equity
    maxOrderUsd: 25, // absolute cap while going live
    probationMaxUsd: 2, // a "learning bet" (strategy not yet proven) never costs more than this
    probationMaxOpen: 4, // …and no more than this many are open at once
    minOrderUsd: 1,
    maxOpenPositions: 40,
    maxClusterPct: 0.05, // one city-day / coin-day / game is ONE bet in disguise — cap them together
    maxDailyDeployPct: 0.6, // dollars sent to the exchange per day, as a share of the day's starting equity (unattended safety)
    ddThrottle: 0.6, // shrink bets as drawdown approaches the kill line (0 = off)
    ddThrottleFloor: 0.25,
    streakPause: 6, // after this many losing trades in a row the size shrinks (hardStops: pauses for streakPauseMin) (0 = off)
    streakPauseMin: 60,
    // v6.11 capital governor. A bad day, a drawdown or a cold streak SHRINK the bets (down to govFloor × normal), make the bot pickier and keep more
    // cash in reserve — they never turn auto-trade off. The size comes back by itself, and grows up to boomMax × while the account runs hot at its high.
    //   hardStops: true brings back the old behaviour: daily-loss halt, drawdown kill switch (turns auto-trade off), cool-off pause.
    hardStops: false,
    govFloor: 0.2, // the smallest share of normal size the governor will ever cut to
    boomMax: 1.25, // the most it will size UP by (only from a calm account at its high after a profitable run; the caps above still apply)
    ddWindowDays: 7, // drawdown is measured from the highest equity of the last this-many days (not from the all-time peak)
    streakWindowMin: 360, // a losing streak older than this no longer counts
    ruinStopPct: 0.9, // last resort: trip the kill switch if equity falls this far below its recent high (0 = never). v6.12: 90% (was 80%) — the size floor and the edge bar already protect what is left
    // v6.12: the governor heals and fits the account's size.
    govHealHours: 18, // a drawdown counts for half as much every this-many hours since the last loss (or the high)
    govHealFloor: 0.2, // …but never for less than this share of its depth while the high is still inside the window
    edgeBoostMax: 1.5, // the most the governor multiplies the minimum edge by while recovering (was 2×)
    learnMinMult: 0.35, // the small learning / activity bets keep running (at a smaller scale) until the size multiplier falls below this
  },

  niche: { enabled: true, minEvents: 15, probationMult: 0.4, blockBelowK: 0.12, blockMinN: 25 },

  exec: {
    style: 'taker', // taker (IOC at ask) | maker (post-only at bid+1c)
    allowMultiLeg: false, // structural arbitrage baskets in live mode
    orderApi: 'auto', // auto | v2 | legacy — Kalshi retired the legacy order endpoint in 2026, so auto means V2
    autoShardFunding: true, // live: move your own cash to the Kalshi balance a market trades on (crypto, basketball… have separate ones) before buying
    exitMargin: 0.03, // sell early if bid exceeds fair value by this much
    minHoldSec: 90, // never sell a position younger than this (stops churn on quote jitter)
    maxPerCycle: 3, // new orders per scan
    maxPerCategoryPerCycle: 2, // spread bets across weather / crypto / sports / etc.
    recycle: false, // Turbo only, OFF by default: sells a slow bet early at the bid (paying spread + fee twice). Opt in only if you want it.
    // A bet must look good on `confirmScans` separate looks at least `confirmGapSec` apart (price drift ≤ `confirmDrift`) — one glitchy
    // quote or a stale feed is how bots get picked off. A giant claimed edge is not a reason to skip this; glitches are what make them.
    confirmScans: 2, confirmGapSec: 10, confirmDrift: 0.03,
  },

  // v6.10 — rule-based strategies from the overnight audit reports. Both START IN PAPER: in Live mode they keep paper-trading on real prices until
  // (1) you switch "use real money" on for that strategy (`live: true`) AND (2) its own settled record clears its bar (strategies.js).
  strategies: {
    // The validated overnight weather profile (REPORT-V3): daily-HIGH ladders + KXRAIN, decided once an hour 00:00–08:00 UTC, win chance ≥ 75% and
    // a lower-bound edge ≥ 4¢ after fees. Held-out: n=118, win 76.3%, +10.3¢ a contract — but not pre-registered and December was weaker.
    // Sizing: Kelly on the lower-bound edge × kellyFraction, at most maxPct of the balance and maxUsd a bet; all open overnight bets together at most
    // maxTotalPct; at most maxPerEvent brackets of one city-day (a risk cap — the backtest had none, so it can only ever skip bets).
    overnight: { enabled: true, live: false, startHourUtc: 0, endHourUtc: 8, kellyFraction: 0.2, maxPct: 0.06, maxUsd: 25, maxTotalPct: 0.30, maxPerEvent: 2, minTrades: 50, minWinRate: 0.75 },
    // Tick floor (v6.9.0 report): buy the 99¢ side when the other side is bid at the 1¢ minimum; held to the end. +0.7¢ a contract measured, one loss
    // costs ~99¢. See tickfloor.js for every cap and the self-stop. Real money needs ≥ 100 settled paper bets with at most 1 loss.
    tickFloor: { ...TICKFLOOR, minBets: 100, maxLosses: 1 },
  },

  models: { weather: true, rain: true, snow: true, crypto: true, finance: true, sports: true, politics: true, elections: true, economics: true, culture: true, techsci: true, world: true, calibration: true, arbitrage: true },

  alerts: { webhookUrl: '' }, // Discord / Slack / ntfy.sh / JSON webhook for trade + safety alerts
  weather: {
    ensembleModels: ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps', 'ecmwf_aifs025'],
    deterministicModels: ['ncep_nbm_conus', 'ncep_hrrr_conus', 'gem_seamless', 'ukmo_seamless'], // NOAA NBM + HRRR, Environment Canada GEM, UK Met Office (each bias-tracked per city). [] = off
    sigmaByLeadDays: [1.0, 2.0, 2.8, 3.5, 4.2],
    cal: {}, // per-city { bias, sigma } produced by the weather backtest
    allowUnverifiedStations: false,
    autoCalibrate: true, // refit each city's forecast bias/error from Kalshi's own settled results (every 12h, shrunk toward zero)
    sigmaMult: 1, // >1 = assume forecasts are less accurate (more cautious), <1 = more confident
    skillWeights: true, // v6.7: weight each forecast system by its learned accuracy at this lead time (settled days; shrunk toward equal weights)
  },
  crypto: { tailDof: 5, volMult: 1.0, useImplied: true, settleAvgSec: 60 }, // useImplied: blend in Deribit's implied-vol index (BTC/ETH); settleAvgSec: Kalshi settles on a ~60 s average of the index, which shrinks the last minute's variance
  finance: { tailDof: 5, volMult: 1.0, overnightVarShare: 0.3 }, // stock indices / oil / gold: implied-vol index (VIX…) blended with recent realised vol
  politics: { crossVenue: true, minCrossVolume: 25000, news: true }, // politics & public events: official records (Federal Register, GovTrack), polls (VoteHub), Polymarket cross-check
  events: { crossVenue: true, minCrossVolume: 20000, news: true }, // Economics / Culture / Tech & Science / World: verified cross-venue price (Polymarket) + news-flow guard (models/events.js)
  signals: { enabled: true, news: true }, // event detection: stale-quote / price-jump / news-burst guards (signals.js); never sets a probability
  calib: { enabled: true, refitMin: 60 }, // independent per-family/city/league/market-type/lead-time calibration of every model (calibrator.js)
  sports: { sigmaScale: 1.0, oddsApiKey: '', oddsTtlMin: 20, pandascoreKey: '', } // oddsApiKey: optional free key from the-odds-api.com → sportsbook consensus; pandascoreKey: optional, esports
};

/** One-tap trading styles. Each only sets values that already exist in the settings; nothing is hidden. */
export const PRESETS = {
  safe: {
    label: 'Safe', blurb: 'Capital protection first. Few, high-confidence bets; small sizes; stands down early.',
    edge: { minEdge: 0.05, minWinProb: 0.75, minPrice: 0.10 },
    risk: { kellyFraction: 0.15, maxTradePct: 0.015, maxOpenPositions: 20, maxClusterPct: 0.03, maxTotalPct: 0.35, maxCategoryPct: 0.15, dailyLossPct: 0.03, maxDrawdownPct: 0.10, maxDailyDeployPct: 0.35, ddThrottle: 0.8, streakPause: 4, streakPauseMin: 120, probationMaxUsd: 2, probationMaxOpen: 4 },
    scan: { maxSpread: 0.06 }, exec: { maxPerCycle: 2 }, niche: { probationMult: 0.25, minEvents: 20 },
  },
  balanced: {
    label: 'Balanced', blurb: 'Good mix of win rate and volume. Recommended starting point.',
    edge: { minEdge: 0.04, minWinProb: 0.60, minPrice: 0.04 },
    risk: { kellyFraction: 0.25, maxTradePct: 0.02, maxOpenPositions: 40, maxClusterPct: 0.05, maxTotalPct: 0.50, maxCategoryPct: 0.20, dailyLossPct: 0.05, maxDrawdownPct: 0.15, maxDailyDeployPct: 0.6, ddThrottle: 0.6, streakPause: 6, streakPauseMin: 60, probationMaxUsd: 2, probationMaxOpen: 4 },
    scan: { maxSpread: 0.10 }, exec: { maxPerCycle: 3 }, niche: { probationMult: 0.4, minEvents: 15 },
  },
  active: {
    label: 'Active', blurb: 'More bets, including lower-probability ones. Bigger swings, wider limits.',
    edge: { minEdge: 0.03, minWinProb: 0.45, minPrice: 0.04 },
    risk: { kellyFraction: 0.33, maxTradePct: 0.03, maxOpenPositions: 60, maxClusterPct: 0.08, maxTotalPct: 0.70, maxCategoryPct: 0.30, dailyLossPct: 0.08, maxDrawdownPct: 0.22, maxDailyDeployPct: 1.2, ddThrottle: 0.45, streakPause: 8, streakPauseMin: 45, probationMaxUsd: 2, probationMaxOpen: 4 },
    scan: { maxSpread: 0.12 }, exec: { maxPerCycle: 5 }, niche: { probationMult: 0.6, minEvents: 12 },
  },
  // v6.8. The same edge and win-chance bar as Balanced; only the SIZE changes. It pays off only if the edge is real.
  sprint: {
    label: 'Sprint', blurb: 'High risk. Much bigger bets while the account is small. Grows faster only if the edge is real, and can lose most of the money in days.',
    edge: { minEdge: 0.04, minWinProb: 0.60, minPrice: 0.10 },
    risk: { kellyFraction: 0.6, maxTradePct: 0.05, maxOpenPositions: 30, maxClusterPct: 0.10, maxTotalPct: 0.80, maxCategoryPct: 0.50, dailyLossPct: 0.15, maxDrawdownPct: 0.35, maxDailyDeployPct: 2, ddThrottle: 0.3, streakPause: 6, streakPauseMin: 60, probationMaxUsd: 5, probationMaxOpen: 5 },
    scan: { maxSpread: 0.08 }, exec: { maxPerCycle: 5 }, niche: { probationMult: 0.75, minEvents: 15 },
  },
  // v6.9. For a "reach a target fast" run. Same edge and win-chance bar as Balanced; full Kelly on the lower-bound edge and up to 20% of the
  // account on one bet, also for strategies that have no track record yet. The stand-downs and the (wide) kill switch still apply.
  challenge: {
    label: 'Challenge', blurb: 'Maximum risk. Bets up to a fifth of the account, even on unproven strategies. Built for a short run at a target; a 60% drop stops it.',
    edge: { minEdge: 0.04, minWinProb: 0.60, minPrice: 0.10 },
    risk: { kellyFraction: 1, maxTradePct: 0.20, maxOpenPositions: 20, maxClusterPct: 0.20, maxTotalPct: 0.90, maxCategoryPct: 0.80, dailyLossPct: 0.35, maxDrawdownPct: 0.60, maxDailyDeployPct: 6, ddThrottle: 0.15, streakPause: 6, streakPauseMin: 60, probationMaxUsd: 25, probationMaxOpen: 6 },
    scan: { maxSpread: 0.08 }, exec: { maxPerCycle: 5 }, niche: { probationMult: 1, minEvents: 15 },
  },
};
const PRESET_SECTIONS = ['edge', 'risk', 'scan', 'exec', 'niche'];
/** shown before Sprint is switched on from any screen */
export const SPRINT_WARNING = 'Sprint bets much more per trade. In simulation, when the bot\'s edge is not real, roughly 1 in 4 $25 accounts loses more than half within 15 days. Only use money you can afford to lose. Switch to Sprint?';
/** shown before Challenge is switched on. The figures come from `npm run goal-sim` and are checked by tests/engine26.mjs. */
export const CHALLENGE_WARNING = 'Challenge is maximum risk. In a simulation of $25 aiming for $100 in 15 days, with about 20 good bets a day: it got there about half the time ONLY if the models\' claimed edge is fully real, about 1 time in 6 if half of it is real, and almost never with no edge. With fewer good bets the odds are far lower. One bet can cost a fifth of your account. Use only money you can lose. Switch to Challenge?';
/** the confirmation a risky style needs before it is applied ('' = none) */
export const presetWarning = (name) => (name === 'sprint' ? SPRINT_WARNING : name === 'challenge' ? CHALLENGE_WARNING : '');
export function applyPreset(s, name) {
  const p = PRESETS[name];
  if (!p) return s;
  for (const sec of PRESET_SECTIONS) Object.assign(s[sec], p[sec]);
  s.style = name;
  return s;
}
/** which preset do the current numbers match? → name or 'custom' */
export function detectPreset(s) {
  for (const [k, p] of Object.entries(PRESETS)) {
    if (PRESET_SECTIONS.every((sec) => Object.entries(p[sec]).every(([f, v]) => Math.abs((s[sec]?.[f] ?? NaN) - v) < 1e-9))) return k;
  }
  return 'custom';
}


// ------------------------------------------------------------------ Trade pace
/**
 * How often the bot trades when no clear edge exists. Only the small "activity" and "learning" bets are affected: bets with a real edge are
 * placed at every pace, and every safety limit (daily loss stop, drawdown kill switch, per-order cap) is unchanged. By default activity bets
 * must not be expected to lose (`floorMaxCost` 0), so a pace is a ceiling, not a promise. If the owner allows a cost, `floorDailyCostUsd` /
 * `floorDailyCostPct` cap the day's estimate.
 */
export const PACES = {
  calm: { label: 'Calm', perDay: 2, blurb: 'Up to about 2 small bets a day when nothing stands out.', edge: { floor: true, floorPerDay: 2, floorMaxOpen: 4, floorDailyCostUsd: 0.25, floorDailyCostPct: 0.005, explore: true, exploreMaxOpen: 5, exploreDailyUsd: 6, exploreDailyPct: 0.06 }, exec: { maxPerCycle: 2 } },
  steady: { label: 'Steady', perDay: 4, blurb: 'Up to about 4 a day.', edge: { floor: true, floorPerDay: 4, floorMaxOpen: 6, floorDailyCostUsd: 0.5, floorDailyCostPct: 0.01, explore: true, exploreMaxOpen: 8, exploreDailyUsd: 10, exploreDailyPct: 0.10 }, exec: { maxPerCycle: 3 } },
  busy: { label: 'Busy', perDay: 10, blurb: 'Up to about 10 a day. Learns faster, with more money at work. The default.', edge: { floor: true, floorPerDay: 10, floorMaxOpen: 10, floorDailyCostUsd: 1.25, floorDailyCostPct: 0.025, explore: true, exploreMaxOpen: 12, exploreDailyUsd: 15, exploreDailyPct: 0.16 }, exec: { maxPerCycle: 4 } },
  max: { label: 'Max', perDay: 20, blurb: 'Up to about 20 a day. The most money at work in small bets.', edge: { floor: true, floorPerDay: 20, floorMaxOpen: 16, floorDailyCostUsd: 2.5, floorDailyCostPct: 0.05, explore: true, exploreMaxOpen: 16, exploreDailyUsd: 20, exploreDailyPct: 0.25 }, exec: { maxPerCycle: 5 } },
};
export function applyPace(s, name) {
  const p = PACES[name];
  if (!p) return s;
  Object.assign(s.edge, p.edge); Object.assign(s.exec, p.exec);
  s.pace = name;
  return s;
}
/** which pace do the current numbers match? → name or 'custom' ('off' when activity bets are switched off) */
export function detectPace(s) {
  if (s.edge?.floor === false) return 'off';
  for (const [k, p] of Object.entries(PACES)) if (['floorPerDay', 'floorDailyCostUsd', 'floorDailyCostPct'].every((f) => Math.abs((s.edge?.[f] ?? NaN) - p.edge[f]) < 1e-9)) return k;
  return 'custom';
}

// ------------------------------------------------------------------ Small-account Turbo
/**
 * v4.2 redesign. Turbo exists for one reason: on a $50 account the percentage caps round down to a fraction of a contract, so
 * the bot cannot trade at all. v4.1 "fixed" that by also LOWERING the minimum edge and making bets, loss limits and exposure
 * several times bigger — which sized up the very trades whose edge is least certain, and a model that is only half as good as it
 * claims then loses money faster the bigger it bets (see scripts/sizing-sim.mjs, which still has the old rules for comparison).
 *
 * Turbo now only does what a small account actually needs:
 *   • a LOT FLOOR — every per-position cap is at least a small fixed share of the account (`lotPct`), so one or two contracts fit;
 *   • tiny orders are allowed (`minOrderUsd`) — the exact-fee check in risk.size() still refuses any order whose edge the 1¢ fee rounding eats;
 *   • loss limits are set relative to the lot (a single lot can no longer trip the daily halt by itself), but are NEVER looser than ~2.5–3.5 lots;
 *   • the lot is scaled by EVIDENCE: a model family that has not earned trust yet (probation) gets ~40% of the lot, a proven one 100%.
 * It does NOT lower the minimum edge, raise the Kelly fraction, or sell positions early. Realised-edge feedback (realism.js) applies on top.
 * `lotPct` is the share of equity per position at full Turbo and full evidence.
 */
export const GROWTH = {
  safe: { lotPct: 0.06, catCap: 0.35, totalCap: 0.45, deploy: 1.0, risk: {}, low: { minOrderUsd: 0.25 }, edge: {}, exec: {} },
  balanced: { lotPct: 0.08, catCap: 0.45, totalCap: 0.60, deploy: 1.5, risk: {}, low: { minOrderUsd: 0.25 }, edge: {}, exec: {} },
  active: { lotPct: 0.10, catCap: 0.55, totalCap: 0.75, deploy: 2.0, risk: {}, low: { minOrderUsd: 0.25 }, edge: {}, exec: {} },
  sprint: { lotPct: 0.20, evidenceFloor: 0.75, catCap: 0.80, totalCap: 0.90, deploy: 4, risk: {}, low: { minOrderUsd: 0.25 }, edge: {}, exec: {} },
  challenge: { lotPct: 0.20, evidenceFloor: 1, catCap: 0.80, totalCap: 0.90, deploy: 6, risk: {}, low: { minOrderUsd: 0.25 }, edge: {}, exec: {} },
};
const EVIDENCE_FLOOR = 0.4; // share of the lot a family with no track record gets

/** 0 = normal limits … 1 = full Turbo, from the account's current equity */
export function growthWeight(s, equity) {
  const g = s.growth || {};
  if (g.mode === 'off') return 0;
  if (g.mode === 'always') return 1;
  const T = Math.max(1, +g.threshold || 100), taper = Math.max(0.01, +g.taper || 0.25);
  if (!(equity > 0) || equity <= T) return 1;
  const hi = T * (1 + taper);
  return equity >= hi ? 0 : (hi - equity) / (hi - T);
}

/**
 * settings as the engine should use them right now (Turbo blended in). Returns `s` itself when Turbo is off.
 * `evidence` (0…1) is how much this model family has earned: 0 = no record → small lot, 1 = proven → full lot.
 */
export function effectiveSettings(s, equity, evidence = 1) {
  const w = growthWeight(s, equity);
  if (w <= 0) return s;
  const style = PRESETS[s.style] ? s.style : 'balanced';
  const G = GROWTH[style];
  const ev = Math.min(1, Math.max(0, Number.isFinite(evidence) ? evidence : 1));
  const floor = G.evidenceFloor ?? EVIDENCE_FLOOR;
  const lot = G.lotPct * w * (floor + (1 - floor) * ev); // share of equity per position
  const up = (base, target) => (Number.isFinite(base) ? Math.max(base, target) : base);
  const out = { ...s, risk: { ...s.risk }, edge: { ...s.edge }, exec: { ...s.exec }, scan: { ...s.scan }, _turbo: w, _lot: lot, _base: { dailyLossPct: s.risk.dailyLossPct, maxDrawdownPct: s.risk.maxDrawdownPct } };
  const r = out.risk;
  r.maxTradePct = up(s.risk.maxTradePct, lot);
  r.maxMarketPct = up(s.risk.maxMarketPct, lot * 1.25);
  r.maxEventPct = up(s.risk.maxEventPct, lot * 1.5);
  r.maxClusterPct = up(s.risk.maxClusterPct, lot * 1.5);
  r.maxCategoryPct = up(s.risk.maxCategoryPct, Math.min(G.catCap, lot * 6));
  r.maxTotalPct = up(s.risk.maxTotalPct, Math.min(G.totalCap, lot * 9));
  r.dailyLossPct = up(s.risk.dailyLossPct, lot * 2.5); // one lot can't halt the day on its own
  r.maxDrawdownPct = up(s.risk.maxDrawdownPct, lot * 3.5);
  r.maxDailyDeployPct = up(s.risk.maxDailyDeployPct, G.deploy * w);
  for (const [k, v] of Object.entries(G.low)) r[k] = Number.isFinite(s.risk[k]) ? s.risk[k] + w * (Math.min(s.risk[k], v) - s.risk[k]) : s.risk[k];
  out.scan.hotEverySec = Math.round(Number.isFinite(s.scan.hotEverySec) ? s.scan.hotEverySec + w * (Math.min(s.scan.hotEverySec, 12) - s.scan.hotEverySec) : s.scan.hotEverySec);
  return out;
}

/** the settings the 24/7 runner should use — never credentials, never the mode (paper/live is decided on the server) */
export function runnerConfig(s) {
  const out = structuredClone(s);
  for (const k of ['keyId', 'rememberKey', 'liveArmed', 'mode', 'env', 'proxy', 'autoTrade']) delete out[k];
  out.version = SETTINGS_VERSION; // so the runner knows these values were chosen under the current rules (see migrateSettings)
  if (out.alerts) out.alerts = {};
  if (out.sports) out.sports.oddsApiKey = '';
  return out;
}

/**
 * Saved settings (browser storage, an exported bot.config.json) carry every value they were saved with, so a changed DEFAULT never reaches
 * them on its own. v2 (bot v4.2): early selling ("recycle") is now opt-in — v4.1 saved `true` into everyone's settings, and a config file
 * without a `version` counts as v1. Mutates and returns `s`.
 */
export function migrateSettings(s, fromVersion) {
  const v = Number(fromVersion) || 1;
  if (v < 2) s.exec.recycle = false;
  if (v < 3) { // v3 (bot v6.1): Quick Learn re-runs every 2 h (was 6) and small exploration bets exist; saved settings follow the new defaults
    if (s.learn && s.learn.quickEveryHours === 6) s.learn.quickEveryHours = 2;
  }
  if (v < 4) { // v4 (bot v6.2): exploration judged with a looser margin; starter bets exist; the budget grew a little
    if (s.edge && s.edge.exploreMinEdge === 0.015) s.edge.exploreMinEdge = 0.01;
    if (s.edge && s.edge.exploreMaxOpen === 6) s.edge.exploreMaxOpen = 8;
    if (s.edge && s.edge.exploreDailyUsd === 8) s.edge.exploreDailyUsd = 10;
  }
  if (v < 5) { // v5 (bot v6.3): model-backed series are fetched by name; the general sweep reads 6 pages (was 4)
    if (s.scan && s.scan.maxPages === 4) s.scan.maxPages = 6;
    if (s.scan && s.scan.prioritySeries === undefined) s.scan.prioritySeries = true;
  }
  if (v < 6) { // v6 (bot v6.5): two more independent forecast systems (Canada GEM, UK Met Office); only an untouched list is upgraded
    const d = s.weather?.deterministicModels;
    if (Array.isArray(d) && d.length === 2 && d.includes('ncep_nbm_conus') && d.includes('ncep_hrrr_conus')) s.weather.deterministicModels = [...DEFAULTS.weather.deterministicModels];
  }
  if (v < 7) { // v7 (bot v6.6): no bet the bot expects to lose; only the old shipped values are changed, a number you picked yourself stays
    if (s.edge && s.edge.floorMaxCost === 0.05) s.edge.floorMaxCost = 0;
    if (s.edge && s.edge.starterMinEdge === -0.01) s.edge.starterMinEdge = 0;
  }
  if (v < 8) { // v8 (bot v6.10): the strategies block is new (deepMerge supplies it); nothing saved needs to change — both start in Paper
    if (s.strategies) { if (s.strategies.overnight) s.strategies.overnight.live = s.strategies.overnight.live === true; if (s.strategies.tickFloor) s.strategies.tickFloor.live = s.strategies.tickFloor.live === true; }
  }
  if (v < 9) { // v9 (bot v6.11): the capital governor replaces the hard stops (auto-trade no longer switches itself off); exploration spends less of a small account; a stood-down model sits out 4 h, not 12
    if (s.edge && s.edge.exploreDailyPct === 0.15) s.edge.exploreDailyPct = 0.06;
    if (s.realism && s.realism.pauseHours === 12) s.realism.pauseHours = 4;
    if (s.risk && s.risk.hardStops === undefined) s.risk.hardStops = false;
  }
  if (v < 10) { // v10 (bot v6.12): the governor heals and the small bets keep going while recovering; the default pace is Busy and its budgets scale with the pace.
    // Only settings still sitting on an old shipped value are changed; a pace or number you chose yourself stays.
    if (s.edge) {
      const steadyOld = s.edge.floorPerDay === 4 && s.edge.floorDailyCostUsd === 0.5 && s.edge.floorDailyCostPct === 0.01 && (s.edge.exploreDailyPct === 0.06 || s.edge.exploreDailyPct === 0.15 || s.edge.exploreDailyPct === undefined);
      if (steadyOld && s.edge.floor !== false) { Object.assign(s.edge, PACES.busy.edge); s.pace = 'busy'; }
      else if (s.edge.exploreDailyPct === 0.06 && detectPace(s) !== 'calm') s.edge.exploreDailyPct = ({ steady: 0.10, busy: 0.16, max: 0.25 })[detectPace(s)] ?? s.edge.exploreDailyPct;
    }
    if (s.risk && s.risk.ruinStopPct === 0.8) s.risk.ruinStopPct = 0.9;
  }
  s.version = SETTINGS_VERSION;
  return s;
}

/**
 * "Reset to default" for the dials (sliders, limits, strategy switches) — everything except who you are and how you are connected:
 * Kalshi environment, relay, trading mode, auto-trade, paper balance, alert address, optional data keys and learned weather calibration
 * are kept. Mutates and returns `s`.
 */
export const KEEP_ON_RESET = ['env', 'proxy', 'keyId', 'rememberKey', 'mode', 'liveArmed', 'autoTrade', 'paperBankroll', 'alerts', 'setupDone'];
export function resetTuning(s) {
  const keep = Object.fromEntries(KEEP_ON_RESET.filter((k) => k in s).map((k) => [k, structuredClone(s[k])]));
  const keys = { odds: s.sports?.oddsApiKey || '', panda: s.sports?.pandascoreKey || '', cal: structuredClone(s.weather?.cal || {}) };
  for (const k of Object.keys(s)) delete s[k];
  Object.assign(s, structuredClone(DEFAULTS), keep);
  s.sports.oddsApiKey = keys.odds; s.sports.pandascoreKey = keys.panda; s.weather.cal = keys.cal;
  return s;
}

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    out[k] = k in base ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}

const LS_KEY = 'kqe.settings.v1';
/** each account (and the guest) keeps its own settings: '' = pre-account data on this device */
const nsKey = (ns) => (ns ? `${LS_KEY}.${ns}` : LS_KEY);
/** true when this namespace has settings saved on this device */
export function hasSavedSettings(ns = '') {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(nsKey(ns)) != null; } catch { return false; }
}

export function loadSettings(ns = '') {
  try {
    if (typeof localStorage === 'undefined') return structuredClone(DEFAULTS);
    const raw = localStorage.getItem(nsKey(ns));
    const saved = raw ? JSON.parse(raw) : {};
    const s = migrateSettings(deepMerge(DEFAULTS, saved), saved.version);
    s.liveArmed = false; // never persist armed state across sessions
    return s;
  } catch {
    return structuredClone(DEFAULTS);
  }
}
export function saveSettings(s, ns = '') {
  try {
    const copy = { ...s, liveArmed: false, keyId: '', rememberKey: false }; // credentials live only in the encrypted vault
    localStorage.setItem(nsKey(ns), JSON.stringify(copy));
  } catch { /* storage unavailable */ }
}
export { deepMerge };
