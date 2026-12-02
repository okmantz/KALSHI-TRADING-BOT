// research.js — the research dashboard's numbers. Pure functions over the engine's own records (no network, no DOM), so the browser page,
// the headless runner (`npm run research`) and the tests all show exactly the same thing.
//
// Twelve metrics, each answering one plain question. Every one reports `n` (how much data is behind it) and `ok` (enough to read at all) —
// a number from 12 samples is shown, but never dressed up as a verdict.
//
//  1  Brier Skill Score       does the model beat the market's own probability?          (>0 yes)
//  2  Log Loss                how good are the probability estimates, harshly scored?    (lower is better; compare with the market's)
//  3  Calibration Error       when it says 70%, does 70% happen?                         (expected calibration error, lower is better)
//  4  Closing Line Value      did we buy at a better price than the market ended at?     (¢ per contract; >0 yes)
//  5  Net EV Accuracy         did the profit we predicted show up?                       (realised ÷ predicted, with a z-score)
//  6  Execution Slippage      how much did actually trading cost versus the plan?        (¢ per contract and % of theoretical edge)
//  7  Return on Capital       profit per dollar actually deployed, per year of capital    (%)
//  8  Risk-adjusted Return    does the profit justify the swings?                         (Sharpe, Sortino, Calmar)
//  9  Maximum Drawdown        worst peak-to-trough fall                                    (%)
// 10  Edge Decay              does an edge last, or has the crowd closed it by the time we trade?  (half-life, hours)
// 11  Model Drift             is a model getting worse than it used to be?                (recent vs earlier skill + Page-Hinkley alarm)
// 12  Opportunity Capture     of the bets that qualified, how many did we actually take?  (%)

import { brierOf, logLossOf, calibrationError, brierSkill, pageHinkley } from './ml.js';
import { dailySharpe } from './analytics.js';
import { maxDrawdown, isNum, mean, std } from './util.js';

const DAY = 86_400_000;
const pickP = (r) => (isNum(r.pCal) ? r.pCal : r.pRaw);
const byTickerLatest = (rows) => { const m = new Map(); for (const r of rows) { const o = m.get(r.ticker); if (!o || r.ts > o.ts) m.set(r.ticker, r); } return [...m.values()]; };

/** metrics 1–3 and 11 from logged predictions. One row per ticker (the last logged look), so a market watched all day counts once. */
export function forecastQuality(preds, { family = null } = {}) {
  const rows = byTickerLatest(preds.filter((r) => (r.result === 0 || r.result === 1) && isNum(r.q) && isNum(r.pRaw) && (!family || r.family === family)));
  const n = rows.length;
  if (!n) return { n: 0, ok: false };
  const bm = mean(rows.map((r) => brierOf(pickP(r), r.result))), bk = mean(rows.map((r) => brierOf(r.q, r.result)));
  const lm = mean(rows.map((r) => logLossOf(pickP(r), r.result))), lk = mean(rows.map((r) => logLossOf(r.q, r.result)));
  const raw = mean(rows.map((r) => brierOf(r.pRaw, r.result)));
  const cal = calibrationError(rows.map((r) => ({ p: pickP(r), y: r.result })), 10), calMkt = calibrationError(rows.map((r) => ({ p: r.q, y: r.result })), 10);
  return {
    n, ok: n >= 30,
    brierModel: bm, brierMarket: bk, bss: brierSkill(bm, bk), bssUncalibrated: brierSkill(raw, bk),
    logLossModel: lm, logLossMarket: lk, logLossGain: lk - lm,
    ece: cal.ece, mce: cal.mce, eceMarket: calMkt.ece, bins: cal.bins,
  };
}

/** metric 11: drift. Compare the model's edge over the market in the recent third of its history with the earlier two thirds; Page-Hinkley watches the running difference. */
export function modelDrift(preds, family = null) {
  const rows = byTickerLatest(preds.filter((r) => (r.result === 0 || r.result === 1) && isNum(r.q) && isNum(r.pRaw) && (!family || r.family === family))).sort((a, b) => a.closeMs - b.closeMs);
  const n = rows.length;
  if (n < 30) return { n, ok: false, alarm: false };
  const gain = rows.map((r) => brierOf(r.q, r.result) - brierOf(pickP(r), r.result)); // >0 = model better than market on that market
  const cut = Math.floor(n * (2 / 3));
  const early = gain.slice(0, cut), late = gain.slice(cut);
  const se = Math.sqrt(std(early) ** 2 / early.length + std(late) ** 2 / late.length) || 1e-9;
  const ph = pageHinkley(gain, { delta: 0.002, lambda: 0.12 });
  const z = (mean(late) - mean(early)) / se;
  return { n, ok: true, earlyGain: mean(early), lateGain: mean(late), change: mean(late) - mean(early), z, alarm: ph.alarm && mean(late) < mean(early), phStat: ph.stat, at: ph.at >= 0 ? rows[ph.at].closeMs : null, deteriorating: z < -1.5 && mean(late) < mean(early) };
}

/** metric 4: closing-line value for closed trades whose market closing quote was captured. YES: close − entry. NO: (1−close) − entry. */
export function closingLineValue(trades, preds) {
  const close = new Map();
  for (const r of preds) if (isNum(r.qClose)) close.set(r.ticker, r.qClose);
  const rows = [];
  for (const t of trades) {
    const qc = close.get(t.ticker);
    if (!isNum(qc) || !t.count || t.side === 'basket') continue;
    const entry = isNum(t.c0) ? t.c0 : t.avgIn; // price paid, fees included
    const price = t.side === 'yes' ? qc : 1 - qc;
    rows.push({ clv: price - entry, w: t.count, family: t.family });
  }
  if (!rows.length) return { n: 0, ok: false };
  const W = rows.reduce((s, r) => s + r.w, 0), m = rows.reduce((s, r) => s + r.clv * r.w, 0) / W;
  return { n: rows.length, ok: rows.length >= 20, clv: m, beat: rows.filter((r) => r.clv > 0).length / rows.length, se: rows.length > 1 ? std(rows.map((r) => r.clv)) / Math.sqrt(rows.length) : NaN };
}

/** metric 5: net EV accuracy. Predicted profit of a trade = count × (model probability of its side − what it cost, fees in). */
export function netEvAccuracy(trades) {
  const rows = trades.filter((t) => isNum(t.p0) && t.count > 0 && t.side !== 'basket' && isNum(t.avgIn) && t.avgIn > 0);
  if (!rows.length) return { n: 0, ok: false };
  let pred = 0, real = 0, varSum = 0;
  for (const t of rows) { pred += t.count * (t.p0 - t.avgIn); real += t.pnl; varSum += t.count * t.count * t.p0 * (1 - t.p0); }
  const z = varSum > 0 ? (real - pred) / Math.sqrt(varSum) : 0;
  return { n: rows.length, ok: rows.length >= 30, predicted: pred, realised: real, ratio: pred > 0 ? real / pred : NaN, gap: real - pred, z };
}

/** metric 6: execution slippage — what the fill cost beyond the price and fee the plan was built on (positive = worse than plan). */
export function executionSlippage(trades) {
  const rows = trades.filter((t) => isNum(t.c0) && isNum(t.avgIn) && t.count > 0 && t.side !== 'basket');
  if (!rows.length) return { n: 0, ok: false };
  const W = rows.reduce((s, t) => s + t.count, 0), slip = rows.reduce((s, t) => s + (t.avgIn - t.c0) * t.count, 0) / W;
  const edgePlan = rows.filter((t) => isNum(t.p0)).reduce((s, t) => s + (t.p0 - t.c0) * t.count, 0) / W;
  return { n: rows.length, ok: rows.length >= 20, perContract: slip, shareOfEdge: edgePlan > 0 ? slip / edgePlan : NaN, plannedEdge: edgePlan, dollars: slip * W };
}

/** metrics 7–9: money. Capital-days = Σ cost × days held, so a dollar tied up for a week counts seven times a dollar tied up for a day. */
export function moneyMetrics(trades, equityHistory = [], startBankroll = null) {
  const rows = trades.filter((t) => t.cost > 0);
  const pnl = rows.reduce((s, t) => s + t.pnl, 0), cost = rows.reduce((s, t) => s + t.cost, 0);
  const capDays = rows.reduce((s, t) => s + t.cost * Math.max(0.02, ((t.closedAt || 0) - (t.openedAt || 0)) / DAY), 0);
  const eq = equityHistory.map((e) => e[1]);
  const dd = eq.length > 5 ? maxDrawdown(eq) : NaN;
  const sharpe = equityHistory.length > 5 ? dailySharpe(equityHistory) : NaN;
  // Sortino: only the downside days count as risk
  const byDay = new Map();
  for (const [ts, e] of equityHistory) byDay.set(new Date(ts).toISOString().slice(0, 10), e);
  const days = [...byDay.values()], rets = [];
  for (let i = 1; i < days.length; i++) if (days[i - 1] > 0) rets.push(days[i] / days[i - 1] - 1);
  const down = rets.filter((r) => r < 0), dsd = down.length ? Math.sqrt(down.reduce((s, r) => s + r * r, 0) / rets.length) : NaN;
  const sortino = rets.length >= 5 && dsd > 0 ? (mean(rets) / dsd) * Math.sqrt(365) : NaN;
  const span = equityHistory.length > 1 ? (equityHistory[equityHistory.length - 1][0] - equityHistory[0][0]) / DAY : 0;
  const first = equityHistory[0]?.[1] ?? startBankroll, last = equityHistory[equityHistory.length - 1]?.[1];
  const totalRet = isNum(first) && first > 0 && isNum(last) ? last / first - 1 : NaN;
  const annRet = span >= 3 && isNum(totalRet) ? Math.pow(Math.max(1e-6, 1 + totalRet), 365 / span) - 1 : NaN;
  const calmar = isNum(annRet) && dd > 0 ? annRet / dd : NaN;
  return {
    n: rows.length, ok: rows.length >= 20 && span >= 3, pnl, deployed: cost,
    roi: cost > 0 ? pnl / cost : NaN, // profit per dollar of stake
    rocAnnual: capDays > 0 ? (pnl / capDays) * 365 : NaN, // profit per dollar of capital, per year of holding it
    sharpe, sortino, calmar, annRet, totalRet, maxDrawdown: dd, spanDays: span,
  };
}

/**
 * metric 10: edge decay. For each market we logged repeatedly, how big was the model's gap to the market at first sight, and how big later?
 * Edge is measured in the direction of the FIRST look (so a gap that flips sign counts as gone). The half-life comes from the slope of
 * ln(edge ratio) on hours since first sight (through the origin); `closed` is the share of first-look edges that shrank by at least half.
 */
export function edgeDecay(preds, { minEdge = 0.04 } = {}) {
  const by = new Map();
  for (const r of preds) { if (!isNum(r.q) || !isNum(pickP(r))) continue; (by.get(r.ticker) || by.set(r.ticker, []).get(r.ticker)).push(r); }
  const pts = [];
  const buckets = [[0, 1], [1, 3], [3, 6], [6, 12], [12, 1e9]].map(([a, b]) => ({ a, b, e: [] }));
  let firsts = 0, closed = 0;
  for (const rows of by.values()) {
    if (rows.length < 2) continue;
    rows.sort((x, y) => x.ts - y.ts);
    const f = rows[0], e0 = pickP(f) - f.q;
    if (Math.abs(e0) < minEdge) continue;
    const dir = Math.sign(e0);
    firsts++;
    const last = rows[rows.length - 1];
    if ((pickP(last) - last.q) * dir <= Math.abs(e0) / 2) closed++;
    for (const r of rows.slice(1)) {
      const hrs = (r.ts - f.ts) / 3_600_000, ratio = ((pickP(r) - r.q) * dir) / Math.abs(e0);
      pts.push({ hrs, ratio });
      const b = buckets.find((x) => hrs >= x.a && hrs < x.b); if (b) b.e.push(ratio);
    }
  }
  if (firsts < 8 || pts.length < 20) return { n: firsts, ok: false };
  // ln(ratio) = −λ·t  →  λ = −Σ t·ln(r) / Σ t²  (ratios clipped into [0.05, 1.5] so a sign flip is "almost gone", not −∞)
  let sxy = 0, sxx = 0;
  for (const p of pts) { sxy += p.hrs * Math.log(Math.min(1.5, Math.max(0.05, p.ratio))); sxx += p.hrs * p.hrs; }
  const lambda = sxx > 0 ? Math.max(0, -sxy / sxx) : 0;
  return { n: firsts, ok: true, halfLifeHrs: lambda > 1e-6 ? Math.LN2 / lambda : Infinity, closedShare: closed / firsts, curve: buckets.filter((b) => b.e.length).map((b) => ({ from: b.a, to: b.b === 1e9 ? null : b.b, kept: mean(b.e), n: b.e.length })) };
}

/** metric 12: of the bets that met every test, how many were actually placed (or placed on the proving ground)? */
export function opportunityCapture(opp) {
  const arr = [...(opp instanceof Map ? opp.values() : opp || [])];
  if (!arr.length) return { n: 0, ok: false };
  const taken = arr.filter((o) => o.taken).length;
  const fam = {};
  for (const o of arr) { const k = (fam[o.f] ||= { n: 0, taken: 0 }); k.n++; if (o.taken) k.taken++; }
  return { n: arr.length, ok: arr.length >= 20, taken, capture: taken / arr.length, byFamily: fam };
}

const rowsOf = (ledger) => (ledger?.closedTrades ? ledger.closedTrades() : []).filter((t) => t.family !== 'arb');

/**
 * The whole dashboard in one object. `engine` supplies: preds, ledger (active book), ledgers.paper, opp, calib, fc, s.
 * Families are listed with their own forecast-quality line so the weak one is visible, not averaged away.
 */
export function researchReport(engine) {
  const preds = engine.preds || [], ledger = engine.ledger;
  const trades = rowsOf(ledger);
  const fams = [...new Set(preds.map((r) => r.family).filter(Boolean))].sort();
  const overall = forecastQuality(preds);
  const money = moneyMetrics(trades, ledger?.equityHistory || [], ledger?.startBankroll);
  const out = {
    asOf: engine.now ? engine.now() : Date.now(),
    mode: engine.s?.mode,
    bss: overall, // metrics 1–3
    clv: closingLineValue(trades, preds), // 4
    netEv: netEvAccuracy(trades), // 5
    slippage: executionSlippage(trades), // 6
    money, // 7–9
    decay: edgeDecay(preds), // 10
    drift: modelDrift(preds), // 11
    capture: opportunityCapture(engine.opp), // 12
    families: fams.map((f) => ({ family: f, quality: forecastQuality(preds, { family: f }), drift: modelDrift(preds, f), trades: ledger?.stats ? ledger.stats((t) => t.family === f) : null })),
    calibration: engine.calib?.summary ? engine.calib.summary() : null,
  };
  out.verdict = verdict(out);
  return out;
}

/** a plain-language read of the report: what is working, what is not, what is still unknown */
export function verdict(r) {
  const lines = [];
  const add = (tone, text) => lines.push({ tone, text });
  const q = r.bss;
  if (!q.n) add('info', 'No settled predictions yet — every metric below fills in as markets settle. Nothing here is a verdict until it has data.');
  else if (!q.ok) add('info', `Only ${q.n} settled predictions so far; the forecast metrics are shown but are too noisy to judge.`);
  else if (q.bss > 0.02) add('good', `The model's probabilities beat the market's by ${(q.bss * 100).toFixed(1)}% (Brier skill) over ${q.n} markets.`);
  else if (q.bss > -0.005) add('warn', `The model is about as good as the market price (skill ${(q.bss * 100).toFixed(1)}%) — no demonstrated edge from forecasts yet.`);
  else add('bad', `The model has been worse than the market price (skill ${(q.bss * 100).toFixed(1)}%). The engine is sizing it down automatically.`);
  if (q.ok && isNum(q.ece) && q.ece > 0.06) add('warn', `Confidence does not match reality: calibration error ${(q.ece * 100).toFixed(1)} points.`);
  if (r.clv.ok) add(r.clv.clv > 0 ? 'good' : 'warn', `Entries ${r.clv.clv > 0 ? 'beat' : 'trailed'} the closing price by ${(Math.abs(r.clv.clv) * 100).toFixed(1)}¢ per contract on average — the most reliable early sign of a real edge.`);
  if (r.netEv.ok && isNum(r.netEv.ratio)) add(r.netEv.ratio >= 0.6 ? 'good' : 'warn', `Realised profit is ${(r.netEv.ratio * 100).toFixed(0)}% of what the model predicted (${r.netEv.z >= 0 ? '+' : ''}${r.netEv.z.toFixed(1)} standard errors).`);
  if (r.slippage.ok && isNum(r.slippage.shareOfEdge) && r.slippage.shareOfEdge > 0.25) add('warn', `Execution is eating ${(r.slippage.shareOfEdge * 100).toFixed(0)}% of the planned edge — consider maker orders or a tighter spread limit.`);
  if (r.drift.ok && r.drift.deteriorating) add('bad', 'Model drift: skill over the most recent markets is clearly below its earlier level.');
  if (r.decay.ok && isFinite(r.decay.halfLifeHrs) && r.decay.halfLifeHrs < 2) add('info', `Edges fade fast (half-life ${r.decay.halfLifeHrs.toFixed(1)} h) — speed matters more than size here.`);
  if (r.capture.ok && r.capture.capture < 0.5) add('info', `Only ${(r.capture.capture * 100).toFixed(0)}% of qualifying bets were taken — limits, confirmation, or the proving ground are holding the rest back.`);
  return lines;
}

/** flat rows for CSV / the runner */
export function reportRows(r) {
  const f = (x, d = 4) => (isNum(x) ? +x.toFixed(d) : null);
  return [
    ['Brier Skill Score', f(r.bss.bss), r.bss.n], ['Log Loss (model)', f(r.bss.logLossModel), r.bss.n], ['Log Loss (market)', f(r.bss.logLossMarket), r.bss.n],
    ['Calibration Error', f(r.bss.ece), r.bss.n], ['Closing Line Value ($/contract)', f(r.clv.clv), r.clv.n], ['Net EV Accuracy (realised/predicted)', f(r.netEv.ratio), r.netEv.n],
    ['Execution Slippage ($/contract)', f(r.slippage.perContract), r.slippage.n], ['Return on Capital (annualised)', f(r.money.rocAnnual), r.money.n],
    ['Sharpe', f(r.money.sharpe, 2), r.money.n], ['Sortino', f(r.money.sortino, 2), r.money.n], ['Calmar', f(r.money.calmar, 2), r.money.n], ['Maximum Drawdown', f(r.money.maxDrawdown), r.money.n],
    ['Edge Decay half-life (h)', isNum(r.decay.halfLifeHrs) && isFinite(r.decay.halfLifeHrs) ? f(r.decay.halfLifeHrs, 1) : null, r.decay.n], ['Model Drift (late − early Brier gain)', f(r.drift.change), r.drift.n], ['Opportunity Capture', f(r.capture.capture), r.capture.n],
  ];
}
