// calibrator.js — independently trained probability calibration, per model family / city-coin-league / market type / lead time.
//
// Why: a model's raw probability is only useful if "70%" really wins ~70% of the time — and that is rarely equally true at 24 h and at
// 6 h to settlement, or for a point-spread and a moneyline, or in Denver and in Miami. The book learns a separate correction for each
// of those slices from the bot's own settled predictions (raw model probability vs what actually happened), and falls back through
// coarser slices when a fine one has too little data:
//
//     family | sub | market-type | lead bucket   →   family | sub | lead   →   family | lead   →   family   →   identity
//
// Safety: every map is Platt scaling ridge-shrunk toward "no change"; it must beat the raw probability on a time-ordered hold-out
// (last 30% of its own history) before it is used at all; and its effect is blended with the raw probability by n/(n+K), so a few
// lucky or unlucky games can never swing a forecast. With no history the book is the identity — it never invents information.

import { plattFit, plattApply, logLossOf, calibrationError, meanLogLoss } from './ml.js';
import { clamp, isNum } from './util.js';

/** hours-to-settlement buckets: forecast skill at 24 h is not the same as at 6 h */
export const LEAD_EDGES = [1, 3, 6, 12, 24, 48, 96];
export function leadBucket(h) {
  if (!isNum(h) || h < 0) return 'L?';
  for (let i = 0; i < LEAD_EDGES.length; i++) if (h < LEAD_EDGES[i]) return `L${i}`;
  return `L${LEAD_EDGES.length}`;
}
export const leadLabel = (b) => { const i = +String(b).slice(1); if (!Number.isFinite(i)) return '?'; const lo = i === 0 ? 0 : LEAD_EDGES[i - 1], hi = LEAD_EDGES[i]; return hi === undefined ? `${lo}h+` : `${lo}–${hi}h`; };

const rowLead = (r) => (isNum(r.leadH) ? r.leadH : isNum(r.closeMs) && isNum(r.ts) ? (r.closeMs - r.ts) / 3_600_000 : NaN);
const rowP = (r) => (isNum(r.pRaw) ? r.pRaw : r.p);

export class CalibrationBook {
  constructor(cfg = {}) {
    this.cfg = { minN: 30, holdout: 0.3, k: 60, minGain: 0.0005, lambda: 3, ...cfg };
    this.maps = new Map(); // key → { a, b, n, gain, ece0, ece1 }
    this.fittedAt = 0;
    this.rows = 0;
  }

  static keys(family, sub, mkt, bucket) {
    const out = [];
    if (sub && mkt) out.push(`${family}|${sub}|${mkt}|${bucket}`);
    if (sub) out.push(`${family}|${sub}|${bucket}`);
    out.push(`${family}|${bucket}`, `${family}`);
    return out;
  }

  /** train from logged predictions (rows with a 0/1 result); one row per ticker per lead bucket (the latest in it) */
  fit(preds, now = Date.now()) {
    const best = new Map(); // ticker|bucket → row
    for (const r of preds) {
      if (!(r.result === 0 || r.result === 1) || !isNum(rowP(r)) || !r.family) continue;
      const b = leadBucket(rowLead(r));
      const k = `${r.ticker}|${b}`, prev = best.get(k);
      if (!prev || r.ts > prev.ts) best.set(k, { ...r, _b: b });
    }
    const groups = new Map();
    const add = (key, r) => { let g = groups.get(key); if (!g) groups.set(key, (g = [])); g.push(r); };
    for (const r of best.values()) for (const key of CalibrationBook.keys(r.family, r.sub, r.mkt, r._b)) add(key, r);
    const maps = new Map();
    for (const [key, rows] of groups) {
      if (rows.length < this.cfg.minN) continue;
      rows.sort((a, b) => a.ts - b.ts);
      const cut = Math.max(10, Math.floor(rows.length * (1 - this.cfg.holdout)));
      const train = rows.slice(0, cut).map((r) => ({ p: clamp(rowP(r), 0.01, 0.99), y: r.result })), test = rows.slice(cut).map((r) => ({ p: clamp(rowP(r), 0.01, 0.99), y: r.result }));
      if (test.length < 8) continue;
      const m0 = plattFit(train, { lambda: this.cfg.lambda });
      const ll0 = meanLogLoss(test), ll1 = meanLogLoss(test.map((r) => ({ p: plattApply(m0, r.p), y: r.y })));
      const gain = ll0 - ll1;
      if (!(gain > this.cfg.minGain)) continue; // does not beat the raw probability out of sample → not used
      const all = rows.map((r) => ({ p: clamp(rowP(r), 0.01, 0.99), y: r.result }));
      const m = plattFit(all, { lambda: this.cfg.lambda });
      maps.set(key, { a: m.a, b: m.b, n: rows.length, gain, ece0: calibrationError(all).ece, ece1: calibrationError(all.map((r) => ({ p: plattApply(m, r.p), y: r.y }))).ece });
    }
    this.maps = maps; this.fittedAt = now; this.rows = best.size;
    return this;
  }

  /** calibrate one raw probability. Returns { p, level, key, n, w } — w = how much of the correction was applied (0 … 1) */
  apply({ family, sub = null, mkt = null, leadH = NaN, p }) {
    if (!isNum(p)) return { p, level: 'none', key: null, n: 0, w: 0 };
    const b = leadBucket(leadH);
    for (const key of CalibrationBook.keys(family, sub, mkt, b)) {
      const m = this.maps.get(key);
      if (!m) continue;
      const w = m.n / (m.n + this.cfg.k);
      const pc = plattApply(m, clamp(p, 0.01, 0.99));
      return { p: clamp((1 - w) * p + w * pc, 0.001, 0.999), level: key.split('|').length === 1 ? 'family' : key, key, n: m.n, w };
    }
    return { p, level: 'none', key: null, n: 0, w: 0 };
  }

  summary() {
    return [...this.maps.entries()].map(([key, m]) => ({ key, n: m.n, a: +m.a.toFixed(3), b: +m.b.toFixed(3), gain: +m.gain.toFixed(4), ece0: m.ece0, ece1: m.ece1 })).sort((x, y) => y.n - x.n);
  }
  toJSON() { return { cfg: this.cfg, fittedAt: this.fittedAt, rows: this.rows, maps: [...this.maps.entries()] }; }
  static from(o) { const b = new CalibrationBook(o?.cfg); if (o?.maps) { b.maps = new Map(o.maps); b.fittedAt = o.fittedAt || 0; b.rows = o.rows || 0; } return b; }
}

/** reliability of logged predictions by lead bucket — shows that skill depends on how close to settlement the forecast is */
export function accuracyByLead(preds, { family = null, field = 'pRaw' } = {}) {
  const by = new Map();
  for (const r of preds) {
    if (family && r.family !== family) continue;
    if (!(r.result === 0 || r.result === 1)) continue;
    const p = isNum(r[field]) ? r[field] : rowP(r);
    if (!isNum(p)) continue;
    const b = leadBucket(rowLead(r));
    (by.get(b) || by.set(b, []).get(b)).push({ p, y: r.result, q: r.q });
  }
  const out = [];
  for (const [b, rows] of by) {
    const brier = rows.reduce((s, r) => s + (r.p - r.y) ** 2, 0) / rows.length;
    const withQ = rows.filter((r) => isNum(r.q));
    const bm = withQ.length ? withQ.reduce((s, r) => s + (r.q - r.y) ** 2, 0) / withQ.length : NaN;
    out.push({ bucket: b, label: leadLabel(b), n: rows.length, brier, brierMarket: bm, logLoss: rows.reduce((s, r) => s + logLossOf(clamp(r.p, 0.001, 0.999), r.y), 0) / rows.length, ece: calibrationError(rows).ece });
  }
  return out.sort((a, b) => +a.bucket.slice(1) - +b.bucket.slice(1));
}
