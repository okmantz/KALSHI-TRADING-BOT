// explain.js — plain-English "why this trade" text built ONLY from the numbers the model actually used.
// Nothing here is invented: every sentence is a template over fields the prediction carried (features, prices, fees).

import { isNum } from './util.js';
import { sourcesFor } from './provenance.js';

const pct = (x) => (isNum(x) ? Math.round(x * 100) + '%' : '—');
const cents = (x) => (isNum(x) ? Math.round(x * 100) + '¢' : '—');
const usd = (x) => (isNum(x) ? '$' + Math.round(x).toLocaleString('en-US') : '—');
const sgnC = (x) => (isNum(x) ? (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(1) + '¢' : '—');

/** what the data says, in one or two sentences */
export function dataLines(c) {
  const f = c.features || {};
  switch (c.family) {
    case 'weather': {
      const lines = [`Forecast ${f.dir === 'low' ? 'low' : 'high'} for ${f.city} on ${f.date}: ${f.ensMean}°F average across forecast models${f.ensSd ? ` (they disagree by about ±${f.ensSd}°)` : ''}; typical forecast error here is ±${f.sigma}°.`];
      if (isNum(f.obs)) lines.push(`Already observed today: ${f.obs}°F — that part of the day is locked in.`);
      if (f.src) lines.push(`Data: ${String(f.src).replace(/\(\d+\)/g, '').split('+').join(', ')} via Open-Meteo / NWS.`);
      return lines;
    }
    case 'rain':
      return [`Rain on ${f.date} in ${f.city}: ${f.wet} of ${f.members} weather-model runs (GFS, ECMWF, ICON ensembles) put the day's total at ${f.thr}" or more. The raw ensemble share is treated as over-confident and blended with the market price.`];
    case 'crypto':
      return [`${f.coin} is ${usd(f.spot)} right now (${f.src || 'Coinbase'}) with ${f.hoursLeft}h left; volatility used is about ${isNum(f.annVol) ? Math.round(f.annVol * 100) : '—'}% a year${isNum(f.impliedVol) ? ` (options market expects ${Math.round(f.impliedVol * 100)}%, recent trading ${Math.round(f.realisedVol * 100)}%)` : ''}. This market needs the price ${Number.isFinite(f.lo) && Number.isFinite(f.hi) ? `between ${usd(f.lo)} and ${usd(f.hi)}` : Number.isFinite(f.lo) ? `above ${usd(f.lo)}` : `below ${usd(f.hi)}`}.`];
    case 'finance':
      return [`${f.asset} is ${isNum(f.spot) ? f.spot.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'} (quote ${f.ageMin ?? '—'} min old) with ${f.tradingHours}h of trading time left; volatility used is about ${isNum(f.annVol) ? Math.round(f.annVol * 100) : '—'}% a year${isNum(f.impliedVol) ? ` (the options market's own index says ${Math.round(f.impliedVol * 100)}%, recent trading ${isNum(f.realisedVol) ? Math.round(f.realisedVol * 100) + '%' : '—'})` : ''}. This market needs the level ${Number.isFinite(f.lo) && Number.isFinite(f.hi) ? `between ${f.lo.toLocaleString('en-US')} and ${f.hi.toLocaleString('en-US')}` : Number.isFinite(f.lo) ? `above ${f.lo.toLocaleString('en-US')}` : `below ${f.hi.toLocaleString('en-US')}`}.`];
    case 'sports':
      return [`${f.game} (${f.league}) — ${f.state === 'in' ? 'live' : f.state === 'post' ? 'final' : 'not started'}, score ${f.score}${f.detail ? `, ${f.detail}` : ''}. Win chance comes from the score, time left and pre-game odds (${f.prior || 'default'}) via ESPN.`];
    case 'calibration':
      return [`Learned rule "${f.rule}": in ${f.n} past settled markets this price band won ${isNum(f.ruleWin) ? pct(f.ruleWin) : '—'} of the time, and it held up on data it had not seen.`];
    case 'arb':
      return [c.note || 'Prices across related markets add up to a guaranteed profit.'];
    case 'tickfloor':
      return [c.note || 'The other side is bid at the 1¢ floor. In Kalshi\'s settled history those 1¢ longshots came true far less than 1 time in 100, so the 99¢ side is bought and held to settlement. Small profit per contract; a rare loss costs 99¢ a contract.'];
    default:
      return [c.note || 'Model estimate.'];
  }
}

/** full explanation for a candidate / position record */
export function explain(c) {
  const side = String(c.side || '').toUpperCase();
  const lines = dataLines(c);
  if (c.family !== 'arb') {
    lines.push(`The market sells ${side} at ${cents(c.price)}. The model puts the real chance at ${pct(c.pSide)}, so after the ${cents(c.fee1)} fee the edge is ${sgnC(c.evPoint)} per contract (${sgnC(c.evCons)} even after a safety margin).`);
  }
  return { headline: c.family === 'arb' ? 'Guaranteed-profit basket' : `${side} · ${pct(c.pSide)} chance to win`, lines };
}

/** snapshot stored with each position so exports stay meaningful after the market is gone */
export function buildWhy(c, { avg, fee, count } = {}) {
  // the explanation is text for humans: a model that left out a feature must never be able to stop an order (this runs inside Executor.submit)
  let ex;
  try { ex = explain(c); } catch { ex = { headline: `${String(c.side || '').toUpperCase()} · ${isNum(c.pSide) ? pct(c.pSide) : '—'} chance to win`, lines: [c.note || 'Model estimate.'] }; }
  return {
    headline: ex.headline, text: ex.lines.join(' '),
    modelWinProb: c.pSide, modelYes: c.p, modelRaw: c.pRaw, marketMid: c.q, bid: c.bid, ask: c.ask,
    price: avg ?? c.price, feePerContract: isNum(fee) && count ? fee / count : c.fee1, edgePoint: c.evPoint, edgeSafe: c.evCons,
    family: c.family, features: c.features || {}, note: c.note || '', sources: sourcesFor(c).map((x) => ({ role: x.role, name: x.name, url: x.url, used: x.used })),
  };
}
