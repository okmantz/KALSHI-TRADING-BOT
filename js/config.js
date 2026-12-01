// config.js — defaults + settings persistence.
// Everything that can change risk lives here so the UI, engine, CLI and tests all share it.

export const DEFAULTS = {
  version: 1,
  env: 'prod', // prod | prod_legacy | demo | demo_legacy
  proxy: '', // optional CORS proxy (see worker/cors-proxy.js)
  keyId: '',
  rememberKey: false, // store the private key in localStorage (off by default)
  style: 'balanced', // safe | balanced | active — one-tap trading style (see PRESETS)
  mode: 'paper', // paper | live
  liveArmed: false, // must be explicitly armed every session
  autoTrade: false,
  paperBankroll: 1000,

  scan: {
    maxPages: 4, // pages of 1000 open markets per full scan
    horizonHours: 72, // only consider markets closing within this window
    fullEverySec: 150,
    hotEverySec: 20,
    maxSpread: 0.10,
    minAskSize: 5,
    includeCombos: false,
  },

  edge: {
    minEdge: 0.04, // required conservative net EV per contract (dollars)
    zConf: 1.28, // one-sided 90% lower confidence bound on probability
    priorStrength: 30, // Bayesian pseudo-count given to the market price
    minPrice: 0.04, // never buy contracts costing less than this
    maxPrice: 0.96,
    requireGate: true, // live orders only for model families that passed the statistical gate
    minWinProb: 0.60, // only take bets the model says win at least this often — the main lever for a high win rate
  },

  learn: {
    enabled: true, // scale each model by how it has actually performed vs the market on resolved predictions
    priorK: 0.7, // trust given to a brand-new model (0 = ignore it, 1 = fully trust it)
    priorN: 30, // how many resolved predictions it takes for the track record to outweigh that starting trust
    minResolved: 15, // below this the starting trust is used as-is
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
    minOrderUsd: 1,
    maxOpenPositions: 40,
    maxClusterPct: 0.05, // one city-day / coin-day / game is ONE bet in disguise — cap them together
    maxDailyDeployPct: 0.6, // dollars sent to the exchange per day, as a share of the day's starting equity (unattended safety)
    ddThrottle: 0.6, // shrink bets as drawdown approaches the kill line (0 = off)
    ddThrottleFloor: 0.25,
    streakPause: 6, // pause after this many losing trades in a row (0 = off)
    streakPauseMin: 60,
  },

  niche: { enabled: true, minEvents: 15, probationMult: 0.4, blockBelowK: 0.12, blockMinN: 25 },

  exec: {
    style: 'taker', // taker (IOC at ask) | maker (post-only at bid+1c)
    allowMultiLeg: false, // structural arbitrage baskets in live mode
    orderApi: 'auto', // auto | v2 | legacy — Kalshi retired the legacy order endpoint in 2026, so auto means V2
    exitMargin: 0.03, // sell early if bid exceeds fair value by this much
    minHoldSec: 90, // never sell a position younger than this (stops churn on quote jitter)
    maxPerCycle: 3, // new orders per scan
    maxPerCategoryPerCycle: 2, // spread bets across weather / crypto / sports / etc.
  },

  models: { weather: true, rain: true, crypto: true, sports: true, calibration: true, arbitrage: true },

  alerts: { webhookUrl: '' }, // Discord / Slack / ntfy.sh / JSON webhook for trade + safety alerts
  weather: {
    ensembleModels: ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps'],
    sigmaByLeadDays: [1.0, 2.0, 2.8, 3.5, 4.2],
    cal: {}, // per-city { bias, sigma } produced by the weather backtest
    allowUnverifiedStations: false,
    autoCalibrate: true, // refit each city's forecast bias/error from Kalshi's own settled results (every 12h, shrunk toward zero)
    sigmaMult: 1, // >1 = assume forecasts are less accurate (more cautious), <1 = more confident
  },
  crypto: { tailDof: 5, volMult: 1.0, useImplied: true }, // useImplied: blend in Deribit's implied-vol index (BTC/ETH)
  sports: { sigmaScale: 1.0, oddsApiKey: '', oddsTtlMin: 20 }, // oddsApiKey: optional free key from the-odds-api.com → sportsbook consensus
};

/** One-tap trading styles. Each only sets values that already exist in the settings; nothing is hidden. */
export const PRESETS = {
  safe: {
    label: 'Safe', blurb: 'Capital protection first. Few, high-confidence bets; small sizes; stands down early.',
    edge: { minEdge: 0.05, minWinProb: 0.75, minPrice: 0.10 },
    risk: { kellyFraction: 0.15, maxTradePct: 0.015, maxOpenPositions: 20, maxClusterPct: 0.03, maxTotalPct: 0.35, maxCategoryPct: 0.15, dailyLossPct: 0.03, maxDrawdownPct: 0.10, maxDailyDeployPct: 0.35, ddThrottle: 0.8, streakPause: 4, streakPauseMin: 120 },
    scan: { maxSpread: 0.06 }, exec: { maxPerCycle: 2 }, niche: { probationMult: 0.25, minEvents: 20 },
  },
  balanced: {
    label: 'Balanced', blurb: 'Good mix of win rate and volume. Recommended starting point.',
    edge: { minEdge: 0.04, minWinProb: 0.60, minPrice: 0.04 },
    risk: { kellyFraction: 0.25, maxTradePct: 0.02, maxOpenPositions: 40, maxClusterPct: 0.05, maxTotalPct: 0.50, maxCategoryPct: 0.20, dailyLossPct: 0.05, maxDrawdownPct: 0.15, maxDailyDeployPct: 0.6, ddThrottle: 0.6, streakPause: 6, streakPauseMin: 60 },
    scan: { maxSpread: 0.10 }, exec: { maxPerCycle: 3 }, niche: { probationMult: 0.4, minEvents: 15 },
  },
  active: {
    label: 'Active', blurb: 'More bets, including lower-probability ones. Bigger swings, wider limits.',
    edge: { minEdge: 0.03, minWinProb: 0.45, minPrice: 0.04 },
    risk: { kellyFraction: 0.33, maxTradePct: 0.03, maxOpenPositions: 60, maxClusterPct: 0.08, maxTotalPct: 0.70, maxCategoryPct: 0.30, dailyLossPct: 0.08, maxDrawdownPct: 0.22, maxDailyDeployPct: 1.2, ddThrottle: 0.45, streakPause: 8, streakPauseMin: 45 },
    scan: { maxSpread: 0.12 }, exec: { maxPerCycle: 5 }, niche: { probationMult: 0.6, minEvents: 12 },
  },
};
const PRESET_SECTIONS = ['edge', 'risk', 'scan', 'exec', 'niche'];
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

export function loadSettings(ns = '') {
  try {
    if (typeof localStorage === 'undefined') return structuredClone(DEFAULTS);
    const raw = localStorage.getItem(nsKey(ns));
    const s = deepMerge(DEFAULTS, raw ? JSON.parse(raw) : {});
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
