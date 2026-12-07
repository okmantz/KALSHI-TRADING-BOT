// accuracyui.js — "Model accuracy": one question per strategy — are its odds better than Kalshi's own price?
import { h, card, kpi, pill, btn, note, table, cls, reliabilityChart, segmented, download, toCsv, empty } from './ui.js';
import { fmtPct, fmtNum, isNum } from './util.js';
import { FAMILIES, FAMILY_LABEL, scoreFamily, calibrationCurve } from './analytics.js';
import { fold, intro } from './uikit.js';

const label = (f) => FAMILY_LABEL[f] || f;

/** plain verdict for one strategy from its settled predictions */
export function verdictFor(score, need = 30) {
  if (!(score.events >= need)) return { key: 'wait', tone: '', title: 'Not enough results yet', text: `${score.events || 0} of ${need} finished events needed before judging it.` };
  if (score.skill > 0.01) return { key: 'good', tone: 'pos', title: 'Beating the market', text: `Its odds have been ${fmtPct(score.skill, 0)} more accurate than Kalshi's price.` };
  if (score.skill < -0.01) return { key: 'bad', tone: 'neg', title: 'Worse than the market', text: `Kalshi's price has been ${fmtPct(-score.skill, 0)} more accurate. The bot should not bet on this model's opinion.` };
  return { key: 'even', tone: 'warn', title: 'About the same as the market', text: 'No real edge yet. Matching the price loses money once fees are paid.' };
}

export function accuracyView(A) {
  const root = h('div', { class: 'stack' });
  const T = A.tab;
  const render = () => {
    const e = A.engine, need = e.s.gate?.minEvents ?? 30;
    const done = e.preds.filter((p) => p.result === 0 || p.result === 1);
    const rows = FAMILIES.map((f) => {
      const mine = e.preds.filter((p) => p.family === f);
      const sc = scoreFamily(done.filter((p) => p.family === f));
      return { f, logged: mine.length, ...sc, gate: e.gates[f], v: verdictFor(sc, need) };
    }).filter((r) => r.logged);
    const order = { good: 0, even: 1, bad: 2, wait: 3 };
    rows.sort((a, b) => order[a.v.key] - order[b.v.key] || b.events - a.events);
    const count = (k) => rows.filter((r) => r.v.key === k).length;
    if (!rows.some((r) => r.f === T.accFam)) T.accFam = [...rows].sort((a, b) => b.resolved - a.resolved)[0]?.f || 'weather';
    const fam = T.accFam, fpreds = done.filter((p) => p.family === fam);
    const bins = calibrationCurve(fpreds).filter((b) => b.n >= 5);
    const cal = e.s.weather.cal;
    root.replaceChildren(
      intro('Can the bot beat the price?', 'Kalshi\'s price is already a good guess. A strategy is only worth real money if its own odds turn out right more often than that price. This page keeps score on markets that have finished.'),
      rows.length ? h('div', { class: 'kpis three' },
        kpi('Beating the market', String(count('good')), 'strategies', count('good') ? 'pos' : ''),
        kpi('Not better', String(count('even') + count('bad')), 'strategies'),
        kpi('Still collecting', String(count('wait')), `need ${need} finished events each`)) : null,
      rows.length ? h('div', { class: 'verdicts' }, rows.map((r) => h('div', { class: 'verdict ' + r.v.key },
        h('div', { class: 'rowx' }, h('b', null, label(r.f)), h('span', { class: 'sp' }), r.gate?.pass ? pill('real money ✓', 'pos') : pill('small bets only')),
        h('div', { class: 'vt ' + r.v.tone }, r.v.title),
        h('p', null, r.v.text),
        h('div', { class: 'progress' }, h('i', { style: { width: Math.min(100, Math.round((r.events / need) * 100)) + '%' } })),
        h('small', { class: 'muted' }, `${r.resolved.toLocaleString('en-US')} scored predictions · ${r.events} events`))))
        : card(null, empty('Nothing to score yet', 'Press Start on Home. Predictions are logged on every scan and scored when their market finishes.', null, 'markets')),
      rows.length ? card('When it says 70%, does it happen 70% of the time?', h('div', { class: 'stack' },
        segmented(rows.slice(0, 6).map((r) => [r.f, label(r.f)]), fam, (v) => { T.accFam = v; render(); }),
        bins.length ? h('div', { class: 'saidrows' }, bins.map((b) => {
          const gap = b.freq - b.meanP, ok = Math.abs(gap) <= 0.07;
          return h('div', null, h('span', null, 'Said ', h('b', null, Math.round(b.meanP * 100) + '%')), h('div', { class: 'saidbar' }, h('i', { style: { width: Math.round(b.freq * 100) + '%' } }), h('u', { style: { left: Math.round(b.meanP * 100) + '%' } })), h('span', null, 'Happened ', h('b', { class: ok ? 'pos' : 'warn' }, Math.round(b.freq * 100) + '%')), h('small', { class: 'muted' }, `${b.n} times`));
        })) : note(`Not enough finished predictions for ${label(fam)} yet (${fpreds.length}).`),
        h('p', { class: 'hint' }, 'The bar is how often it really happened; the tick is what the model said. When they line up, its percentages can be trusted.'))) : null,
      fold(A, 'acc-numbers', 'The detailed numbers', h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'Brier score: average squared error of a probability (lower is better). Skill: how much smaller the model\'s error is than the market\'s. t: how unlikely that is to be luck (2 or more is meaningful).'),
        table('score', [
          { k: 'f', label: 'Strategy', r: (r) => h('b', null, label(r.f)) },
          { k: 'logged', label: 'Logged', align: 'r' }, { k: 'tickers', label: 'Markets', align: 'r' }, { k: 'events', label: 'Events', align: 'r' },
          { k: 'brierModel', label: 'Model error', align: 'r', r: (r) => fmtNum(r.brierModel, 4) }, { k: 'brierMarket', label: 'Market error', align: 'r', r: (r) => fmtNum(r.brierMarket, 4) },
          { k: 'skill', label: 'Skill', align: 'r', r: (r) => h('span', { class: cls(r.skill) }, isNum(r.skill) ? fmtPct(r.skill) : '—') }, { k: 't', label: 't', align: 'r', r: (r) => fmtNum(r.t) },
          { k: 'g', label: 'Blocked because', r: (r) => (r.gate && !r.gate.pass ? h('small', { class: 'muted' }, r.gate.reasons.slice(0, 2).join(' · ')) : '—') },
        ], rows, { empty: 'No data yet' }),
        fpreds.length >= 20 ? h('div', { class: 'chartnarrow' }, reliabilityChart(calibrationCurve(fpreds))) : null), { sub: 'Statistics behind the verdicts' }),
      fold(A, 'acc-log', `Recent ${label(fam)} predictions`, h('div', { class: 'stack' },
        table('plog', [
          { k: 'ts', label: 'When', r: (p) => new Date(p.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) },
          { k: 'ticker', label: 'Market', r: (p) => h('span', { class: 'mono' }, p.ticker) },
          { k: 'p', label: 'Bot said', align: 'r', r: (p) => fmtPct(p.p, 0) }, { k: 'q', label: 'Market said', align: 'r', r: (p) => fmtPct(p.q, 0) },
          { k: 'result', label: 'Outcome', r: (p) => (p.result === 1 ? pill('YES', 'pos') : p.result === 0 ? pill('NO', 'neg') : p.result === 'void' ? pill('void') : pill('waiting', 'warn')) },
        ], [...e.preds].filter((p) => p.family === fam).reverse().slice(0, 100), { empty: 'Nothing logged for this strategy yet.', limit: 100 }),
        h('div', null, btn('Export all predictions (CSV)', () => download('predictions.csv', toCsv(e.preds), 'text/csv'), { kind: 'sm', ico: 'download' }))), { sub: 'Every price the bot computed' }),
      Object.keys(cal).length ? fold(A, 'acc-wx', 'Weather corrections in use', table('wxcal', [{ k: 'city', label: 'City' }, { k: 'bias', label: 'Forecast runs off by (°F)', align: 'r' }, { k: 'sigma', label: 'Typical spread (°F)', align: 'r' }, { k: 'n', label: 'Days measured', align: 'r' }], Object.entries(cal).map(([city, v]) => ({ city, ...v }))), { sub: 'Fitted in Backtest and applied to live forecasts' }) : null);
  };
  render();
  return { el: root, update: render };
}
