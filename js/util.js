// util.js — math, stats, and small helpers shared by every module (browser + Node).

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

export function num(v, fallback = NaN) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---------- normal distribution (West 2005 double-precision CDF) ----------
export function normCdf(x) {
  const xa = Math.abs(x);
  let c;
  if (xa > 37) c = 0;
  else {
    const e = Math.exp((-xa * xa) / 2);
    if (xa < 7.07106781186547) {
      let b = 0.0352624965998911 * xa + 0.700383064443688;
      b = b * xa + 6.37396220353165;
      b = b * xa + 33.912866078383;
      b = b * xa + 112.079291497871;
      b = b * xa + 221.213596169931;
      b = b * xa + 220.206867912376;
      c = e * b;
      b = 0.0883883476483184 * xa + 1.75566716318264;
      b = b * xa + 16.064177579207;
      b = b * xa + 86.7807322029461;
      b = b * xa + 296.564248779674;
      b = b * xa + 637.333633378831;
      b = b * xa + 793.826512519948;
      b = b * xa + 440.413735824752;
      c = c / b;
    } else {
      let b = xa + 0.65;
      b = xa + 4 / b;
      b = xa + 3 / b;
      b = xa + 2 / b;
      b = xa + 1 / b;
      c = e / b / 2.506628274631;
    }
  }
  return x > 0 ? 1 - c : c;
}
export const normPdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

// Acklam inverse normal CDF with one Halley refinement step
export function normInv(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  let x;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - pl) {
    const q = p - 0.5;
    const r = q * q;
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const e = normCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

// ---------- Student-t CDF via regularized incomplete beta ----------
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
function betacf(a, b, x) {
  const FPMIN = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-14) break;
  }
  return h;
}
function betai(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}
export function tCdf(t, nu) {
  const x = nu / (nu + t * t);
  const p = 0.5 * betai(nu / 2, 0.5, x);
  return t > 0 ? 1 - p : p;
}
/** CDF of a Student-t scaled to unit variance (nu > 2). */
export function tStdCdf(z, nu) {
  return tCdf(z * Math.sqrt(nu / (nu - 2)), nu);
}

// ---------- descriptive stats ----------
export const sum = (a) => a.reduce((s, x) => s + x, 0);
export const mean = (a) => (a.length ? sum(a) / a.length : NaN);
export function variance(a) {
  if (a.length < 2) return NaN;
  const m = mean(a);
  return sum(a.map((x) => (x - m) ** 2)) / (a.length - 1);
}
export const std = (a) => Math.sqrt(variance(a));
export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Wilson score interval for a binomial proportion. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** t-statistic of mean(a) against 0, optionally clustering observations (cluster = array of keys). */
export function tStat(values, clusters = null) {
  if (!values.length) return { n: 0, mean: NaN, se: NaN, t: NaN };
  if (!clusters) {
    const n = values.length;
    const m = mean(values);
    const se = Math.sqrt(variance(values) / n);
    return { n, mean: m, se, t: se > 0 ? m / se : 0 };
  }
  // cluster-robust: aggregate per cluster, t-test on cluster means weighted by size via sums
  const g = new Map();
  for (let i = 0; i < values.length; i++) {
    const k = clusters[i];
    const o = g.get(k) || { s: 0, n: 0 };
    o.s += values[i];
    o.n += 1;
    g.set(k, o);
  }
  const N = values.length;
  const m = mean(values);
  const G = g.size;
  if (G < 2) return { n: N, clusters: G, mean: m, se: NaN, t: 0 };
  // CR0 variance of the mean with small-sample factor G/(G-1)
  let acc = 0;
  for (const o of g.values()) acc += (o.s - o.n * m) ** 2;
  const se = Math.sqrt(((G / (G - 1)) * acc)) / N;
  return { n: N, clusters: G, mean: m, se, t: se > 0 ? m / se : 0 };
}

/** One-sided p-value for t>0 under normal approx (fine for G>=30) or t-dist when df given. */
export function pOneSided(t, df = Infinity) {
  if (!Number.isFinite(t)) return 1;
  return df === Infinity ? 1 - normCdf(t) : 1 - tCdf(t, df);
}

// ---------- RNG ----------
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function gauss(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
export function bootstrapMeanCI(values, { iters = 1000, alpha = 0.05, seed = 7 } = {}) {
  if (values.length < 2) return [NaN, NaN];
  const rng = mulberry32(seed);
  const n = values.length;
  const means = [];
  for (let i = 0; i < iters; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += values[Math.floor(rng() * n)];
    means.push(s / n);
  }
  return [quantile(means, alpha / 2), quantile(means, 1 - alpha / 2)];
}

// ---------- scoring rules ----------
export const brier = (p, y) => (p - y) ** 2;
export const logLoss = (p, y) => {
  const q = clamp(p, 1e-6, 1 - 1e-6);
  return -(y * Math.log(q) + (1 - y) * Math.log(1 - q));
};
export function reliability(preds, bins = 10) {
  // preds: [{p, y}]
  const out = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, n: 0, sp: 0, sy: 0 }));
  for (const { p, y } of preds) {
    const i = Math.min(bins - 1, Math.floor(p * bins));
    out[i].n++; out[i].sp += p; out[i].sy += y;
  }
  return out.map((b) => ({ ...b, meanP: b.n ? b.sp / b.n : null, freq: b.n ? b.sy / b.n : null }));
}

export function maxDrawdown(equity) {
  let peak = -Infinity, mdd = 0;
  for (const e of equity) {
    peak = Math.max(peak, e);
    if (peak > 0) mdd = Math.max(mdd, (peak - e) / peak);
  }
  return mdd;
}

// ---------- async helpers ----------
export async function pMap(items, fn, concurrency = 4, onProgress) {
  const out = new Array(items.length);
  let i = 0, done = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = { __error: e }; }
      done++;
      if (onProgress) onProgress(done, items.length);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------- formatting ----------
export const fmtUsd = (x, d = 2) => (isNum(x) ? (x < 0 ? '-$' : '$') + Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—');
export const fmtPct = (x, d = 1) => (isNum(x) ? (x * 100).toFixed(d) + '%' : '—');
export const fmtC = (x) => (isNum(x) ? Math.round(x * 100) + '¢' : '—');
export const fmtNum = (x, d = 2) => (isNum(x) ? x.toFixed(d) : '—');
export function fmtDur(ms) {
  if (!isNum(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 0) return 'closed';
  if (s < 90) return s + 's';
  if (s < 5400) return Math.round(s / 60) + 'm';
  if (s < 172800) return (s / 3600).toFixed(1) + 'h';
  return (s / 86400).toFixed(1) + 'd';
}
const _ymdf = new Map();
export function ymd(date, tz) {
  // YYYY-MM-DD of an instant in a given IANA tz
  let f = _ymdf.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); _ymdf.set(tz, f); }
  return f.format(date);
}

// ---------- time zones: NWS climate days run on LOCAL STANDARD TIME all year ----------
// Kalshi temperature markets settle on the NWS Daily Climate Report, whose "day" is midnight-to-midnight local STANDARD time.
// During daylight saving time that day runs from 1:00 am to 12:59 am on the wall clock, so a 12:30 am reading belongs to the PREVIOUS
// climate day. Ignoring this mis-assigns one hour of observations and forecasts every summer day (it matters most for lows).
const _tzf = new Map(), _tzStd = new Map(); // Intl formatters are slow to build: one per zone, and the standard offset once per zone-year
export function tzOffsetMs(tz, ms) {
  let f = _tzf.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); _tzf.set(tz, f); }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
export function stdOffsetMs(tz, ms) {
  const y = new Date(ms).getUTCFullYear(), k = tz + y;
  let v = _tzStd.get(k);
  if (v === undefined) { v = Math.min(tzOffsetMs(tz, Date.UTC(y, 0, 1, 12)), tzOffsetMs(tz, Date.UTC(y, 6, 1, 12))); _tzStd.set(k, v); }
  return v;
}
export const dstActive = (tz, ms) => tzOffsetMs(tz, ms) > stdOffsetMs(tz, ms);
/** the NWS climate day (YYYY-MM-DD, local standard time) a timestamp belongs to */
export const lstDate = (ts, tz) => new Date(ts + stdOffsetMs(tz, ts)).toISOString().slice(0, 10);
/** climate day of a wall-clock string 'YYYY-MM-DDTHH:MM' in `tz` (what Open-Meteo returns with timezone=tz) */
export function lstOfLocal(str, tz) {
  const date = str.slice(0, 10), hour = parseInt(str.slice(11, 13), 10) || 0;
  if (!dstActive(tz, Date.parse(date + 'T12:00:00Z'))) return date;
  return hour >= 1 ? date : new Date(Date.parse(date + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
}
/** [startMs, endMs) of a climate day */
export function climateDayWindow(date, tz) {
  const off = stdOffsetMs(tz, Date.parse(date + 'T12:00:00Z'));
  const start = Date.parse(date + 'T00:00:00Z') - off;
  return [start, start + 86_400_000];
}
