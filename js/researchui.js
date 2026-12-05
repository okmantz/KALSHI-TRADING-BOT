// researchui.js — the Research page: the twelve metrics from research.js, each with the plain question it answers.
import { h, card, kpi, table, icon } from './ui.js';
import { isNum } from './util.js';
import { researchReport } from './research.js';
import { tabbed } from './ui.js';
import { learningView } from './learnui.js';
import { sourcesPage } from './datapages.js';

const pct = (x, d = 1) => (isNum(x) ? (x * 100).toFixed(d) + '%' : '—');
const cents = (x) => (isNum(x) ? (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(1) + '¢' : '—');
const num = (x, d = 2) => (isNum(x) && isFinite(x) ? x.toFixed(d) : '—');
const tone = (good, ok = true) => (!ok ? 'muted' : good ? 'pos' : 'neg');

function scorecardView(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, r = researchReport(e);
    const b = r.bss, thin = (m) => (m.ok ? '' : ` · ${m.n} so far — too few to judge`);
    const cards = [
      kpi('Brier Skill Score', b.n ? pct(b.bss) : '—', 'Does the model beat the market’s own odds? Above 0% = yes.' + thin(b), tone(b.bss > 0, b.ok)),
      kpi('Log Loss', b.n ? num(b.logLossModel, 3) : '—', `Market: ${num(b.logLossMarket, 3)} · lower is better` + thin(b), tone(b.logLossGain > 0, b.ok)),
      kpi('Calibration Error', b.n ? pct(b.ece) : '—', 'When it says 70%, does 70% happen? Lower is better' + thin(b), tone(b.ece < 0.05, b.ok)),
      kpi('Closing Line Value', r.clv.n ? cents(r.clv.clv) : '—', `Did we buy cheaper than the final price? ${r.clv.n ? pct(r.clv.beat, 0) + ' of trades did' : ''}` + thin(r.clv), tone(r.clv.clv > 0, r.clv.ok)),
      kpi('Net EV Accuracy', r.netEv.n ? pct(r.netEv.ratio, 0) : '—', `Realised profit ÷ predicted profit${r.netEv.n ? ` (${num(r.netEv.z, 1)} σ)` : ''}` + thin(r.netEv), tone(r.netEv.ratio >= 0.6, r.netEv.ok)),
      kpi('Execution Slippage', r.slippage.n ? cents(-r.slippage.perContract) : '—', `Cost of trading versus the plan${isNum(r.slippage.shareOfEdge) ? ` · ${pct(r.slippage.shareOfEdge, 0)} of the edge` : ''}` + thin(r.slippage), tone(r.slippage.perContract <= 0.01, r.slippage.ok)),
      kpi('Return on Capital', r.money.n ? pct(r.money.rocAnnual, 0) : '—', 'Profit per dollar tied up, per year of holding it' + thin(r.money), tone(r.money.rocAnnual > 0, r.money.ok)),
      kpi('Risk-adjusted Return', isNum(r.money.sharpe) ? num(r.money.sharpe) : '—', `Sharpe · Sortino ${num(r.money.sortino)} · Calmar ${num(r.money.calmar)}` + thin(r.money), tone(r.money.sharpe > 1, r.money.ok)),
      kpi('Maximum Drawdown', isNum(r.money.maxDrawdown) ? pct(r.money.maxDrawdown) : '—', 'Worst peak-to-trough fall in the account' + thin(r.money), tone(r.money.maxDrawdown < 0.15, r.money.ok)),
      kpi('Edge Decay', r.decay.ok ? (isFinite(r.decay.halfLifeHrs) ? num(r.decay.halfLifeHrs, 1) + ' h' : 'no decay') : '—', `How fast the market closes the gap · ${r.decay.ok ? pct(r.decay.closedShare, 0) + ' closed' : r.decay.n + ' edges seen'}`, r.decay.ok ? tone(!(r.decay.halfLifeHrs < 2)) : 'muted'),
      kpi('Model Drift', r.drift.ok ? (r.drift.deteriorating ? 'worsening' : 'stable') : '—', r.drift.ok ? `Recent vs earlier skill: ${num(r.drift.change * 100, 2)} pts (z ${num(r.drift.z, 1)})` : `Needs 30 settled markets (${r.drift.n})`, r.drift.ok ? tone(!r.drift.deteriorating) : 'muted'),
      kpi('Opportunity Capture', r.capture.n ? pct(r.capture.capture, 0) : '—', `Qualifying bets actually taken${r.capture.n ? ` (${r.capture.taken}/${r.capture.n})` : ''}`, r.capture.ok ? tone(r.capture.capture >= 0.5) : 'muted'),
    ];
    const verdict = h('div', { class: 'stack' }, r.verdict.map((v) => h('div', { class: 'note ' + (v.tone === 'good' ? 'good' : v.tone === 'bad' ? 'bad' : v.tone === 'warn' ? 'warn' : '') }, icon(v.tone === 'good' ? 'check' : v.tone === 'info' ? 'info' : 'warn', 18), h('div', null, v.text))));
    const fam = table('research-fam', [
      { k: 'family', label: 'Model', v: (x) => x.family, r: (x) => x.family },
      { k: 'n', label: 'Settled', align: 'num', v: (x) => x.quality.n || 0, r: (x) => String(x.quality.n || 0) },
      { k: 'bss', label: 'Skill vs market', align: 'num', v: (x) => x.quality.bss ?? -9, r: (x) => (x.quality.n ? pct(x.quality.bss) : '—') },
      { k: 'll', label: 'Log loss', align: 'num', v: (x) => x.quality.logLossModel ?? 9, r: (x) => (x.quality.n ? num(x.quality.logLossModel, 3) : '—') },
      { k: 'ece', label: 'Calib. error', align: 'num', v: (x) => x.quality.ece ?? 9, r: (x) => (x.quality.n ? pct(x.quality.ece) : '—') },
      { k: 'drift', label: 'Drift', v: (x) => (x.drift.deteriorating ? 1 : 0), r: (x) => (x.drift.ok ? (x.drift.deteriorating ? 'worsening' : 'stable') : '—') },
      { k: 'roi', label: 'Trade ROI', align: 'num', v: (x) => x.trades?.roi ?? -9, r: (x) => (x.trades?.n ? pct(x.trades.roi) : '—') },
    ], r.families, { empty: 'Models appear here once they have logged predictions.' });
    const maps = Array.isArray(r.calibration) ? r.calibration : [];
    root.replaceChildren(
      card('Research', h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Twelve measures of whether the engine is actually good — judged only on markets that have settled. A small sample is shown but flagged; nothing here is a profit promise.'), verdict)),
      h('div', { class: 'kpis' }, cards),
      card('By model', fam, { sub: 'Each model on its own, so a weak one cannot hide behind a strong one.' }),
      card('Independent calibration', h('p', { class: 'muted' }, maps.length ? `${maps.length} calibration maps trained on ${e.calib.rows} settled predictions (per model, city/coin/league, market type and hours-to-settlement). A map is only used after it beats the raw probability on held-out markets.` : 'Calibration maps appear after the first settled predictions. Until then the raw model probability is used unchanged.')));
  };
  render();
  return { el: root, update: render };
}

/** Research hub: is it learning (live), how good is it (twelve metrics), and where every number comes from */
export function researchPage(A) {
  const t = tabbed([
    { id: 'learn', label: 'Learning', render: () => learningView(A) },
    { id: 'score', label: 'Scorecard', render: () => scorecardView(A) },
    { id: 'sources', label: 'Data sources', render: () => sourcesPage(A) },
  ], A.focus?.tab || A.tab.research || 'learn', (x) => { A.tab.research = x; });
  A.focus = null;
  return { el: t.el, update: () => t.update() };
}
