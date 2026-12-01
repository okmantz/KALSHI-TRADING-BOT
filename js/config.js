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

  // Small-account Turbo: with a small balance the normal percentage caps round down to one contract per bet and growth
  // crawls. While it is on, sizing/loss limits are widened (never tightened) per trading style — see GROWTH below.
  //   mode: 'auto' = on while equity <= threshold (tapering off over the next `taper` share above it) | 'always' | 'off'
  growth: { mode: 'auto', threshold: 100, taper: 0.25 },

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
    recycle: true, // Turbo only: sell a slow-paying bet early when the cash is needed for a clearly faster one
  },

  models: { weather: true, rain: true, crypto: true, finance: true, sports: true, calibration: true, arbitrage: true },

  alerts: { webhookUrl: '' }, // Discord / Slack / ntfy.sh / JSON webhook for trade + safety alerts
  weather: {
    ensembleModels: ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps', 'ecmwf_aifs025'],
    sigmaByLeadDays: [1.0, 2.0, 2.8, 3.5, 4.2],
    cal: {}, // per-city { bias, sigma } produced by the weather backtest
    allowUnverifiedStations: false,
    autoCalibrate: true, // refit each city's forecast bias/error from Kalshi's own settled results (every 12h, shrunk toward zero)
    sigmaMult: 1, // >1 = assume forecasts are less accurate (more cautious), <1 = more confident
  },
  crypto: { tailDof: 5, volMult: 1.0, useImplied: true, settleAvgSec: 60 }, // useImplied: blend in Deribit's implied-vol index (BTC/ETH); settleAvgSec: Kalshi settles on a ~60 s average of the index, which shrinks the last minute's variance
  finance: { tailDof: 5, volMult: 1.0, overnightVarShare: 0.3 }, // stock indices / oil / gold: implied-vol index (VIX…) blended with recent realised vol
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


// ------------------------------------------------------------------ Small-account Turbo
/**
 * What Turbo changes, per trading style. Each number is the value used at full Turbo; the engine uses max(yours, this)
 * for size caps and loss limits (so Turbo never makes anything stricter than you set it) and min(yours, this) for entry
 * filters. Between `threshold` and threshold×(1+taper) the two are blended, so there is no cliff at $100.
 * The values were chosen with scripts/sizing-sim.mjs (a bankroll simulation — run it to see the trade-offs).
 */
export const GROWTH = {
  safe: {
    risk: { kellyFraction: 0.20, maxTradePct: 0.08, maxMarketPct: 0.10, maxEventPct: 0.12, maxClusterPct: 0.10, maxCategoryPct: 0.40, maxTotalPct: 0.55, dailyLossPct: 0.12, maxDrawdownPct: 0.30, maxDailyDeployPct: 1.5 },
    low: { minOrderUsd: 0.25 }, edge: { minEdge: 0.045 }, exec: { maxPerCycle: 3, maxPerCategoryPerCycle: 3 },
  },
  balanced: {
    risk: { kellyFraction: 0.25, maxTradePct: 0.10, maxMarketPct: 0.12, maxEventPct: 0.15, maxClusterPct: 0.12, maxCategoryPct: 0.55, maxTotalPct: 0.70, dailyLossPct: 0.14, maxDrawdownPct: 0.35, maxDailyDeployPct: 2.5 },
    low: { minOrderUsd: 0.25 }, edge: { minEdge: 0.035 }, exec: { maxPerCycle: 4, maxPerCategoryPerCycle: 3 },
  },
  active: {
    risk: { kellyFraction: 0.33, maxTradePct: 0.12, maxMarketPct: 0.14, maxEventPct: 0.18, maxClusterPct: 0.14, maxCategoryPct: 0.70, maxTotalPct: 0.90, dailyLossPct: 0.16, maxDrawdownPct: 0.40, maxDailyDeployPct: 4 },
    low: { minOrderUsd: 0.25 }, edge: { minEdge: 0.025 }, exec: { maxPerCycle: 6, maxPerCategoryPerCycle: 4 },
  },
};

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

/** settings as the engine should use them right now (Turbo blended in). Returns `s` itself when Turbo is off. */
export function effectiveSettings(s, equity) {
  const w = growthWeight(s, equity);
  if (w <= 0) return s;
  const style = PRESETS[s.style] ? s.style : 'balanced';
  const G = GROWTH[style];
  const blend = (base, target, pick) => (Number.isFinite(base) ? base + w * (pick(base, target) - base) : base);
  const out = { ...s, risk: { ...s.risk }, edge: { ...s.edge }, exec: { ...s.exec }, scan: { ...s.scan }, _turbo: w };
  for (const [k, v] of Object.entries(G.risk)) out.risk[k] = blend(s.risk[k], v, Math.max);
  for (const [k, v] of Object.entries(G.low)) out.risk[k] = blend(s.risk[k], v, Math.min);
  for (const [k, v] of Object.entries(G.edge)) out.edge[k] = blend(s.edge[k], v, Math.min);
  for (const [k, v] of Object.entries(G.exec)) out.exec[k] = Math.round(blend(s.exec[k], v, Math.max));
  out.scan.hotEverySec = Math.round(blend(s.scan.hotEverySec, 12, Math.min));
  return out;
}

/** the settings the 24/7 runner should use — never credentials, never the mode (paper/live is decided on the server) */
export function runnerConfig(s) {
  const out = structuredClone(s);
  for (const k of ['keyId', 'rememberKey', 'liveArmed', 'mode', 'env', 'proxy', 'autoTrade', 'version']) delete out[k];
  if (out.alerts) out.alerts = {};
  if (out.sports) out.sports.oddsApiKey = '';
  return out;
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
