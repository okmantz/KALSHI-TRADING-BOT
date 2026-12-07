// views2.js — Predictions, Strategy Lab, Backtest, Analytics, Settings.
import { fold, intro } from './uikit.js';
import { h, card, kpi, pill, btn, note, table, cls, money, lineChart, bars, toast, download, toCsv, empty } from './ui.js';
import { fmtUsd, fmtPct, fmtNum, isNum } from './util.js';
import { FAMILY_LABEL, groupStats, dailySharpe, drawdownSeries } from './analytics.js';
import { collectSnapshots, toTrades, bucketTable, walkForward, deployableRules, fitWeatherCalibration, weatherPnlBacktest, replayLog, sweepReplay } from './lab.js';
import { CITIES } from './models/weather.js';
import { DEFAULTS } from './config.js';

const resolved = (A) => A.engine.preds.filter((r) => r.result === 0 || r.result === 1);
const progress = () => { const i = h('i', { style: { width: '0%' } }); const el = h('div', { class: 'progress' }, i); el.set = (f) => { i.style.width = Math.round(f * 100) + '%'; }; return el; };

export { accuracyView as predictions } from './accuracyui.js';

// ------------------------------------------------------------------ Strategy Lab
export function lab(A) {
  const e = A.engine;
  const root = h('div', { class: 'stack' });
  const out = h('div', { class: 'stack' });
  const prog = progress();
  const status = h('div', { class: 'muted' });
  const seriesBox = h('textarea', { rows: 3, placeholder: 'KXHIGHNY, KXHIGHCHI, KXBTCD, …  (comma separated series tickers)' });
  seriesBox.value = localStorage.getItem('kqe.labSeries') || '';
  const per = h('input', { type: 'number', value: 120, min: 20, max: 600, style: { width: '90px' } });
  const hz = { 1: true, 6: true, 24: true };
  const auto = () => {
    const by = new Map();
    for (const m of e.markets.values()) { if (!by.has(m.series)) by.set(m.series, { n: 0, cat: m.cls?.category }); by.get(m.series).n++; }
    const perCat = new Map();
    for (const [s, v] of [...by].sort((a, b) => b[1].n - a[1].n)) { const k = v.cat || 'Other'; const arr = perCat.get(k) || []; if (arr.length < 6) arr.push(s); perCat.set(k, arr); }
    seriesBox.value = [...perCat.values()].flat().join(', ');
    toast(`Picked ${seriesBox.value.split(',').length} series from the live scan`, 'good');
  };
  async function analyse(rows) {
    const trades = toTrades(rows);
    const wf = walkForward(trades);
    const bt = bucketTable(trades, 25).slice(0, 25);
    out.replaceChildren(
      h('div', { class: 'kpis' }, kpi('Snapshots', String(rows.length)), kpi('Markets', String(new Set(rows.map((r) => r.ticker)).size)), kpi('Events', String(new Set(rows.map((r) => r.event)).size)), kpi('Candidate trades', String(trades.length))),
      wf.error ? note(wf.error, 'warn') : h('div', { class: 'stack' },
        card('Walk-forward verdict (rules chosen on early history, tested on later history)', h('div', null,
          wf.overall.pass ? note(`Out-of-sample PASS: ${wf.overall.n} trades, mean ${(wf.overall.mean * 100).toFixed(2)}¢/contract after fees, clustered t=${wf.overall.t.toFixed(2)}, 95% CI [${(wf.overall.ci[0] * 100).toFixed(2)}¢, ${(wf.overall.ci[1] * 100).toFixed(2)}¢], ROI ${fmtPct(wf.overall.roi)}.`, 'good')
            : note(`No deployable edge found. Out-of-sample: ${wf.overall.n} trades${wf.overall.n ? `, mean ${(wf.overall.mean * 100).toFixed(2)}¢/contract, t=${wf.overall.t.toFixed(2)}` : ''}. ${wf.rules.length} bucket(s) looked good in training (t ≥ ${wf.tMin.toFixed(2)} after correcting for ${wf.K} comparisons) but ${wf.overall.n < 30 ? 'too few survived' : 'did not hold up'} out of sample. That is the normal outcome in an efficient market — it is why this test exists.`, 'warn'),
          lineChart([{ data: wf.overall.curve.map((v, i) => [i, v]), color: 'var(--pos)' }], { yFmt: (v) => v.toFixed(1), zero: true, h: 180 }),
          h('p', { class: 'muted' }, `Train ${wf.nTrain} / test ${wf.nTest} candidate trades · cumulative out-of-sample P&L per contract (dollars) · split at ${new Date(wf.cut * 1000).toLocaleDateString()}`),
          h('div', { class: 'bar-row' }, btn('Deploy validated rules to the live scanner', async () => { const r = deployableRules(wf); await e.setCalibRules(r); toast(`${r.length} rule(s) deployed`, r.length ? 'good' : 'warn'); }, { kind: 'primary', disabled: !wf.overall.pass }), btn('Clear deployed rules', async () => { await e.setCalibRules([]); toast('Cleared'); }))),
        ),
        card('Rules selected in training, scored out-of-sample', table('rules', [
          { k: 'category', label: 'Category' }, { k: 'side', label: 'Buy', r: (r) => r.side.toUpperCase() }, { k: 'lo', label: 'Price', r: (r) => `${(r.lo * 100).toFixed(0)}–${(r.hi * 100).toFixed(0)}¢` }, { k: 'h', label: 'Horizon', r: (r) => r.h + 'h' },
          { k: 'n', label: 'Train n', align: 'r' }, { k: 'winRate', label: 'Win rate', align: 'r', r: (r) => fmtPct(r.winRate) }, { k: 'trainT', label: 'Train t', align: 'r', r: (r) => fmtNum(r.trainT) },
          { k: 'oosN', label: 'OOS n', align: 'r' }, { k: 'oosMean', label: 'OOS ¢/ctr', align: 'r', r: (r) => h('span', { class: cls(r.oosMean) }, isNum(r.oosMean) ? (r.oosMean * 100).toFixed(2) : '—') }, { k: 'oosT', label: 'OOS t', align: 'r', r: (r) => fmtNum(r.oosT) },
        ], wf.rules, { empty: 'No bucket cleared the training threshold.' }))),
      card('Calibration table (in-sample, for exploration — NOT evidence of edge)', table('buckets', [
        { k: 'category', label: 'Category' }, { k: 'side', label: 'Buy', r: (r) => r.side.toUpperCase() }, { k: 'lo', label: 'Price', r: (r) => `${(r.lo * 100).toFixed(0)}–${(r.hi * 100).toFixed(0)}¢` }, { k: 'h', label: 'Hz', r: (r) => r.h + 'h' },
        { k: 'n', label: 'n', align: 'r' }, { k: 'events', label: 'Events', align: 'r' }, { k: 'avgCost', label: 'Avg price', align: 'r', r: (r) => fmtPct(r.avgCost, 1) }, { k: 'winRate', label: 'Win rate', align: 'r', r: (r) => `${fmtPct(r.winRate, 1)} [${fmtPct(r.winLo, 0)}–${fmtPct(r.winHi, 0)}]` },
        { k: 'roi', label: 'ROI', align: 'r', r: (r) => h('span', { class: cls(r.roi) }, fmtPct(r.roi)) }, { k: 't', label: 't', align: 'r', r: (r) => fmtNum(r.t) },
      ], bt, { empty: 'Not enough data per bucket yet.' })),
    );
  }
  async function run() {
    const series = seriesBox.value.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (!series.length) return toast('Add series tickers or click Auto-select first', 'bad');
    localStorage.setItem('kqe.labSeries', seriesBox.value);
    const horizons = Object.keys(hz).filter((k) => hz[k]).map(Number);
    status.textContent = 'Downloading settled markets and hourly candlesticks from Kalshi…';
    try {
      const rows = await collectSnapshots(e.client, { series, perSeries: +per.value, horizons, store: e.store, onProgress: ({ done, total }) => prog.set(done / total) });
      status.textContent = `Collected ${rows.length} pre-close quotes.`;
      await analyse(rows);
    } catch (er) { status.textContent = ''; toast(er.message, 'bad'); }
  }
  root.append(
    card('Historical edge discovery', h('div', null,
      note('Pulls REAL settled markets and their hourly pre-close bid/ask from Kalshi, then asks one question: did any price bucket pay more than it cost (after fees) on data the rule never saw? Rules are chosen with a multiple-comparison-corrected threshold on the first 60% of history and scored only on the last 40%, one trade per market, clustered by event.'),
      h('label', { class: 'f' }, 'Series tickers', seriesBox),
      h('div', { class: 'bar-row', style: { marginTop: '10px' } },
        btn('Auto-select from live scan', auto), h('label', { class: 'f row' }, 'Markets / series', per),
        ...[1, 6, 24].map((x) => h('label', { class: 'f row' }, h('input', { type: 'checkbox', checked: true, onChange: (ev) => { hz[x] = ev.target.checked; } }), `${x}h before close`)),
        btn('Run discovery', run, { kind: 'primary' }), btn('Re-analyse cached data', async () => { const rows = await e.store.all('hist'); if (!rows.length) return toast('No cached snapshots yet', 'bad'); await analyse(rows); })),
      prog, status)),
    out);
  return { el: root };
}

// ------------------------------------------------------------------ Backtest
export function backtest(A) {
  const e = A.engine;
  const root = h('div', { class: 'stack' });
  const wxOut = h('div', { class: 'stack' }), logOut = h('div', { class: 'stack' });
  const status = h('div', { class: 'muted' });
  const days = h('input', { type: 'number', value: 90, min: 30, max: 92, style: { width: '80px' } });
  const hor = h('input', { type: 'number', value: 30, min: 6, max: 72, style: { width: '80px' } });
  const cities = Object.entries(CITIES).filter(([, c]) => c.verified).map(([k]) => k);
  const sel = new Set(cities);
  const pickCities = () => [...sel];
  let lastCal = null;
  async function fit() {
    status.textContent = 'Fetching settled temperature markets (realised NWS highs) and archived next-day forecasts…';
    try {
      const r = await fitWeatherCalibration(e.client, e.sources, e.s, { cityKeys: pickCities(), days: +days.value, onProgress: (k) => { status.textContent = 'Fitted ' + k; } });
      lastCal = r.cal;
      status.textContent = 'Done.';
      wxOut.replaceChildren(card('How far off the forecasts were, by city', h('div', { class: 'stack' },
        table('fit', [{ k: 'city', label: 'City' }, { k: 'n', label: 'Days', align: 'r' }, { k: 'bias', label: 'Bias °F', align: 'r', r: (x) => fmtNum(x.bias) }, { k: 'sigma', label: 'σ °F', align: 'r', r: (x) => fmtNum(x.sigma) }, { k: 'mae', label: 'MAE °F', align: 'r', r: (x) => fmtNum(x.mae) }, { k: 'err', label: '', r: (x) => (x.error ? pill(x.error, 'warn') : '') }],
          Object.entries(r.detail).map(([city, d]) => ({ city, ...d }))),
        h('div', { class: 'bar-row', style: { marginTop: '10px' } }, btn('Use these corrections in live trading', () => { Object.assign(e.s.weather.cal, lastCal); A.save(); toast(`Saved ${Object.keys(lastCal).length} city calibrations`, 'good'); }, { kind: 'primary', disabled: !Object.keys(r.cal).length })))));
    } catch (er) { status.textContent = ''; toast(er.message, 'bad'); }
  }
  async function pnl() {
    status.textContent = 'Walk-forward weather backtest: fitting on early days, trading later days at real pre-close quotes… (this makes many requests)';
    try {
      const r = await weatherPnlBacktest(e.client, e.sources, e.s, { cityKeys: pickCities(), days: +days.value, horizonH: +hor.value, onProgress: () => {} });
      status.textContent = 'Done.';
      const o = r.overall;
      wxOut.append(card('What those trades would have made (days the model never saw)', h('div', { class: 'stack' },
        !r.trades.length ? note('No trades passed the edge filter on the test days (or not enough history was available). That is a valid result.', 'warn')
          : o.pass ? note(`${r.trades.length} trades · mean ${(o.mean * 100).toFixed(2)}¢/contract after fees · clustered t=${o.t.toFixed(2)} · 95% CI [${(o.ci[0] * 100).toFixed(2)}¢, ${(o.ci[1] * 100).toFixed(2)}¢] · ROI ${fmtPct(o.roi)}. Promising — keep paper-trading it live before trusting it.`, 'good')
            : note(`${r.trades.length} trades · mean ${(o.mean * 100).toFixed(2)}¢/contract · t=${o.t.toFixed(2)} — not statistically distinguishable from zero (or negative).`, 'warn'),
        r.trades.length ? lineChart([{ data: o.curve.map((v, i) => [i, v]), color: 'var(--pos)' }], { yFmt: (v) => v.toFixed(1), zero: true, h: 180 }) : null,
        table('wxcity', [{ k: 'city', label: 'City' }, { k: 'days', label: 'Days', align: 'r' }, { k: 'testDays', label: 'Test days', align: 'r' }, { k: 'bias', label: 'Bias', align: 'r' }, { k: 'sigma', label: 'σ', align: 'r' }, { k: 'trades', label: 'Trades', align: 'r' }, { k: 'error', label: '', r: (x) => (x.error ? pill(x.error, 'warn') : '') }], Object.entries(r.perCity).map(([city, d]) => ({ city, ...d }))),
        h('p', { class: 'muted' }, `Quotes taken ${r.horizonH}h before close from Kalshi hourly candlesticks (bid/ask close). Model: Normal(day-ahead forecast + train bias, train σ) over integer °F; same edge/fee/posterior logic as live trading, fixed 3pt model uncertainty. Weather is one of the most-studied inefficiencies — do not assume it persists.`))));
    } catch (er) { status.textContent = ''; toast(er.message, 'bad'); }
  }
  function replay() {
    const rs = resolved(A);
    const r = replayLog(rs, e.s);
    const sw = sweepReplay(rs, e.s);
    logOut.replaceChildren(card('Your own predictions, replayed', h('div', { class: 'stack' },
      rs.length < 30 ? note(`Only ${rs.length} resolved predictions so far. Leave the engine running; this fills in as markets settle.`, 'warn') : null,
      h('div', { class: 'kpis four' }, kpi('Trades it would have made', String(r.n)), kpi('Average per contract', (r.meanPnl * 100 || 0).toFixed(2) + '¢', 'after fees', cls(r.meanPnl)), kpi('Return', fmtPct(r.roi), 'on money risked', cls(r.roi)), kpi('Luck check (t)', fmtNum(r.t), '2 or more is meaningful')),
      sw.error ? note(sw.error) : fold(A, 'bt-sweep', 'Compare different minimum edges', h('div', { class: 'stack' },
        table('sweep', [{ k: 'minEdge', label: 'Min edge', r: (g) => (g.minEdge * 100).toFixed(0) + '¢' }, { k: 'zConf', label: 'z', r: (g) => g.zConf }, { k: 'tr', label: 'Train n / ROI / t', r: (g) => `${g.train.n} / ${fmtPct(g.train.roi)} / ${fmtNum(g.train.t)}` }, { k: 'te', label: 'Test n / ROI / t', r: (g) => `${g.test.n} / ${fmtPct(g.test.roi)} / ${fmtNum(g.test.t)}` }], sw.grid, { limit: 30 }),
        h('p', { class: 'muted' }, sw.note))))));
  }
  const step = (n, title, text, ...body) => h('section', { class: 'card' }, h('div', { class: 'body stack' }, h('div', { class: 'stephead' }, h('span', null, String(n)), h('div', null, h('h3', null, title), h('p', null, text))), ...body));
  const chips = h('div', { class: 'chips' }, cities.map((k) => h('button', { type: 'button', class: 'chip on', 'aria-pressed': 'true', onClick: (ev) => { const on = !sel.has(k); if (on) sel.add(k); else sel.delete(k); ev.currentTarget.classList.toggle('on', on); ev.currentTarget.setAttribute('aria-pressed', String(on)); } }, CITIES[k].name || k)));
  root.append(
    intro('Would this have made money?', 'A backtest replays the bot on days that already happened, using the prices you could really have bought at. It never lets the model see the answer first. Nothing here places a trade.'),
    step(1, 'Pick weather cities and history', 'Temperature markets have the longest clean history, so they are tested first.',
      chips,
      h('div', { class: 'formrow' }, h('label', { class: 'f' }, 'Days of history', days), h('label', { class: 'f' }, 'Buy this many hours before close', hor))),
    step(2, 'Measure forecast error, then trade it', 'First learn how far off the forecasts usually are, then simulate trades on later days.',
      h('div', { class: 'rowx wrap' }, btn('1 · Measure forecast error', fit, { kind: 'primary' }), btn('2 · Simulate the trades', pnl)), status, wxOut),
    step(3, 'Replay your own predictions', 'Uses the prices and odds the bot actually logged, and tries different entry rules.',
      h('div', null, btn('Replay my predictions', replay, { kind: 'primary' })), logOut));
  return { el: root };
}

// ------------------------------------------------------------------ Performance
export function analytics(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, L = e.ledger, st = L.stats(), eq = L.equityHistory;
    const byFam = groupStats(L, (c) => c.family || 'other').filter((g) => g.n), byCat = groupStats(L, (c) => c.category || 'Other').filter((g) => g.n);
    const real = L.botTrades().filter((c) => isNum(c.ev0) && c.count > 0);
    const predEdge = real.length ? real.reduce((s, c) => s + c.ev0 * c.count, 0) / real.reduce((s, c) => s + c.count, 0) : NaN;
    const realEdge = real.length ? real.reduce((s, c) => s + c.pnl, 0) / real.reduce((s, c) => s + c.count, 0) : NaN;
    const day = (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
    const sharpe = dailySharpe(eq);
    const name = (k) => FAMILY_LABEL[k] || k;
    root.replaceChildren(
      intro('How the bot has done', 'Finished bot trades only, after fees. Bets you placed yourself outside the app are left out.'),
      h('div', { class: 'kpis four' },
        kpi('Profit / loss', st.n ? money(st.pnl) : '—', st.n ? `${fmtPct(st.roi)} on money risked` : 'nothing finished yet', cls(st.pnl)),
        kpi('Win rate', st.n ? fmtPct(st.winRate, 0) : '—', `${st.n} finished trades`),
        kpi('Average per trade', st.n ? money(st.expectancy) : '—', st.n ? `win ${fmtUsd(st.avgWin)} · loss ${fmtUsd(st.avgLoss)}` : '', cls(st.expectancy)),
        kpi('Worst drop', eq.length > 1 ? fmtPct(st.maxDD) : '—', 'biggest fall from a high point')),
      h('div', { class: 'grid g2' },
        card('Account value', eq.length > 1 ? lineChart([{ data: eq, color: 'var(--accent)' }], { yFmt: (v) => '$' + v.toFixed(0), xFmt: day }) : empty('No history yet', 'The line starts after the bot has run for a while.', null, 'markets')),
        card('Drop from the high point', eq.length > 1 ? lineChart([{ data: drawdownSeries(eq), color: 'var(--neg)' }], { yFmt: (v) => (v * 100).toFixed(0) + '%', xFmt: day }) : empty('No history yet', 'Shows how far below its best the account is.', null, 'markets'))),
      h('div', { class: 'grid g2' },
        card('Profit and loss by strategy', byFam.length ? bars(byFam.map((g) => ({ label: name(g.key), value: g.pnl })), { fmt: (v) => fmtUsd(v) }) : h('span', { class: 'muted' }, 'No finished trades yet.')),
        card('Profit and loss by category', byCat.length ? bars(byCat.map((g) => ({ label: g.key, value: g.pnl })), { fmt: (v) => fmtUsd(v) }) : h('span', { class: 'muted' }, 'No finished trades yet.'))),
      fold(A, 'perf-more', 'More statistics', h('div', { class: 'stack' },
        h('div', { class: 'kpis three' },
          kpi('Profit factor', st.n ? (isFinite(st.profitFactor) ? fmtNum(st.profitFactor) : '∞') : '—', 'money won ÷ money lost'),
          kpi('Sharpe ratio', isNum(sharpe) ? fmtNum(sharpe) : '—', 'return for the bumpiness, yearly'),
          kpi('Edge: expected → actual', `${isNum(predEdge) ? (predEdge * 100).toFixed(1) : '—'}¢ → ${isNum(realEdge) ? (realEdge * 100).toFixed(1) : '—'}¢`, 'per contract')),
        table('famstats', [{ k: 'key', label: 'Strategy', r: (g) => name(g.key) }, { k: 'n', label: 'Trades', align: 'r' }, { k: 'pnl', label: 'P&L', align: 'r', r: (g) => h('span', { class: cls(g.pnl) }, money(g.pnl)) }, { k: 'roi', label: 'Return', align: 'r', r: (g) => fmtPct(g.roi) }, { k: 'winRate', label: 'Win rate', align: 'r', r: (g) => fmtPct(g.winRate, 0) }], byFam, { empty: 'No finished trades yet.' }))),
      fold(A, 'perf-export', 'Download your data', h('div', { class: 'rowx wrap' },
        btn('Trades CSV', () => download('trades.csv', toCsv(L.closed), 'text/csv')), btn('Fills CSV', () => download('fills.csv', toCsv(L.fills), 'text/csv')),
        btn('Predictions CSV', () => download('predictions.csv', toCsv(e.preds), 'text/csv')), btn('Equity CSV', () => download('equity.csv', toCsv(eq.map(([t, v]) => ({ t, equity: v }))), 'text/csv')))));
  };
  render();
  return { el: root, update: render };
}
