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
  },

  exec: {
    style: 'taker', // taker (IOC at ask) | maker (post-only at bid+1c)
    allowMultiLeg: false, // structural arbitrage baskets in live mode
    exitMargin: 0.03, // sell early if bid exceeds fair value by this much
    minHoldSec: 90, // never sell a position younger than this (stops churn on quote jitter)
    maxPerCycle: 3, // new orders per scan
    maxPerCategoryPerCycle: 2, // spread bets across weather / crypto / sports / etc.
  },

  models: { weather: true, crypto: true, sports: true, calibration: true, arbitrage: true },

  weather: {
    ensembleModels: ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps'],
    sigmaByLeadDays: [1.0, 2.0, 2.8, 3.5, 4.2],
    cal: {}, // per-city { bias, sigma } produced by the weather backtest
    allowUnverifiedStations: false,
    sigmaMult: 1, // >1 = assume forecasts are less accurate (more cautious), <1 = more confident
  },
  crypto: { tailDof: 5, volMult: 1.0 },
  sports: { sigmaScale: 1.0 },
};

/** One-tap trading styles. Each only sets values that already exist in the settings; nothing is hidden. */
export const PRESETS = {
  safe: { label: 'Safe', blurb: 'Fewer, higher-confidence bets. Smaller sizes.', edge: { minEdge: 0.05, minWinProb: 0.75, minPrice: 0.10 }, risk: { kellyFraction: 0.15, maxTradePct: 0.015, maxOpenPositions: 20 }, scan: { maxSpread: 0.06 }, exec: { maxPerCycle: 2 } },
  balanced: { label: 'Balanced', blurb: 'Good mix of win rate and volume. Recommended.', edge: { minEdge: 0.04, minWinProb: 0.60, minPrice: 0.04 }, risk: { kellyFraction: 0.25, maxTradePct: 0.02, maxOpenPositions: 40 }, scan: { maxSpread: 0.10 }, exec: { maxPerCycle: 3 } },
  active: { label: 'Active', blurb: 'More bets, including lower-probability ones. Bigger swings.', edge: { minEdge: 0.03, minWinProb: 0.45, minPrice: 0.04 }, risk: { kellyFraction: 0.30, maxTradePct: 0.03, maxOpenPositions: 60 }, scan: { maxSpread: 0.12 }, exec: { maxPerCycle: 5 } },
};
export function applyPreset(s, name) {
  const p = PRESETS[name];
  if (!p) return s;
  for (const sec of ['edge', 'risk', 'scan', 'exec']) Object.assign(s[sec], p[sec]);
  s.style = name;
  return s;
}
/** which preset do the current numbers match? → name or 'custom' */
export function detectPreset(s) {
  for (const [k, p] of Object.entries(PRESETS)) {
    if (['edge', 'risk', 'scan', 'exec'].every((sec) => Object.entries(p[sec]).every(([f, v]) => Math.abs((s[sec]?.[f] ?? NaN) - v) < 1e-9))) return k;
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
const KEY_LS = 'kqe.privatekey';

export function loadSettings() {
  try {
    if (typeof localStorage === 'undefined') return structuredClone(DEFAULTS);
    const raw = localStorage.getItem(LS_KEY);
    const s = deepMerge(DEFAULTS, raw ? JSON.parse(raw) : {});
    s.liveArmed = false; // never persist armed state across sessions
    return s;
  } catch {
    return structuredClone(DEFAULTS);
  }
}
export function saveSettings(s) {
  try {
    const copy = { ...s, liveArmed: false };
    localStorage.setItem(LS_KEY, JSON.stringify(copy));
  } catch { /* storage unavailable */ }
}
export function loadStoredKey() { try { return localStorage.getItem(KEY_LS) || ''; } catch { return ''; } }
export function saveStoredKey(pem) { try { pem ? localStorage.setItem(KEY_LS, pem) : localStorage.removeItem(KEY_LS); } catch { /* ignore */ } }
export { deepMerge };
