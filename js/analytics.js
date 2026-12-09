// analytics.js — prediction scoring (Brier, log loss, calibration), the live-trading gate, and performance stats.

import { brier, logLoss, reliability, mean, std, pOneSided, isNum } from './util.js';
import { replayLog } from './lab.js';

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

/**
 * The statistical gate: may this model family trade live at full size?
 * Evidence = logged predictions scored against the market price (live ones and Quick Learn replays of Kalshi's own settled history),
 * plus a profit test: the family's closed paper trades, topped up — when there are too few of them yet — by replaying its scored
 * predictions through the same entry rules (each replayed trade uses only the price and the model value from that moment).
 */
export function gateStatus(family, preds, ledger, settings) {
  const g = settings.gate;
  const mine = preds.filter((p) => p.family === family);
  const sc = scoreFamily(mine);
  const paper = ledger.stats((c) => c.family === family);
  let prof = { n: paper.n, roi: paper.roi, src: 'paper' };
  if (paper.n < g.minPaperTrades && mine.length) {
    const rp = replayLog(mine, settings);
    const cost = rp.trades.reduce((a, t) => a + t.cost, 0), pCost = paper.cost || 0;
    const n = paper.n + rp.n;
    const pnl = (paper.pnl || 0) + rp.total;
    prof = { n, roi: cost + pCost > 0 ? pnl / (cost + pCost) : 0, src: paper.n ? 'paper+replay' : 'replay', replay: rp.n };
  }
  const reasons = [];
  if (sc.events < g.minEvents) reasons.push(`need ${g.minEvents} settled events (have ${sc.events})`);
  if (!(sc.skill > 0)) reasons.push(sc.events ? 'not beating the market price yet' : 'no settled predictions yet');
  else if (!(sc.t >= g.minT)) reasons.push(`beats the market, not yet significant (t=${sc.t.toFixed(2)}, needs ${g.minT})`);
  if (prof.n < g.minPaperTrades) reasons.push(`need ${g.minPaperTrades} test trades (have ${prof.n})`);
  else if (!(prof.roi > g.minRoi)) reasons.push(`test-trade ROI ${(prof.roi * 100).toFixed(1)}% not above ${(g.minRoi * 100).toFixed(0)}%`);
  return { family, pass: reasons.length === 0, reasons, score: sc, paper: { ...paper, n: prof.n, roi: prof.roi, src: prof.src } };
}

export const FAMILIES = ['weather', 'rain', 'snow', 'crypto', 'finance', 'sports', 'politics', 'elections', 'economics', 'culture', 'techsci', 'world', 'calibration'];
/** plain-English names for every model family (UI) */
export const FAMILY_LABEL = { weather: 'Temperature', rain: 'Rain', snow: 'Snow', crypto: 'Crypto', finance: 'Stocks & commodities', sports: 'Sports', politics: 'Politics', elections: 'Elections', economics: 'Economics', culture: 'Culture', techsci: 'Tech & Science', world: 'World', calibration: 'Price patterns', arb: 'Arbitrage', overnight: 'Overnight weather', tickfloor: 'Tick floor' };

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
