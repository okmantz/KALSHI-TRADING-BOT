// models/finance.js — stock-index, oil and gold price markets (S&P 500, Nasdaq-100, Dow, WTI crude, gold).
// Same idea as the crypto model: P(price at close lands in the market's range) from a fat-tailed (Student-t) return
// distribution — but the volatility comes from what professionals actually price: the matching implied-volatility index
// (VIX, VXN, VXD, OVX, GVZ) blended with recent realised volatility, and time is counted in TRADING time (a closed
// market does not move), with overnight/weekend gaps weighted by `finance.overnightVarShare`.
// Data: Yahoo Finance chart endpoint (free, no key). It does not allow browser requests, so this family works in the
// 24/7 runner (cli/run.mjs / GitHub Actions); in the dashboard it simply stays idle. These markets are heavily
// arbitraged, so the Edge Map keeps this family at probation size until its own settled results earn more.
// Settlement details (which print, which contract month) come from each market's rules text — the model only trades a
// market whose title/rules name the instrument it prices.

import { strikeToRange } from '../classify.js';
import { probLogT } from './crypto.js';
import { realisedBetween, tailDof } from './volplus.js';

export const ASSETS = {
  SPX: { name: 'S&P 500', yahoo: '^GSPC', vol: '^VIX', kind: 'equity', words: ['s&p 500', 's&p500', 'spx'] },
  NDX: { name: 'Nasdaq-100', yahoo: '^NDX', vol: '^VXN', kind: 'equity', words: ['nasdaq-100', 'nasdaq 100', 'ndx'] },
  DJI: { name: 'Dow Jones', yahoo: '^DJI', vol: '^VXD', kind: 'equity', words: ['dow jones', 'djia', 'dow '] },
  WTI: { name: 'WTI crude oil', yahoo: 'CL=F', vol: '^OVX', kind: 'future', words: ['wti', 'crude', 'oil'] },
  GOLD: { name: 'Gold', yahoo: 'GC=F', vol: '^GVZ', kind: 'future', words: ['gold'] },
};

/** which asset a series ticker belongs to (used by classify) */
export function assetForSeries(series) {
  const s = String(series || '').toUpperCase();
  if (/^KXINX/.test(s)) return 'SPX';
  if (/^KXNASDAQ100/.test(s)) return 'NDX';
  if (/^KXDOW/.test(s)) return 'DJI';
  if (/^KXWTI/.test(s)) return 'WTI';
  if (/^KXGOLD/.test(s)) return 'GOLD';
  return null;
}

// trading sessions in New York local minutes-of-day, by weekday (0 = Sunday)
const SESSIONS = {
  equity: { 1: [[570, 960]], 2: [[570, 960]], 3: [[570, 960]], 4: [[570, 960]], 5: [[570, 960]] },
  future: { 0: [[1080, 1440]], 1: [[0, 1020], [1080, 1440]], 2: [[0, 1020], [1080, 1440]], 3: [[0, 1020], [1080, 1440]], 4: [[0, 1020], [1080, 1440]], 5: [[0, 1020]] },
};
const FULL_DAY_MIN = { equity: 390, future: 1380 };
const BARS_PER_DAY = { equity: 78, future: 276 }; // 5-minute bars in one trading day

/** New York wall-clock offset from UTC (ms) at instant t — good to the hour across a 3-day horizon */
export function etOffsetMs(t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}

/**
 * How much of a normal trading day's variance lies between `now` and `close`, plus whether the market is open now.
 * Equities: open minutes / 390, plus `gapShare` of a day for every overnight/weekend gap crossed. Futures: open minutes / 1380.
 */
export function tradingDayFraction(now, close, kind, gapShare = 0.3) {
  if (!(close > now)) return { frac: 0, openNow: false, minutes: 0 };
  const off = etOffsetMs(now), sess = SESSIONS[kind], MS = 60_000;
  const L0 = now + off, L1 = close + off;
  let minutes = 0, gaps = 0, openNow = false;
  for (let day = Math.floor(L0 / 86400000); day <= Math.floor(L1 / 86400000); day++) {
    const dow = new Date(day * 86400000).getUTCDay();
    for (const [a, b] of sess[dow] || []) {
      const s = day * 86400000 + a * MS, e = day * 86400000 + b * MS;
      if (L0 >= s && L0 < e) openNow = true;
      const ov = Math.min(L1, e) - Math.max(L0, s);
      if (ov > 0) { minutes += ov / MS; if (kind === 'equity' && s > L0) gaps++; }
    }
  }
  return { frac: minutes / FULL_DAY_MIN[kind] + (kind === 'equity' ? gaps * gapShare : 0), openNow, minutes };
}

/** annualised realised vol from 5-minute bars (gaps between sessions are skipped, not counted as one huge move) */
export function realisedVol(bars, kind) {
  let ss = 0, n = 0;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].t - bars[i - 1].t > 6.5 * 60_000) continue;
    const r = Math.log(bars[i].c / bars[i - 1].c);
    if (Number.isFinite(r)) { ss += r * r; n++; }
  }
  return n >= 60 ? Math.sqrt((ss / n) * BARS_PER_DAY[kind] * 252) : null;
}

export async function financeVol(key, ctx) {
  const a = ASSETS[key], ck = `fvol|${key}`;
  const hit = ctx.cache.get(ck);
  if (hit && ctx.now() - hit.t < 300_000) return hit.val;
  const [px, vi] = await Promise.all([ctx.sources.yahooChart(a.yahoo, '5m', '5d'), ctx.sources.yahooChart(a.vol, '1d', '5d').catch(() => null)]);
  const rv = realisedVol(px.bars, a.kind);
  const ivRaw = vi?.bars?.length ? vi.bars[vi.bars.length - 1].c : vi?.price;
  const iv = Number.isFinite(ivRaw) && ivRaw > 3 && ivRaw < 250 ? ivRaw / 100 : null; // index points → decimal
  let ann = null, learned = false;
  if (iv && rv) ann = Math.max(0.5 * iv + 0.5 * rv, 0.7 * iv); else ann = iv || rv;
  // score implied vs realised against what the next hours actually did; once each has a record, the bias-corrected inverse-MSE mix replaces the fixed rule
  const book = ctx.vol;
  if (book && rv) {
    const k = Math.sqrt(BARS_PER_DAY[a.kind] * 252);
    book.record(`fin|${key}`, ctx.now(), { realized: rv / k, ...(iv ? { implied: iv / k } : {}) });
    book.evaluate(`fin|${key}`, ctx.now(), (t0, t1) => realisedBetween(px.bars, t0, t1, { perSecond: false }));
    const c = book.combine(`fin|${key}`, { realized: rv / k, ...(iv ? { implied: iv / k } : {}) });
    if (c.learned && Number.isFinite(c.val)) { ann = c.val * k; learned = true; }
  }
  const rets = []; for (let i = 1; i < px.bars.length; i++) if (px.bars[i].t - px.bars[i - 1].t <= 6.5 * 60_000) rets.push(Math.log(px.bars[i].c / px.bars[i - 1].c));
  const out = { ann, iv, rv, spot: px.price, spotTs: px.ts, learned, rets };
  ctx.cache.set(ck, { t: ctx.now(), val: out });
  return out;
}

export async function predictFinance(m, cls, ctx) {
  const a = ASSETS[cls.asset];
  const range = strikeToRange(m);
  if (!a || !range || !m.closeMs) return null;
  const text = `${m.title} ${m.subtitle} ${m.yesSub} ${m.rules}`.toLowerCase();
  const named = a.words.some((w) => text.includes(w));
  const cfg = ctx.settings.finance || {};
  const now = ctx.now();
  const vi = await financeVol(cls.asset, ctx);
  if (!vi?.ann || !Number.isFinite(vi.spot)) return null;
  const td = tradingDayFraction(now, m.closeMs, a.kind, cfg.overnightVarShare ?? 0.3);
  if (td.frac <= 0 || m.closeMs - now > 4 * 86400_000) return null;
  const sigmaAnn = vi.ann * (cfg.volMult ?? 1);
  const sdOf = (mult) => Math.max(sigmaAnn * mult * Math.sqrt(td.frac / 252), 1e-5);
  const nuFit = cfg.fitTails === false ? null : tailDof(vi.rets || [], Math.max(1, td.minutes / 5));
  const nu = nuFit ?? cfg.tailDof ?? 5;
  const args = { S0: vi.spot, lo: range[0], hi: range[1], nu };
  const p = probLogT({ ...args, sd: sdOf(1) });
  const lo = probLogT({ ...args, sd: sdOf(0.8) }), hi = probLogT({ ...args, sd: sdOf(1.3) });
  const ageMin = (now - vi.spotTs) / 60_000;
  const stale = td.openNow && ageMin > 25; // inside our idea of the session but the print is old → holiday or feed trouble
  const se = Math.max(0.03, (Math.max(p, lo, hi) - Math.min(p, lo, hi)) / 3 + 0.015);
  const tradeable = named && !stale;
  return {
    family: 'finance', p, se, tradeable,
    note: tradeable ? '' : !named ? `The market's text does not name ${a.name} — research only` : 'quote is stale (market closed or feed delayed)',
    features: { asset: cls.asset, spot: vi.spot, ageMin: +ageMin.toFixed(0), tradingHours: +(td.minutes / 60).toFixed(1), dayFrac: +td.frac.toFixed(2), annVol: +sigmaAnn.toFixed(3), tailDof: +nu.toFixed(1), volLearned: !!vi.learned, impliedVol: vi.iv ? +vi.iv.toFixed(3) : null, realisedVol: vi.rv ? +vi.rv.toFixed(3) : null, lo: range[0], hi: range[1], src: 'yahoo' },
  };
}
