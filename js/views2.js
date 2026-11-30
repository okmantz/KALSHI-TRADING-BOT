// views2.js — Predictions, Strategy Lab, Backtest, Analytics, Settings.
import { h, card, kpi, pill, btn, note, table, cls, signed, money, lineChart, reliabilityChart, bars, toast, download, toCsv } from './ui.js';
import { fmtUsd, fmtPct, fmtNum, fmtDur, isNum } from './util.js';
import { FAMILIES, scoreFamily, calibrationCurve, groupStats, dailySharpe, drawdownSeries } from './analytics.js';
import { collectSnapshots, toTrades, bucketTable, walkForward, deployableRules, fitWeatherCalibration, weatherPnlBacktest, replayLog, sweepReplay } from './lab.js';
import { CITIES } from './models/weather.js';
import { DEFAULTS, saveStoredKey, loadStoredKey } from './config.js';

const FAM_TONE = { weather: 'acc', crypto: 'warn', sports: 'pos', calibration: 'vio', arb: 'vio' };
const famPill = (f) => pill(f, FAM_TONE[f] || '');
const resolved = (A) => A.engine.preds.filter((r) => r.result === 0 || r.result === 1);
const progress = () => { const i = h('i', { style: { width: '0%' } }); const el = h('div', { class: 'progress' }, i); el.set = (f) => { i.style.width = Math.round(f * 100) + '%'; }; return el; };

// ------------------------------------------------------------------ Predictions
export function predictions(A) {
  const root = h('div');
  let fam = 'weather';
  const render = () => {
    const e = A.engine, all = resolved(A);
    const fpreds = all.filter((p) => p.family === fam);
    const sc = FAMILIES.map((f) => ({ f, ...scoreFamily(all.filter((p) => p.family === f)), gate: e.gates[f] }));
    const logRows = [...e.preds].filter((p) => p.family === fam).reverse().slice(0, 150);
    const cal = e.s.weather.cal;
    root.replaceChildren(
      card('Model scorecards — do the models beat the market price?', h('div', null,
        note('Each logged prediction is scored against the market mid-price at the moment it was made. "Skill" = 1 − Brier(model)/Brier(market). The t-statistic clusters predictions by event (brackets of one event are not independent). A model that does not beat the price does not get to trade live.'),
        table('score', [
          { k: 'f', label: 'Model', r: (r) => famPill(r.f) },
          { k: 'logged', label: 'Logged', align: 'r' }, { k: 'tickers', label: 'Settled mkts', align: 'r' }, { k: 'events', label: 'Events', align: 'r' },
          { k: 'brierModel', label: 'Brier model', align: 'r', r: (r) => fmtNum(r.brierModel, 4) }, { k: 'brierMarket', label: 'Brier market', align: 'r', r: (r) => fmtNum(r.brierMarket, 4) },
          { k: 'logLossModel', label: 'LogLoss m/mkt', align: 'r', r: (r) => `${fmtNum(r.logLossModel, 3)} / ${fmtNum(r.logLossMarket, 3)}` },
          { k: 'skill', label: 'Skill', align: 'r', r: (r) => h('span', { class: cls(r.skill) }, isNum(r.skill) ? fmtPct(r.skill) : '—') }, { k: 't', label: 't', align: 'r', r: (r) => fmtNum(r.t) },
          { k: 'g', label: 'Live gate', r: (r) => h('div', null, pill(r.gate?.pass ? 'PASS' : 'blocked', r.gate?.pass ? 'pos' : 'warn'), r.gate && !r.gate.pass ? h('div', { class: 't2' }, r.gate.reasons.slice(0, 2).join(' · ')) : null) },
        ], sc, { empty: 'No data' }))),
      h('div', { class: 'grid g2' },
        card('Reliability diagram', h('div', null,
          h('div', { class: 'bar-row' }, h('label', { class: 'f' }, 'Model', h('select', { onChange: (ev) => { fam = ev.target.value; render(); } }, FAMILIES.map((f) => h('option', { value: f, selected: f === fam }, f))))),
          fpreds.length >= 20 ? reliabilityChart(calibrationCurve(fpreds)) : note(`Need settled predictions to draw this (have ${fpreds.length}). Leave the engine running — markets resolve and fill this in automatically.`),
          h('p', { class: 'muted' }, 'Points on the dashed diagonal = honest probabilities. Dot size = sample count.'))),
        card('How each model works', h('div', { class: 'muted' },
          h('p', null, h('b', null, 'Weather: '), 'Open-Meteo GFS/ECMWF/ICON ensembles + NWS hourly forecast → kernel-smoothed mixture over integer °F, with the day\'s observed max/min locked in. Per-city bias/σ can be fitted from archived forecasts in Backtest.'),
          h('p', null, h('b', null, 'Crypto: '), 'Student-t log-return model, EWMA volatility from Coinbase 5-min/1-hr candles, vol-uncertainty → standard error.'),
          h('p', null, h('b', null, 'Sports: '), 'ESPN live score/clock + pregame odds → remaining-time normal margin model (Poisson for soccer). Textbook priors; the scorecard decides whether they are good enough.'),
          h('p', null, h('b', null, 'Calibration: '), 'Price-bucket rules mined from settled Kalshi history that survived walk-forward validation (Strategy Lab).'),
          h('p', null, h('b', null, 'Combining: '), 'Each estimate is shrunk toward the market price as a Bayesian prior; the model only moves it as far as its stated precision allows.')))),
      card(`Prediction log — ${fam}`, table('plog', [
        { k: 'ts', label: 'Logged', r: (p) => new Date(p.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) },
        { k: 'ticker', label: 'Market', r: (p) => h('span', { class: 'mono' }, p.ticker) },
        { k: 'pRaw', label: 'Model', align: 'r', r: (p) => fmtPct(p.pRaw, 0) }, { k: 'p', label: 'Posterior', align: 'r', r: (p) => fmtPct(p.p, 0) }, { k: 'q', label: 'Market mid', align: 'r', r: (p) => fmtPct(p.q, 0) },
        { k: 'result', label: 'Outcome', r: (p) => (p.result === 1 ? pill('YES', 'pos') : p.result === 0 ? pill('NO', 'neg') : p.result === 'void' ? pill('void') : pill('pending', 'warn')) },
      ], logRows, { empty: 'Nothing logged for this model yet.', limit: 150 }), { actions: [btn('Export all', () => download('predictions.csv', toCsv(e.preds), 'text/csv'), { kind: 'sm' })] }),
      Object.keys(cal).length ? card('Fitted weather calibration (used by the live model)', table('wxcal', [{ k: 'city', label: 'City' }, { k: 'bias', label: 'Bias °F', align: 'r' }, { k: 'sigma', label: 'σ °F', align: 'r' }, { k: 'n', label: 'Days', align: 'r' }], Object.entries(cal).map(([city, v]) => ({ city, ...v })))) : null,
    );
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Strategy Lab
export function lab(A) {
  const e = A.engine;
  const root = h('div');
  const out = h('div');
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
      wf.error ? note(wf.error, 'warn') : h('div', null,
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
  const root = h('div');
  const wxOut = h('div'), logOut = h('div');
  const prog = progress(); const status = h('div', { class: 'muted' });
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
      wxOut.replaceChildren(card('Forecast error by city (realised NWS high − archived day-ahead forecast)', h('div', null,
        table('fit', [{ k: 'city', label: 'City' }, { k: 'n', label: 'Days', align: 'r' }, { k: 'bias', label: 'Bias °F', align: 'r', r: (x) => fmtNum(x.bias) }, { k: 'sigma', label: 'σ °F', align: 'r', r: (x) => fmtNum(x.sigma) }, { k: 'mae', label: 'MAE °F', align: 'r', r: (x) => fmtNum(x.mae) }, { k: 'err', label: '', r: (x) => (x.error ? pill(x.error, 'warn') : '') }],
          Object.entries(r.detail).map(([city, d]) => ({ city, ...d }))),
        h('div', { class: 'bar-row', style: { marginTop: '10px' } }, btn('Use these calibrations in the live weather model', () => { Object.assign(e.s.weather.cal, lastCal); A.save(); toast(`Saved ${Object.keys(lastCal).length} city calibrations`, 'good'); }, { kind: 'primary', disabled: !Object.keys(r.cal).length })))));
    } catch (er) { status.textContent = ''; toast(er.message, 'bad'); }
  }
  async function pnl() {
    status.textContent = 'Walk-forward weather backtest: fitting on early days, trading later days at real pre-close quotes… (this makes many requests)';
    try {
      const r = await weatherPnlBacktest(e.client, e.sources, e.s, { cityKeys: pickCities(), days: +days.value, horizonH: +hor.value, onProgress: () => {} });
      status.textContent = 'Done.';
      const o = r.overall;
      wxOut.append(card('Weather walk-forward P&L (out-of-sample days only)', h('div', null,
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
    logOut.replaceChildren(card('Replay of your own prediction log', h('div', null,
      rs.length < 30 ? note(`Only ${rs.length} resolved predictions so far. Leave the engine running; this fills in as markets settle.`, 'warn') : null,
      h('div', { class: 'kpis' }, kpi('Trades', String(r.n)), kpi('Mean P&L / contract', (r.meanPnl * 100 || 0).toFixed(2) + '¢', '', cls(r.meanPnl)), kpi('ROI', fmtPct(r.roi), '', cls(r.roi)), kpi('t (event-clustered)', fmtNum(r.t))),
      sw.error ? note(sw.error) : h('div', null, h('h4', null, 'Threshold sweep (train → held-out test)'),
        table('sweep', [{ k: 'minEdge', label: 'Min edge', r: (g) => (g.minEdge * 100).toFixed(0) + '¢' }, { k: 'zConf', label: 'z', r: (g) => g.zConf }, { k: 'tr', label: 'Train n / ROI / t', r: (g) => `${g.train.n} / ${fmtPct(g.train.roi)} / ${fmtNum(g.train.t)}` }, { k: 'te', label: 'Test n / ROI / t', r: (g) => `${g.test.n} / ${fmtPct(g.test.roi)} / ${fmtNum(g.test.t)}` }], sw.grid, { limit: 30 }),
        h('p', { class: 'muted' }, sw.note)))));
  }
  root.append(
    card('Weather model: calibration & walk-forward P&L', h('div', null,
      note('Uses real settled NWS highs recorded by Kalshi, Open-Meteo\'s archived day-ahead forecasts, and Kalshi\'s hourly candlesticks for executable pre-close prices. Calibration is fitted on the first half of days; trades are only simulated on the second half.'),
      h('div', { class: 'bar-row' }, h('label', { class: 'f row' }, 'Days', days), h('label', { class: 'f row' }, 'Quote horizon (h before close)', hor),
        ...cities.map((k) => h('label', { class: 'f row' }, h('input', { type: 'checkbox', checked: true, onChange: (ev) => (ev.target.checked ? sel.add(k) : sel.delete(k)) }), k))),
      h('div', { class: 'bar-row' }, btn('1 · Fit bias/σ per city', fit, { kind: 'primary' }), btn('2 · Run walk-forward P&L', pnl, { kind: 'primary' })), prog, status, wxOut)),
    h('div', { style: { height: '14px' } }),
    h('div', { class: 'bar-row' }, btn('Replay my prediction log', replay, { kind: 'primary' })), logOut);
  return { el: root };
}

// ------------------------------------------------------------------ Analytics
export function analytics(A) {
  const root = h('div');
  const render = () => {
    const e = A.engine, L = e.ledger, st = L.stats(), eq = L.equityHistory;
    const byFam = groupStats(L, (c) => c.family || '—'), byCat = groupStats(L, (c) => c.category || '—');
    const real = L.closed.filter((c) => isNum(c.ev0) && c.count > 0);
    const predEdge = real.length ? real.reduce((s, c) => s + c.ev0 * c.count, 0) / real.reduce((s, c) => s + c.count, 0) : NaN;
    const realEdge = real.length ? real.reduce((s, c) => s + c.pnl, 0) / real.reduce((s, c) => s + c.count, 0) : NaN;
    root.replaceChildren(
      h('div', { class: 'kpis' },
        kpi('Closed trades', String(st.n)), kpi('Net P&L', money(st.pnl), `ROI ${fmtPct(st.roi)}`, cls(st.pnl)), kpi('Win rate', fmtPct(st.winRate, 0), `avg win ${fmtUsd(st.avgWin)} / loss ${fmtUsd(st.avgLoss)}`),
        kpi('Expectancy', money(st.expectancy), 'per trade', cls(st.expectancy)), kpi('Profit factor', isFinite(st.profitFactor) ? fmtNum(st.profitFactor) : '∞'), kpi('Max drawdown', fmtPct(st.maxDD)), kpi('Sharpe (daily, ann.)', fmtNum(dailySharpe(eq))),
        kpi('Edge: predicted vs realised', `${isNum(predEdge) ? (predEdge * 100).toFixed(1) : '—'}¢ → ${isNum(realEdge) ? (realEdge * 100).toFixed(1) : '—'}¢`, 'per contract; realised ≪ predicted means the models are overconfident')),
      h('div', { class: 'grid g2' },
        card('Equity', lineChart([{ data: eq, color: 'var(--accent)' }], { yFmt: (v) => '$' + v.toFixed(0), xFmt: (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }) })),
        card('Drawdown', lineChart([{ data: drawdownSeries(eq), color: 'var(--neg)' }], { yFmt: (v) => (v * 100).toFixed(0) + '%', xFmt: (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }) }))),
      h('div', { class: 'grid g2', style: { marginTop: '14px' } },
        card('P&L by model', byFam.length ? bars(byFam.map((g) => ({ label: g.key, value: g.pnl })), { fmt: (v) => fmtUsd(v) }) : h('span', { class: 'muted' }, 'No closed trades yet.')),
        card('P&L by category', byCat.length ? bars(byCat.map((g) => ({ label: g.key, value: g.pnl })), { fmt: (v) => fmtUsd(v) }) : h('span', { class: 'muted' }, 'No closed trades yet.'))),
      card('Detail by model', table('famstats', [{ k: 'key', label: 'Model' }, { k: 'n', label: 'Trades', align: 'r' }, { k: 'pnl', label: 'P&L', align: 'r', r: (g) => h('span', { class: cls(g.pnl) }, money(g.pnl)) }, { k: 'roi', label: 'ROI', align: 'r', r: (g) => fmtPct(g.roi) }, { k: 'winRate', label: 'Win', align: 'r', r: (g) => fmtPct(g.winRate, 0) }, { k: 'pf', label: 'Profit factor', align: 'r', r: (g) => (isFinite(g.profitFactor) ? fmtNum(g.profitFactor) : '∞') }], byFam)),
      card('Export', h('div', { class: 'bar-row' },
        btn('Trades CSV', () => download('trades.csv', toCsv(L.closed), 'text/csv')), btn('Fills CSV', () => download('fills.csv', toCsv(L.fills), 'text/csv')),
        btn('Predictions CSV', () => download('predictions.csv', toCsv(e.preds), 'text/csv')), btn('Equity CSV', () => download('equity.csv', toCsv(eq.map(([t, v]) => ({ t, equity: v }))), 'text/csv')))),
    );
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Settings
export function settings(A) {
  const e = A.engine, s = e.s;
  const root = h('div');
  const get = (p) => p.split('.').reduce((o, k) => o?.[k], s);
  const set = (p, v) => { const ks = p.split('.'); const last = ks.pop(); ks.reduce((o, k) => o[k], s)[last] = v; A.save(); e.applySettings(); };
  const num = (label, path, { pct = false, step = 'any', min, max, hint } = {}) => h('label', { class: 'f', title: hint || '' }, label + (pct && !label.includes('(') ? ' (%)' : ''),
    h('input', { type: 'number', step, min, max, value: pct ? +(get(path) * 100).toFixed(4) : get(path), onChange: (ev) => { const v = parseFloat(ev.target.value); if (Number.isFinite(v)) set(path, pct ? v / 100 : v); } }));
  const chk = (label, path) => h('label', { class: 'f row' }, h('input', { type: 'checkbox', checked: !!get(path), onChange: (ev) => set(path, ev.target.checked) }), label);
  const diag = h('div');
  const keyId = h('input', { value: s.keyId || '', placeholder: 'API key ID (uuid)', style: { width: '100%' } });
  const pem = h('textarea', { rows: 4, placeholder: '-----BEGIN RSA PRIVATE KEY-----  … paste your Kalshi private key. Stays in this tab\'s memory unless you tick "remember".' });
  if (s.rememberKey) pem.value = loadStoredKey();
  const remember = h('input', { type: 'checkbox', checked: s.rememberKey });
  const keyState = h('span', { class: 'pill' }, e.signer ? 'key loaded' : 'no key');
  root.append(
    card('Connection & credentials', h('div', null,
      note('Market data needs no key. A key is only needed for balance, positions and live orders. The private key is parsed in your browser (WebCrypto) and never leaves it except as request signatures. Prefer a dedicated key; use Demo first.'),
      h('div', { class: 'form' },
        h('label', { class: 'f' }, 'Environment', h('select', { onChange: (ev) => set('env', ev.target.value) }, [['prod', 'Production (external-api.kalshi.com)'], ['prod_legacy', 'Production (api.elections.kalshi.com)'], ['demo', 'Demo (external-api.demo.kalshi.co)'], ['demo_legacy', 'Demo (demo-api.kalshi.co)']].map(([v, l]) => h('option', { value: v, selected: s.env === v }, l)))),
        h('label', { class: 'f' }, 'CORS proxy URL (optional)', h('input', { value: s.proxy, placeholder: 'https://kalshi-proxy.you.workers.dev', onChange: (ev) => set('proxy', ev.target.value.trim()) }))),
      h('div', { style: { marginTop: '12px' } }, h('label', { class: 'f' }, 'API key ID', keyId), h('label', { class: 'f', style: { marginTop: '8px' } }, 'Private key (PEM)', pem)),
      h('div', { class: 'bar-row', style: { marginTop: '10px' } },
        h('label', { class: 'f row' }, remember, 'Remember key in this browser (localStorage — less safe)'),
        btn('Load key', async () => { try { await e.setSigner(keyId.value.trim(), pem.value); s.keyId = keyId.value.trim(); s.rememberKey = remember.checked; saveStoredKey(s.rememberKey ? pem.value : ''); A.save(); keyState.textContent = 'key loaded'; toast('Key accepted (not yet verified with the exchange — run the connection test)', 'good'); } catch (er) { toast(er.message, 'bad'); } }, { kind: 'primary' }),
        btn('Forget key', async () => { await e.setSigner('', ''); pem.value = ''; saveStoredKey(''); keyState.textContent = 'no key'; }), keyState,
        btn('Run connection test', async () => { diag.replaceChildren(h('span', { class: 'muted' }, 'Testing…')); const r = await e.diagnostics(); diag.replaceChildren(table('diag', [{ k: 'ok', label: '', r: (x) => h('span', { class: x.ok === true ? 'dot-ok' : x.ok === false ? 'dot-bad' : 'dot-na' }) }, { k: 'name', label: 'Check' }, { k: 'ms', label: 'ms', align: 'r' }, { k: 'detail', label: 'Result', r: (x) => h('span', { class: x.ok === false ? 'neg' : 'muted' }, x.detail) }], r)); })),
      diag)),
    card('Mode & bankroll', h('div', { class: 'form' }, num('Paper bankroll ($)', 'paperBankroll', { min: 10 }),
      h('label', { class: 'f' }, 'Reset paper account', btn('Reset to bankroll above', async () => { if (confirm('Erase the paper ledger and clear the kill switch?')) { await e.resetPaper(s.paperBankroll); toast('Paper account reset', 'good'); } }, { kind: 'danger' })))),
    card('Scanning', h('div', { class: 'form' }, num('Max pages (×1000 markets)', 'scan.maxPages', { min: 1, max: 20 }), num('Look-ahead window (hours)', 'scan.horizonHours', { min: 1, max: 720 }), num('Full scan every (s)', 'scan.fullEverySec', { min: 30 }), num('Hot refresh every (s)', 'scan.hotEverySec', { min: 5 }), num('Max bid-ask spread (¢)', 'scan.maxSpread', { pct: true, step: 1, hint: 'in cents' }), num('Min displayed size (contracts)', 'scan.minAskSize', { min: 1 }), chk('Include combo (MVE) markets', 'scan.includeCombos'))),
    card('Edge requirements', h('div', null, h('div', { class: 'form' }, num('Min conservative edge (¢/contract)', 'edge.minEdge', { pct: true, step: 0.5, hint: 'lower-bound probability − price − fee' }), num('Confidence z (one-sided)', 'edge.zConf', { step: 0.01, hint: '1.28 ≈ 90%, 1.64 ≈ 95%' }), num('Prior strength (pseudo-obs)', 'edge.priorStrength', { min: 1 }), num('Min price (¢)', 'edge.minPrice', { pct: true, step: 1 }), num('Max price (¢)', 'edge.maxPrice', { pct: true, step: 1 }), chk('Require statistical gate for live orders', 'edge.requireGate')),
      h('hr', { class: 's' }), h('div', { class: 'form' }, num('Gate: min settled events', 'gate.minEvents', { min: 5 }), num('Gate: min t-stat', 'gate.minT', { step: 0.05 }), num('Gate: min paper trades', 'gate.minPaperTrades', { min: 1 }), num('Gate: min paper ROI (%)', 'gate.minRoi', { pct: true, step: 0.5 })))),
    card('Risk', h('div', { class: 'form' }, num('Kelly fraction', 'risk.kellyFraction', { step: 0.05, min: 0, max: 1 }), num('Max per trade (% bankroll)', 'risk.maxTradePct', { pct: true, step: 0.25 }), num('Max per market (%)', 'risk.maxMarketPct', { pct: true, step: 0.25 }), num('Max per event (%) — correlated brackets', 'risk.maxEventPct', { pct: true, step: 0.25 }), num('Max per category (%)', 'risk.maxCategoryPct', { pct: true, step: 1 }), num('Max total exposure (%)', 'risk.maxTotalPct', { pct: true, step: 1 }), num('Daily loss limit (%)', 'risk.dailyLossPct', { pct: true, step: 0.5 }), num('Max drawdown kill (%)', 'risk.maxDrawdownPct', { pct: true, step: 0.5 }), num('Absolute order cap ($)', 'risk.maxOrderUsd', { min: 1 }), num('Min order ($)', 'risk.minOrderUsd', { min: 0.5 }), num('Max open positions', 'risk.maxOpenPositions', { min: 1 }))),
    card('Execution & models', h('div', null, h('div', { class: 'form' },
      h('label', { class: 'f' }, 'Order style', h('select', { onChange: (ev) => set('exec.style', ev.target.value) }, [['taker', 'Taker — IOC at the ask (pays fee)'], ['maker', 'Maker — post-only at bid+1¢ (no fee on most series, may not fill)']].map(([v, l]) => h('option', { value: v, selected: s.exec.style === v }, l)))),
      num('Exit when bid exceeds fair by (¢)', 'exec.exitMargin', { pct: true, step: 0.5 }), chk('Allow multi-leg arbitrage baskets in LIVE mode', 'exec.allowMultiLeg')),
      h('hr', { class: 's' }), h('div', { class: 'bar-row' }, chk('Weather', 'models.weather'), chk('Crypto', 'models.crypto'), chk('Sports', 'models.sports'), chk('Calibration rules', 'models.calibration'), chk('Arbitrage', 'models.arbitrage'), chk('Allow unverified weather stations', 'weather.allowUnverifiedStations')),
      h('div', { class: 'form' }, num('Crypto vol multiplier', 'crypto.volMult', { step: 0.05 }), num('Crypto tail d.o.f.', 'crypto.tailDof', { min: 3 }), num('Sports σ scale', 'sports.sigmaScale', { step: 0.05 })))),
    card('Data', h('div', { class: 'bar-row' },
      btn('Export full backup (JSON)', async () => { const dump = { settings: { ...s }, ledgers: e.ledgers, predictions: e.preds, calibRules: e.calibRules }; download('kalshi-quant-backup.json', JSON.stringify(dump), 'application/json'); }),
      btn('Clear prediction log', async () => { if (confirm('Delete all logged predictions? Model scorecards restart from zero.')) { await e.store.clear('predictions'); e.preds = []; e.lastLogged.clear(); e.refreshGates(); toast('Cleared'); } }, { kind: 'danger' }),
      btn('Restore defaults', () => { if (confirm('Reset all settings to defaults?')) { Object.assign(s, structuredClone(DEFAULTS)); A.save(); e.applySettings(); A.nav('settings'); } }))),
  );
  return { el: root };
}
