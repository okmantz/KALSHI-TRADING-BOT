// analytics.js — prediction scoring (Brier, log loss, calibration), the live-trading gate, and performance stats.

import { brier, logLoss, reliability, mean, std, pOneSided, isNum } from './util.js';

/**
 * Score logged predictions. preds: [{ticker,event,family,p,q,result(0|1)}]. Equal weight per ticker, clustered by event.
 * "Skill" = 1 - Brier(model)/Brier(market mid): positive means the model beat the price at the moment it was logged.
 */
export function scoreFamily(preds) {
  const resolved = preds.filter((x) => x.result === 0 || x.result === 1);
  const byTicker = new Map();
  for (const x of resolved) {
    if (!isNum(x.q) || !isNum(x.p)) continue;
    const o = byTicker.get(x.ticker) || { event: x.event, bm: [], bk: [], lm: [], lk: [] };
    o.bm.push(brier(x.p, x.result)); o.bk.push(brier(x.q, x.result));
    o.lm.push(logLoss(x.p, x.result)); o.lk.push(logLoss(x.q, x.result));
    byTicker.set(x.ticker, o);
  }
  const perEvent = new Map();
  let sbm = 0, sbk = 0, slm = 0, slk = 0;
  for (const o of byTicker.values()) {
    const bm = mean(o.bm), bk = mean(o.bk);
    sbm += bm; sbk += bk; slm += mean(o.lm); slk += mean(o.lk);
    const e = perEvent.get(o.event) || [];
    e.push(bk - bm);
    perEvent.set(o.event, e);
  }
  const d = [...perEvent.values()].map((a) => mean(a));
  const G = d.length;
  const t = G > 1 && std(d) > 0 ? mean(d) / (std(d) / Math.sqrt(G)) : 0;
  const T = byTicker.size;
  return {
    tickers: T, events: G, logged: preds.length, resolved: resolved.length,
    brierModel: T ? sbm / T : NaN, brierMarket: T ? sbk / T : NaN,
    logLossModel: T ? slm / T : NaN, logLossMarket: T ? slk / T : NaN,
    skill: sbk > 0 ? 1 - sbm / sbk : NaN, t, pValue: G > 1 ? pOneSided(t, G - 1) : 1,
  };
}

/** The statistical gate: may this model family trade live? */
export function gateStatus(family, preds, ledger, settings) {
  const g = settings.gate;
  const sc = scoreFamily(preds.filter((p) => p.family === family));
  const paper = ledger.stats((c) => c.family === family);
  const reasons = [];
  if (sc.events < g.minEvents) reasons.push(`need ${g.minEvents} settled events (have ${sc.events})`);
  if (!(sc.skill > 0)) reasons.push('no Brier skill vs market');
  if (!(sc.t >= g.minT)) reasons.push(`t=${sc.t.toFixed(2)} < ${g.minT}`);
  if (paper.n < g.minPaperTrades) reasons.push(`need ${g.minPaperTrades} closed trades (have ${paper.n})`);
  else if (!(paper.roi > g.minRoi)) reasons.push(`ROI ${(paper.roi * 100).toFixed(1)}% not above ${(g.minRoi * 100).toFixed(0)}%`);
  return { family, pass: reasons.length === 0, reasons, score: sc, paper };
}

export const FAMILIES = ['weather', 'rain', 'snow', 'crypto', 'finance', 'sports', 'politics', 'calibration'];

export function calibrationCurve(preds, bins = 10) {
  return reliability(preds.filter((x) => (x.result === 0 || x.result === 1) && isNum(x.p)).map((x) => ({ p: x.p, y: x.result })), bins);
}

/** group closed trades by key → stats */
export function groupStats(ledger, keyFn) {
  const keys = [...new Set(ledger.closed.map(keyFn))];
  return keys.map((k) => ({ key: k, ...ledger.stats((c) => keyFn(c) === k) })).sort((a, b) => b.pnl - a.pnl);
}

export function dailySharpe(equityHistory) {
  const byDay = new Map();
  for (const [ts, eq] of equityHistory) byDay.set(new Date(ts).toISOString().slice(0, 10), eq);
  const eqs = [...byDay.values()];
  const rets = [];
  for (let i = 1; i < eqs.length; i++) if (eqs[i - 1] > 0) rets.push(eqs[i] / eqs[i - 1] - 1);
  if (rets.length < 5 || !(std(rets) > 0)) return NaN;
  return (mean(rets) / std(rets)) * Math.sqrt(365);
}

export function drawdownSeries(equityHistory) {
  let peak = -Infinity;
  return equityHistory.map(([ts, e]) => { peak = Math.max(peak, e); return [ts, peak > 0 ? -(peak - e) / peak : 0]; });
}
