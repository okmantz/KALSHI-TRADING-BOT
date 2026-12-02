// models/crypto.js — short-dated crypto price-threshold / range markets.
// P(S_T in range) with a fat-tailed (Student-t) log-return distribution; volatility from an EWMA on
// 5-minute returns blended with a 7-day hourly estimate. Spot from Coinbase (Kraken fallback).
// Parameter uncertainty (vol ±) is turned into the model's standard error.

import { tStdCdf, num } from '../util.js';
import { garchForecast, realisedBetween, tailDof } from './volplus.js';
import { strikeToRange } from '../classify.js';

function ewmaVar(closes, lambda) {
  let v = null;
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    if (!Number.isFinite(r)) continue;
    v = v === null ? r * r : lambda * v + (1 - lambda) * r * r;
  }
  return v;
}

/** bars (time + close) from the source; sources that only expose closes (older mocks, custom feeds) get evenly spaced timestamps */
async function barsOf(ctx, coin, gran) {
  if (typeof ctx.sources.bars === 'function') return ctx.sources.bars(coin, gran);
  const cl = await ctx.sources.closes(coin, gran), end = ctx.now();
  return cl.map((c, i) => ({ t: end - (cl.length - 1 - i) * gran * 1000, c }));
}

export async function volPerRootSec(coin, ctx) {
  const key = `vol|${coin}`;
  let v = ctx.cache.get(key);
  if (v && ctx.now() - v.t < 120_000) return v.val;
  const [b5, b60] = await Promise.all([barsOf(ctx, coin, 300), barsOf(ctx, coin, 3600).catch(() => [])]);
  const c5 = b5.map((b) => b.c), c60 = b60.map((b) => b.c);
  const v5 = ewmaVar(c5.slice(-288), 0.97);
  const v60 = c60.length > 24 ? ewmaVar(c60.slice(-168), 0.985) : null;
  if (v5 === null) return null;
  const s5 = Math.sqrt(v5 / 300);
  const s60 = v60 === null ? s5 : Math.sqrt(v60 / 3600);
  const realised = 0.6 * s5 + 0.4 * s60;
  // independent forecasters: fast EWMA, slow EWMA, a mean-reverting (GARCH-style) one, and the options market's own forecast (Deribit DVOL)
  const fc = { ewma5: s5, ewma60: s60 };
  const lv = ewmaVar(c5.slice(-2016), 0.999);
  const g = lv ? garchForecast(v5 / 300, lv / 300, 48) : NaN; // per-second variance, mean-reverting over ~4 h
  if (Number.isFinite(g)) fc.garch = g;
  let iv = null;
  if (ctx.settings.crypto.useImplied !== false) {
    try { const r = await ctx.sources.impliedVol(coin); if (r) { iv = r.iv; fc.implied = r.iv / Math.sqrt(31536000); } } catch { /* feed optional */ }
  }
  let val, learned = false, parts = null;
  const book = ctx.vol;
  if (book) {
    book.record(coin, ctx.now(), fc);
    book.evaluate(coin, ctx.now(), (t0, t1) => realisedBetween(b5, t0, t1));
    const c = book.combine(coin, fc);
    val = c.val; learned = c.learned; parts = c.parts.map((p) => ({ name: p.name, w: +p.w.toFixed(2) }));
  } else {
    val = realised;
    if (iv) val = (1 - IV_WEIGHT) * realised + IV_WEIGHT * Math.max(iv / Math.sqrt(31536000), realised * 0.6);
  }
  // tail heaviness from the data itself (kurtosis of 5-minute returns over the last ~7 days)
  const rets = []; for (let i = 1; i < c5.length; i++) rets.push(Math.log(c5[i] / c5[i - 1]));
  const out = { val, realised, iv, learned, parts, rets };
  ctx.cache.set(key, { t: ctx.now(), val: out });
  return out;
}
const IV_WEIGHT = 0.4;

/** P(lo ≤ S_T < hi) for a log-return with standard deviation `sd` and Student-t(nu) tails (zero expected price change) */
export function probLogT({ S0, lo, hi, sd, nu = 5 }) {
  const mu = -0.5 * sd * sd;
  const F = (x) => (x === Infinity ? 1 : x <= 0 ? 0 : tStdCdf((Math.log(x / S0) - mu) / sd, nu));
  return Math.min(1, Math.max(0, F(hi) - F(lo)));
}
export function probCrypto({ S0, lo, hi, T, sigma, nu = 5 }) { return probLogT({ S0, lo, hi, sd: sigma * Math.sqrt(T), nu }); }

/**
 * Kalshi crypto markets settle on a ~60-second average of the benchmark index, not the last tick. Averaging a random walk over the
 * final `tau` seconds removes part of its variance: Var(avg) ≈ σ²·(T − 2τ/3). Returns the effective time to use in σ√T.
 */
export function effectiveSeconds(T, tau) {
  if (!(tau > 0)) return T;
  return T >= tau ? T - (2 * tau) / 3 : T / 3;
}

export async function predictCrypto(m, cls, ctx) {
  const range = strikeToRange(m);
  if (!range || !m.closeMs) return null;
  const T = (m.closeMs - ctx.now()) / 1000;
  if (T < 20 || T > 48 * 3600) return null;
  const [spot, volInfo] = await Promise.all([ctx.sources.spot(cls.coin), volPerRootSec(cls.coin, ctx)]);
  const sig0 = volInfo?.val;
  if (!sig0 || !Number.isFinite(spot.price)) return null;
  const age = (ctx.now() - spot.ts) / 1000;
  const disp = spot.dispersion || 0; // venues disagreeing by more than ~0.4% means one of the feeds is broken — do not trade on either
  const sigma = sig0 * ctx.settings.crypto.volMult;
  const nuFit = ctx.settings.crypto.fitTails === false ? null : tailDof(volInfo.rets || [], Math.max(1, T / 300));
  const nu = nuFit ?? ctx.settings.crypto.tailDof;
  const Teff = effectiveSeconds(T, ctx.settings.crypto.settleAvgSec ?? 0);
  const args = { S0: spot.price, lo: range[0], hi: range[1], T: Teff, nu };
  const p = probCrypto({ ...args, sigma });
  const a = probCrypto({ ...args, sigma: sigma * 0.8 }), b = probCrypto({ ...args, sigma: sigma * 1.3 });
  const se = Math.max(0.02, (Math.max(p, a, b) - Math.min(p, a, b)) / 3 + (T > 6 * 3600 ? 0.02 : 0) + Math.min(0.03, disp * 10));
  const ok = age < 20 && disp <= 0.004;
  return {
    family: 'crypto', p, se, tradeable: ok,
    note: ok ? '' : age >= 20 ? 'spot price stale' : `price feeds disagree by ${(disp * 100).toFixed(2)}% — not trading until they agree`,
    features: { coin: cls.coin, spot: spot.price, src: spot.src, venues: spot.venues?.length ?? 1, venueSpread: +(disp * 100).toFixed(3), hoursLeft: +(T / 3600).toFixed(2), annVol: +(sigma * Math.sqrt(31536000)).toFixed(3), tailDof: +nu.toFixed(1), volLearned: !!volInfo.learned, volMix: volInfo.parts ? volInfo.parts.map((p) => `${p.name}:${p.w}`).join(' ') : undefined, realisedVol: +(volInfo.realised * Math.sqrt(31536000)).toFixed(3), impliedVol: volInfo.iv ? +volInfo.iv.toFixed(3) : null, lo: range[0], hi: range[1] },
  };
}
