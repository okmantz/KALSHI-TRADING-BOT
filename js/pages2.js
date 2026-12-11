// pages2.js — Strategies, Settings and the Coach. Everything is sectioned, searchable and written in plain language.
import { h, card, kpi, pill, btn, note, empty, segmented, tabbed, table, cls, money, lineChart, icon, toast, toggle, modal, download, toCsv } from './ui.js';
import { fmtUsd, fmtPct, fmtNum, isNum } from './util.js';
import { DEFAULTS, PRESETS, presetWarning, applyPreset, detectPreset, runnerConfig, resetTuning } from './config.js';
import { Engine } from './engine.js';
import { MemStore } from './store.js';
import { createDemoWorld, demoSettings } from './demo.js';
import { calibrationCurve } from './analytics.js';
import { reliabilityChart } from './ui.js';
import { coachSteps, coachSearch, whyNoTrades, fmtK } from './coach.js';
import { flattenTrade } from './trades.js';
import { predictions, lab, backtest, analytics } from './views2.js';
import { selftestView } from './views3.js';
import { connectCard, relayBox } from './connect.js';
import { desktopCard } from './desktopui.js';
import { fixButton } from './fixui.js';
import { isDesktopHost, isDesktopLocal } from './desktop.js';
import { openGoLive } from './golive.js';
import { isNativeApp, appDownloadUrl } from './platform.js';
import { getAppCard, webAppButtons } from './installui.js';
import { accountCard } from './accountui.js';
import { edgeMapView } from './datapages.js';
import { FAM, famPill, pc, openTrade } from './pages.js';

const getP = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const setP = (o, p, v) => { const ks = p.split('.'), last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; };

/** friendly slider bound to a settings path */
export function slider(A, { label, hint, path, min, max, step, fmt = (v) => String(v), scale = 1 }) {
  const e = A.engine, s = e.s;
  const val = () => getP(s, path) * scale;
  const out = h('b', null, fmt(val()));
  const inp = h('input', { type: 'range', min, max, step, value: val(), 'aria-label': label, onInput: (ev) => { out.textContent = fmt(+ev.target.value); }, onChange: (ev) => { setP(s, path, +ev.target.value / scale); A.save(); e.applySettings(); A.top(); } });
  return h('label', { class: 'sl' }, h('div', { class: 'rowx' }, h('span', null, label), h('span', { class: 'sp' }), out), inp, hint ? h('small', null, hint) : null);
}
const pctFmt = (d = 0) => (v) => v.toFixed(d) + '%';

// ------------------------------------------------------------------ strategies
export const STRATS = {
  weather: { icon: 'cloud', name: 'Weather', model: 'weather', fam: 'weather', blurb: 'Predicts the daily high/low temperature for major US cities from several professional weather-model forecasts (GFS, ECMWF, ICON) plus the National Weather Service, then bets when the market disagrees.', data: 'Open-Meteo ensembles · NWS forecast & live observations',
    tune: (A) => [slider(A, { label: 'Forecast caution', path: 'weather.sigmaMult', min: 0.6, max: 2, step: 0.05, fmt: (v) => v.toFixed(2) + '×', hint: 'Higher = assume forecasts are less accurate → fewer, safer weather bets.' }), toggle(!!A.engine.s.weather.allowUnverifiedStations, (v) => { A.engine.s.weather.allowUnverifiedStations = v; A.save(); A.engine.applySettings(); }, 'Also trade cities whose official weather station I have not verified (risky)')] },
  rain: { icon: 'cloud', name: 'Rain', model: 'rain', fam: 'rain', blurb: 'Prices "will it rain?" markets from the share of ~100 professional weather-model runs that put measurable rain on the day, blended with the market price and scaled by how well it has actually scored.', data: 'Open-Meteo ensembles (GFS · ECMWF · ICON)',
    tune: () => [note('Tradeable only when a market\'s own rules state the 0.01-inch measurable-rain definition. Otherwise it is tracked as research so it can earn trust first.')] },
  crypto: { icon: 'coin', name: 'Crypto', model: 'crypto', fam: 'crypto', blurb: 'Prices Bitcoin, Ethereum and other coin markets from the live price and recent volatility (with fat tails), and bets when the market price is out of line.', data: 'Coinbase / Kraken spot & candles',
    tune: (A) => [slider(A, { label: 'Volatility assumption', path: 'crypto.volMult', min: 0.6, max: 2, step: 0.05, fmt: (v) => v.toFixed(2) + '×', hint: 'Higher = expect bigger price swings → less certain, fewer bets.' }), slider(A, { label: 'Tail risk (lower = more crash/spike risk)', path: 'crypto.tailDof', min: 3, max: 10, step: 1, fmt: (v) => String(v) })] },
  finance: { icon: 'chart', name: 'Indices & commodities', model: 'finance', fam: 'finance', blurb: 'Prices S&P 500, Nasdaq-100, Dow, oil and gold markets from the live level, the options market\'s own volatility index (VIX-type) and recent trading, counting only the hours the market is open. Heavily arbitraged, so it starts small and only grows if it proves itself.', data: 'Yahoo Finance charts · VIX/VXN/OVX/GVZ (desktop app, Android app or runner)',
    tune: (A) => [slider(A, { label: 'Volatility assumption', path: 'finance.volMult', min: 0.6, max: 2, step: 0.05, fmt: (v) => v.toFixed(2) + '×', hint: 'Higher = expect bigger moves → less certain, fewer bets.' }), note('Web pages cannot reach this data feed, so this bot trades in the desktop app, the Android app or the 24/7 runner. On the website it stays idle.')] },
  sports: { icon: 'ball', name: 'Sports', model: 'sports', fam: 'sports', blurb: 'Tracks live scores and the clock for NBA, NFL, NHL, MLB, college and soccer, turns them into a win probability, and bets when Kalshi prices lag the scoreboard.', data: 'ESPN live scoreboard & odds',
    tune: (A) => [slider(A, { label: 'Score volatility', path: 'sports.sigmaScale', min: 0.6, max: 2, step: 0.05, fmt: (v) => v.toFixed(2) + '×', hint: 'Higher = comebacks are likelier → less certain, fewer bets.' })] },
  politics: { icon: 'shield', name: 'Elections & politics', model: 'elections', also: ['politics'], fam: 'elections', fams: ['elections', 'politics'], blurb: 'Election winners, primaries, bills, approval ratings and executive actions. The price comes from polls-and-precedent models where the bot has them (executive-order ladders, approval ratings) and otherwise from the same question on Polymarket — used only when that market is liquid and the wording matches closely — with a check for breaking news.', data: 'Kalshi series categories · Polymarket (verified matches) · news headlines',
    tune: (A) => [slider(A, { label: 'Minimum matched-market volume', path: 'events.minCrossVolume', min: 5000, max: 200000, step: 5000, fmt: (v) => '$' + Math.round(v / 1000) + 'k', hint: 'Only trust a cross-venue price when at least this much money has traded on it.' })] },
  economics: { icon: 'chart', name: 'Economics', model: 'economics', fam: 'economics', blurb: 'CPI, jobs, Fed decisions, GDP, gas prices and similar releases. Priced from a liquid, closely matching market elsewhere when one exists, otherwise from learned price rules on Kalshi\'s own settled history.', data: 'Kalshi categories & settled history · Polymarket (verified matches)', tune: () => [note('This bot stays silent on any market without a verified source — no guessing.')] },
  culture: { icon: 'play', name: 'Culture', model: 'culture', fam: 'culture', blurb: 'Movies, music charts, awards, TV and "will X say Y" mention markets. Priced only from a liquid matching market elsewhere or a learned price rule.', data: 'Kalshi categories · Polymarket (verified matches)', tune: () => [note('This bot stays silent on any market without a verified source — no guessing.')] },
  techsci: { icon: 'cpu', name: 'Tech & Science', model: 'techsci', fam: 'techsci', blurb: 'AI model releases, product launches, company milestones, space and science markets. Priced only from a liquid matching market elsewhere or a learned price rule.', data: 'Kalshi categories · Polymarket (verified matches)', tune: () => [note('This bot stays silent on any market without a verified source — no guessing.')] },
  world: { icon: 'layers', name: 'World', model: 'world', fam: 'world', blurb: 'International events, health and transportation markets. Priced only from a liquid matching market elsewhere or a learned price rule.', data: 'Kalshi categories · Polymarket (verified matches)', tune: () => [note('This bot stays silent on any market without a verified source — no guessing.')] },
  calibration: { icon: 'chart', name: 'Learned rules', model: 'calibration', fam: 'calibration', blurb: 'For any market without its own model: price bands that history shows paid off even after fees, found in the Strategy Lab and checked on data they had never seen.', data: 'Kalshi settled-market history',
    tune: (A) => [A.engine.calibRules.length ? h('p', { class: 'hint' }, `${A.engine.calibRules.length} learned rule(s) active.`) : note('No rules yet. Open Strategies → Strategy Lab and run a search; only rules that pass the out-of-sample test are kept.')] },
  arb: { icon: 'swap', name: 'Arbitrage', model: 'arbitrage', fam: 'arb', blurb: 'Looks for sets of related markets whose prices add up to a guaranteed profit, buys the whole basket, and holds it to the end. No prediction involved.', data: 'Kalshi order books',
    tune: (A) => [toggle(!!A.engine.s.exec.allowMultiLeg, (v) => { A.engine.s.exec.allowMultiLeg = v; A.save(); A.engine.applySettings(); }, 'Allow multi-leg baskets with REAL money (a partly filled basket is a real risk)')] },
};

function famStats(e, fam) { const fs = fam === 'elections' ? ['elections', 'politics'] : [fam]; return e.ledger.stats((c) => fs.includes(c.family)); }

async function quickTest(A, key, onTick) {
  const st = STRATS[key], clock = { t: Date.parse('2026-06-10T12:00:00Z') }, now = () => clock.t;
  const world = createDemoWorld({ now, seed: 'quick-' + key + '-' + (Date.now() % 997) });
  const s = demoSettings(DEFAULTS);
  for (const sec of ['edge', 'risk', 'exec', 'learn', 'weather', 'crypto', 'finance', 'sports']) s[sec] = { ...s[sec], ...structuredClone(A.engine.s[sec]) };
  s.weather.ensembleModels = ['gfs025', 'ecmwf_ifs025', 'icon_seamless_eps']; // the simulated exchange only knows these three
  s.learn.deepScan = false; // a quick test is not the place for the historical scan
  s.growth = { mode: 'off', threshold: 100, taper: 0.25 }; // a quick test is about one model, on the demo's $1,000
  s.risk.dailyLossPct = 0.9; s.risk.maxDrawdownPct = 0.9; s.autoTrade = true;
  for (const m of Object.keys(s.models)) s.models[m] = m === st.model;
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now, demo: true });
  await eng.init(); eng.running = true;
  let i = 0;
  for (let m = 0; m < 120; m += 2) { clock.t += 120_000; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); onTick?.(m / 120); await new Promise((r) => setTimeout(r, 0)); }
  const rows = eng.ledger.closedTrades().filter((c) => c.family === st.fam);
  return { rows, stats: eng.ledger.stats((c) => c.family === st.fam), open: eng.ledger.positions.size };
}

function strategyModal(A, key) {
  const e = A.engine, st = STRATS[key], s = e.s;
  const results = () => {
    const rows = e.ledger.closedTrades().filter((c) => c.family === st.fam), sx = famStats(e, st.fam);
    let cum = 0;
    const pts = rows.map((c) => [c.closedAt, (cum += c.pnl)]);
    const preds = e.preds.filter((p) => p.family === st.fam);
    const curve = calibrationCurve(preds);
    const g = e.gates[st.fam], k = e.learned[st.fam];
    return { el: h('div', { class: 'stack' },
      h('div', { class: 'kpis' }, kpi('Win rate', sx.n ? pc(sx.winRate) : '—', `${sx.n} finished trades`, sx.n && sx.winRate >= 0.5 ? 'pos' : ''), kpi('Profit / loss', sx.n ? money(sx.pnl) : '—', sx.n ? fmtPct(sx.roi, 1) + ' on money risked' : '', cls(sx.pnl)), kpi('Avg win / loss', sx.n ? `${money(sx.avgWin)} / ${money(-sx.avgLoss)}` : '—'), kpi('Model trust', k ? fmtK(k.k) : '—', k ? `from ${k.n} settled bets` : 'learning…')),
      pts.length > 1 ? h('div', null, h('div', { class: 'eyebrow' }, 'Cumulative profit'), lineChart([{ data: pts, color: cum >= 0 ? 'var(--pos)' : 'var(--neg)' }], { h: 180, yFmt: (v) => '$' + v.toFixed(0), xFmt: (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), zero: true })) : note('The profit chart appears after a couple of finished trades.'),
      curve.some((b) => b.n) ? h('div', null, h('div', { class: 'eyebrow' }, 'Is the model honest? (says 70% → should happen ~70%)'), reliabilityChart(curve, 260)) : null,
      g ? note(g.pass ? 'Cleared for real-money trading by the statistical gate.' : 'Paper only for now: ' + (g.reasons[0] || 'not enough evidence yet'), g.pass ? 'good' : '') : null,
      rows.length ? h('div', { class: 'tlist' }, [...e.trades()].filter((r) => r.family === st.fam).slice(0, 8).map((r) => h('button', { class: 'tradecard', type: 'button', onClick: () => openTrade(A, r) }, h('div', null, h('div', { class: 'ttl' }, r.title || r.ticker), h('div', { class: 'sub' }, `${String(r.side).toUpperCase()} ×${r.qty} · ${r.status}`)), h('span', { class: 'amt ' + cls(r.pnl) }, isNum(r.pnl) ? money(r.pnl) : '…')))) : null) };
  };
  const tune = () => {
    const out = h('div');
    const run = btn('Test this strategy now', async () => {
      run.disabled = true; out.replaceChildren(h('div', { class: 'progress' }, h('i', { style: { width: '3%' } })));
      try {
        const bar = out.querySelector('i');
        const r = await quickTest(A, key, (f) => { bar.style.width = Math.round(f * 100) + '%'; });
        out.replaceChildren(h('div', { class: 'stack' }, h('div', { class: 'kpis' }, kpi('Trades', String(r.stats.n)), kpi('Win rate', r.stats.n ? pc(r.stats.winRate) : '—', '', r.stats.winRate >= 0.5 ? 'pos' : ''), kpi('Profit / loss', money(r.stats.pnl), '', cls(r.stats.pnl))), note('Two simulated hours on the demo exchange with your current settings. Synthetic data — it proves the strategy runs end to end; it does not predict real-market results.')));
      } catch (er) { out.replaceChildren(note('Test failed: ' + (er.message || er), 'bad')); }
      run.disabled = false;
    }, { kind: 'primary', ico: 'play' });
    const reset = btn('Reset to defaults', () => { for (const sec of ['weather', 'crypto', 'sports']) if (sec === st.model || sec === st.fam) Object.assign(s[sec], structuredClone(DEFAULTS[sec])); if (st.fam === 'arb') s.exec.allowMultiLeg = DEFAULTS.exec.allowMultiLeg; A.save(); e.applySettings(); toast('Defaults restored', 'good'); }, { kind: 'ghost' });
    return { el: h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'Changes apply immediately. Tip: tweak one thing, run the test, compare.'), ...st.tune(A), h('hr', { class: 's' }),
      h('div', { class: 'eyebrow' }, 'Applies to every strategy'),
      slider(A, { label: 'Minimum win chance', path: 'edge.minWinProb', min: 30, max: 90, step: 1, scale: 100, fmt: pctFmt(), hint: 'Only bet when the model says it wins at least this often. Higher = more wins, fewer bets.' }),
      slider(A, { label: 'Minimum edge after fees', path: 'edge.minEdge', min: 1, max: 10, step: 0.5, scale: 100, fmt: (v) => v.toFixed(1) + '¢', hint: 'How much better than the price the bet must be, even after a safety margin.' }),
      h('div', { class: 'rowx' }, run, reset), out) };
  };
  const how = () => ({ el: h('div', { class: 'stack' }, h('p', null, st.blurb), h('div', { class: 'kv' }, h('span', null, 'Data used'), h('b', null, st.data), h('span', null, 'Status'), h('b', null, s.models[st.model] ? 'On' : 'Off')), note('Every number comes from real data feeds in Paper/Live mode, or from the simulator in Demo mode. The bot logs each prediction and later checks it against what actually happened — that track record is what decides how much the model is trusted.')) });
  const t = tabbed([{ id: 'res', label: 'Results', render: results }, { id: 'tune', label: 'Tune', render: tune }, { id: 'how', label: 'How it works', render: how }], 'res');
  modal(st.name, t.el, (close) => [btn('Done', close, { kind: 'primary' })], { wide: true });
}

function strategyOverview(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, s = e.s, g = e.getState();
    root.replaceChildren(
      h('p', { class: 'hint' }, 'Each strategy is a separate bot. Turn them on or off, see how each one is doing, and tweak how cautious it is. Tap a card for the full picture.'),
      h('div', { class: 'strats' }, Object.entries(STRATS).map(([key, st]) => {
        const sx = famStats(e, st.fam), on = !!s.models[st.model], k = e.learned[st.fam];
        return h('div', { class: 'strat' + (on ? '' : ' off') },
          h('div', { class: 'hd' }, h('span', { class: 'ic' }, icon(st.icon, 22)), h('b', null, st.name), toggle(on, (v) => { s.models[st.model] = v; for (const m of st.also || []) s.models[m] = v; A.save(); e.applySettings(); render(); })),
          h('p', { class: 'd' }, st.blurb),
          h('div', { class: 'st' }, h('div', null, h('small', null, 'Trades'), h('b', null, String(sx.n))), h('div', null, h('small', null, 'Win rate'), h('b', null, sx.n ? pc(sx.winRate) : '—')), h('div', null, h('small', null, 'Profit'), h('b', { class: cls(sx.pnl) }, sx.n ? money(sx.pnl) : '—'))),
          st.fam !== 'arb' ? h('div', null, h('div', { class: 'rowx' }, h('small', { class: 'muted' }, 'Model trust (learned from results)'), h('span', { class: 'sp' }), h('small', null, k ? `${fmtK(k.k)} · ${k.n} settled` : 'learning…')), h('div', { class: 'trustbar' }, h('i', { style: { width: Math.round((k ? k.k : s.learn.priorK) * 100) + '%' } }))) : null,
          h('div', { class: 'rowx' }, btn('Analyze & tweak', () => strategyModal(A, key), { kind: 'primary sm', ico: 'sliders' }), g.gates[st.fam]?.pass ? pill('cleared for live', 'pos') : null));
      })),
      ruleStrategies(A, render));
  };
  render();
  return { el: root, update: render };
}

/** v6.10 — the two rule-based strategies (overnight weather, tick floor): their record, whether it qualifies for real money, and the switches */
function ruleStrategies(A, render) {
  const e = A.engine, s = e.s;
  if (!s.strategies || typeof e.strategyStatus !== 'function') return null;
  const st = e.strategyStatus();
  const card1 = (key, name, ic, blurb) => {
    const cfg = s.strategies[key], S = st[key], r = S.record;
    return h('div', { class: 'strat' + (cfg.enabled === false ? ' off' : '') },
      h('div', { class: 'hd' }, h('span', { class: 'ic' }, icon(ic, 22)), h('b', null, name), toggle(cfg.enabled !== false, (v) => { cfg.enabled = v; A.save(); e.applySettings(); render(); })),
      h('p', { class: 'd' }, blurb),
      h('div', { class: 'st' }, h('div', null, h('small', null, 'Settled'), h('b', null, String(r.n))), h('div', null, h('small', null, 'Win rate'), h('b', null, r.n ? pc(r.winRate) : '—')), h('div', null, h('small', null, 'Profit'), h('b', { class: cls(r.pnl) }, r.n ? money(r.pnl) : '—'))),
      note(S.gate.pass ? `Its record qualifies for real money: ${S.gate.reason}` : `Paper only for now: ${S.gate.reason}`, S.gate.pass ? 'good' : ''),
      S.stop && !S.stop.ok ? note(S.stop.reason, 'bad') : null,
      S.note ? h('small', { class: 'muted' }, S.note) : null,
      h('div', { class: 'rowx' }, h('small', { class: 'muted' }, 'Use real money once it qualifies'), h('span', { class: 'sp' }), toggle(cfg.live === true, (v) => { cfg.live = v; A.save(); e.applySettings(); render(); })),
      S.realMoney ? pill('trading real money', 'pos') : pill(cfg.live === true ? 'real money once it qualifies' : 'paper', ''));
  };
  return h('div', { class: 'stack' },
    h('div', { class: 'eyebrow' }, 'Rule-based strategies (paper first)'),
    h('p', { class: 'hint' }, 'From the overnight audit reports. Both paper-trade on real prices and only use real money after their own settled record clears the bar. Their bets are held to the end, never sold early.'),
    h('div', { class: 'strats' },
      card1('overnight', 'Overnight weather', 'cloud', 'Daily-high temperature ladders (24 cities) and the any-rain series, decided hourly 00:00-08:00 UTC when the win chance is 75% or more. Held-out backtest: 76.3% won, +10.3¢ a contract (not pre-registered; December weaker).'),
      card1('tickFloor', 'Tick floor', 'layers', 'When one side is bid at 1¢, buy the other at 99¢ and hold. About +0.7¢ a contract measured; one loss costs about 99¢, so it stops itself after a loss.')));
}

export function strategiesPage(A) {
  const items = [
    { id: 'over', label: 'My strategies', render: () => strategyOverview(A) },
    { id: 'edge', label: 'Edge Map', render: () => edgeMapView(A) },
    { id: 'perf', label: 'Performance', render: () => analytics(A) },
    { id: 'models', label: 'Model accuracy', render: () => predictions(A) },
    { id: 'lab', label: 'Strategy Lab', render: () => lab(A) },
    { id: 'bt', label: 'Backtest', render: () => backtest(A) },
    { id: 'test', label: 'Self-test', render: () => selftestView(A) },
  ];
  const t = tabbed(items, A.focus?.tab || A.tab.strategies || 'over', (x) => { A.tab.strategies = x; });
  A.focus = null;
  return { el: t.el, update: () => t.update() };
}

// ------------------------------------------------------------------ settings
export function settingsPage(A) {
  const e = A.engine, s = e.s, real = A.real;
  const commit = () => { A.save(); e.applySettings(); A.top(); };
  const srow = (label, desc, control, kw = '', full = false) => ({ label, kw: `${label} ${desc} ${kw}`.toLowerCase(), el: h('div', { class: 'srow' + (full ? ' full' : '') }, h('div', { class: 'lt' }, h('b', null, label), desc ? h('small', null, desc) : null), control) });
  const num = (path, { min, step = 'any', scale = 1, w } = {}) => h('input', { type: 'number', min, step, value: +(getP(s, path) * scale).toFixed(6), style: w ? { maxWidth: w } : null, onChange: (ev) => { const v = parseFloat(ev.target.value); if (Number.isFinite(v)) { setP(s, path, v / scale); commit(); } } });
  const sw = (path) => toggle(!!getP(s, path), (v) => { setP(s, path, v); commit(); });
  const sl = (o) => slider(A, o);
  const diagOut = h('div');
  const resetDials = () => {
    if (A.mode === 'demo') return toast('Switch to Paper or Live first — the demo has its own fixed settings.', 'bad');
    if (!confirm('Reset every slider and limit to its default? Your account, Kalshi key, mode, arming and paper balance are kept.')) return;
    resetTuning(s); commit(); A.nav('settings'); toast('Settings reset to defaults (Balanced style)', 'good');
  };
  const styleCards = h('div', { class: 'styles' });
  const paintStyles = () => { const cur = detectPreset(s); styleCards.replaceChildren(...Object.entries(PRESETS).map(([k, p]) => h('button', { type: 'button', class: 'stylecard' + (cur === k ? ' on' : ''), onClick: () => { if (presetWarning(k) && !confirm(presetWarning(k))) return; applyPreset(s, k); commit(); paintStyles(); toast(`${p.label} style applied`, 'good'); } }, h('b', null, p.label), h('small', null, p.blurb)))); };
  paintStyles();
  const sections = [
    { id: 'account', title: 'Account & Kalshi', ico: 'key', blurb: 'Your sign-in and your Kalshi connection. Demo and Paper never need a Kalshi key.', rows: [
      { label: 'your account sign in password backup', kw: 'your account sign in sign out password backup email delete guest', el: accountCard(A) },
      ...(isNativeApp() || window.KQE_DESKTOP ? [] : [{ label: 'get the app download install web app', kw: 'get app download install web app windows mac linux chromebook zip browser pwa home screen', el: h('div', { class: 'srow full' }, h('div', { class: 'lt' }, h('b', null, 'Get the app'), h('small', null, 'Run it from your own computer in a normal browser tab.')), getAppCard()) }]),
      srow('Live trading', 'Arm, test the connection and start trading real money — every step guided.', h('div', { class: 'rowx' }, btn('Test connection', () => A.reconnect(), { kind: 'sm', ico: 'refresh' }), btn(A.real.s.liveArmed && A.mode === 'live' ? 'Live settings' : 'Go live', () => openGoLive(A), { kind: 'sm primary', ico: 'bolt' })), 'live arm armed go live real money trade now test connection reconnect'),
      { label: 'connect kalshi account api key', kw: 'connect kalshi account api key id private key pem login real balance environment production demo test order', el: connectCard(A) },
      srow('Paper money', 'Starting balance for simulated trading.', h('div', { class: 'rowx' }, num('paperBankroll', { min: 10, w: '130px' }), btn('Reset', async () => { if (confirm('Erase the paper account and start over?')) { await e.resetPaper(s.paperBankroll); toast('Paper account reset', 'good'); } }, { kind: 'sm' })), 'bankroll reset starting balance'),
      isDesktopHost()
        ? srow('Connection', isDesktopLocal() ? 'You are in the desktop app: Kalshi is called through the Kalshi Quant program on this computer. Nothing else to set up.' : 'This phone goes through the Kalshi Quant app on your computer. Keep it running.', pill('Direct', 'pos'), 'proxy cors relay worker blocked failed fetch connection desktop app')
        : isNativeApp()
        ? srow('Connection', 'You are in the Android app: Kalshi is called directly from this phone. Nothing else to set up.', pill('Direct', 'pos'), 'proxy cors relay worker blocked failed fetch connection app android')
        : { label: 'connection relay android app', kw: 'proxy cors relay worker blocked failed fetch connection app android install download', el: h('div', { class: 'srow full' }, h('div', { class: 'lt' }, h('b', null, 'Connection'), h('small', null, 'Web browsers cannot send signed orders to Kalshi. For live trading run the web app on your computer (Windows, Mac, Linux) or install the Android app — no setup — or add a relay below.')), h('div', { class: 'rowx wrap' }, webAppButtons(), h('a', { class: 'btn', href: appDownloadUrl(), target: '_blank', rel: 'noopener' }, icon('download', 18), 'Get the Android app')), relayBox(A, () => toast('Relay saved — run Test connection to confirm', 'good'))) },
    ] },
    { id: 'desktop', title: isDesktopHost() ? 'Desktop app & phone' : 'Desktop app', ico: 'swap', blurb: isDesktopHost() ? 'Put the app on your phone and see which device trades live.' : 'Windows, Mac and Linux — live trading with just your key, plus your phone by QR code.', rows: [
      { label: 'desktop app phone qr tailscale wifi', kw: 'desktop app phone qr code tailscale wifi wi-fi connect iphone android windows mac linux chromebook install shortcut quit lease', el: h('div', { class: 'srow full' }, desktopCard(A)) },
    ] },
    { id: 'style', title: 'Trading style', ico: 'sliders', blurb: 'The easiest way to set how bold the bot is.', rows: [
      { label: 'style safe balanced active preset', kw: 'style safe balanced active preset aggressive conservative', el: h('div', { class: 'srow full' }, styleCards) },
      srow('Auto-trade', 'Let the bot place trades by itself (simulated unless Live is armed).', sw('autoTrade'), 'auto trade automatic bot'),
      srow('Small-account Turbo', 'With a small balance the normal percentage limits round down to less than one contract, so the bot cannot trade. Turbo allows small whole-contract bets (a floor of a few percent of your balance per bet, bigger only for strategies that have earned it) while your balance is small, then fades out. It never lowers the edge the bot demands and never sells early.', h('div', { class: 'stack' }, segmented([['auto', 'Auto'], ['always', 'Always on'], ['off', 'Off']], s.growth.mode, (v) => { s.growth.mode = v; commit(); toast(v === 'off' ? 'Turbo off — normal limits at every balance' : v === 'always' ? 'Turbo always on — fast mode at every balance' : `Turbo on automatically up to ${fmtUsd(s.growth.threshold, 0)}`, 'good'); }), h('small', { class: 'muted' }, e.turbo() > 0 ? `Turbo is active right now (${Math.round(e.turbo() * 100)}%).` : 'Turbo is not active at the current balance.')), 'turbo growth small account speed fast grow quickly 100 balance'),
      srow('Turbo applies up to', 'In Auto, full Turbo while your balance is at or below this; it fades out over the next 25%.', num('growth.threshold', { min: 10, w: '130px' }), 'turbo threshold balance small account'),
      srow('Minimum win chance', 'Only bet when the model says it wins at least this often. The main dial for win rate.', sl({ label: 'Minimum win chance', path: 'edge.minWinProb', min: 30, max: 90, step: 1, scale: 100, fmt: pctFmt() }), 'win rate probability conviction'),
      srow('Minimum edge', 'How much better than the price a bet must be after fees and a safety margin.', sl({ label: 'Minimum edge', path: 'edge.minEdge', min: 1, max: 10, step: 0.5, scale: 100, fmt: (v) => v.toFixed(1) + '¢' }), 'edge fees'),
      srow('Learn from results', 'Trust each model only as much as it has earned by beating the market.', sw('learn.enabled'), 'learning track record trust'),
    ] },
    { id: 'risk', title: 'Risk limits', ico: 'shield', blurb: 'Hard caps. The bot cannot go past these.', rows: [
      srow('Bet size', 'Fraction of the "ideal" Kelly bet to use. Smaller is gentler.', sl({ label: 'Bet size', path: 'risk.kellyFraction', min: 5, max: 50, step: 1, scale: 100, fmt: (v) => v + '% of Kelly' }), 'kelly size fraction'),
      srow('Max per trade', 'Largest share of your balance on one bet.', sl({ label: 'Max per trade', path: 'risk.maxTradePct', min: 0.5, max: 10, step: 0.5, scale: 100, fmt: pctFmt(1) }), 'per trade cap'),
      srow('Max dollars per order', 'Absolute cap per order — your safety net when going live.', num('risk.maxOrderUsd', { min: 1, w: '130px' }), 'order cap dollars live'),
      srow('Max total at risk', 'Share of your balance that can be in open bets at once.', sl({ label: 'Max total at risk', path: 'risk.maxTotalPct', min: 10, max: 90, step: 5, scale: 100, fmt: pctFmt() }), 'exposure total'),
      srow('Daily loss budget', 'As today\'s loss reaches this, bets shrink to about a third of normal size and only the best are taken. Trading stays on (with Hard stops it halts for the day).', sl({ label: 'Daily loss budget', path: 'risk.dailyLossPct', min: 1, max: 25, step: 1, scale: 100, fmt: pctFmt() }), 'daily loss stop halt budget'),
      srow('Drawdown shrink line', 'The further the account falls below its 7-day high, the smaller the bets; at this fall they are at their smallest. Trading stays on (with Hard stops it trips the kill switch here).', sl({ label: 'Drawdown shrink line', path: 'risk.maxDrawdownPct', min: 5, max: 50, step: 1, scale: 100, fmt: pctFmt() }), 'drawdown kill switch shrink'),
      srow('Smallest bet size', 'The least the capital governor will ever cut bets to, as a share of normal size.', sl({ label: 'Smallest bet size', path: 'risk.govFloor', min: 5, max: 100, step: 5, scale: 100, fmt: pctFmt() }), 'governor floor minimum size survive'),
      srow('Recovery speed', 'How many hours it takes for a drawdown to count for half as much after the last loss. Lower = bets return to full size sooner after a dip.', sl({ label: 'Recovery speed', path: 'risk.govHealHours', min: 2, max: 72, step: 2, fmt: (v) => 'half-healed in ' + v + ' h' }), 'recovery heal drawdown speed governor'),
      srow('Size up while winning', 'How much bigger bets may get (up to this share of normal) when the account is at its high after a profitable run. The caps above still apply.', sl({ label: 'Size up while winning', path: 'risk.boomMax', min: 100, max: 150, step: 5, scale: 100, fmt: pctFmt() }), 'boom hot streak size up compound'),
      srow('Hard stops (old behaviour)', 'Off = the capital governor (recommended). On = halt for the day at the loss budget and turn auto-trade off at the drawdown line.', sw('risk.hardStops'), 'hard stops kill switch halt governor'),
      srow('Max open bets', '', num('risk.maxOpenPositions', { min: 1, w: '110px' }), 'positions open'),
      srow('New orders per scan', 'Spreads entries out over time.', num('exec.maxPerCycle', { min: 1, w: '110px' }), 'orders cycle'),
    ] },
    { id: 'markets', title: 'Market scanning', ico: 'markets', blurb: 'What the bot looks at.', rows: [
      srow('Look-ahead window', 'Only markets closing within this many hours.', num('scan.horizonHours', { min: 1, w: '110px' }), 'horizon hours window'),
      srow('Widest spread allowed', 'Skip markets where buyers and sellers are far apart.', sl({ label: 'Widest spread', path: 'scan.maxSpread', min: 2, max: 30, step: 1, scale: 100, fmt: (v) => v + '¢' }), 'spread liquidity'),
      srow('Minimum order-book size', 'Skip thin markets.', num('scan.minAskSize', { min: 1, w: '110px' }), 'thin book size'),
      srow('Include combo markets', 'Multi-event parlays. Off is recommended.', sw('scan.includeCombos'), 'combos parlay mve'),
      srow('Full scan every (seconds)', '', num('scan.fullEverySec', { min: 10, w: '110px' }), 'frequency interval'),
    ] },
    { id: 'models', title: 'Strategies & data', ico: 'cpu', blurb: 'Switch bots on/off. Fine tuning lives in Strategies.', rows: [
      ...Object.entries(STRATS).map(([k, st]) => srow(st.name, st.data, toggle(!!s.models[st.model], (v) => { s.models[st.model] = v; for (const m of st.also || []) s.models[m] = v; commit(); }), `${k} strategy bot model`)),
      srow('Open strategies', 'See results and tweak each bot.', btn('Go to Strategies', () => A.nav('strategies'), { kind: 'sm', ico: 'arrow' }), 'tune parameters'),
    ] },
    { id: 'exec', title: 'Order execution', ico: 'bolt', blurb: 'How orders are placed.', rows: [
      srow('Move cash between Kalshi balances', 'Kalshi keeps separate balances for some market groups (crypto and commodities; tennis, baseball and basketball) and does not fund bot orders from your other cash. On: the bot moves your own money to the right balance just before it buys. Nothing leaves your account.', sw('exec.autoShardFunding'), 'shard exchange balance transfer crypto basketball insufficient funds'),
      srow('Order style', 'Taker pays a fee for instant fills. Maker waits at a better price.', h('select', { onChange: (ev) => { s.exec.style = ev.target.value; commit(); } }, [['taker', 'Taker — instant'], ['maker', 'Maker — patient']].map(([v, l]) => h('option', { value: v, selected: s.exec.style === v }, l))), 'taker maker fee'),
      srow('Sell early when overpriced by', 'Sell a bet early if the market pays this much above the bot\'s fair value.', sl({ label: 'Early-sell margin', path: 'exec.exitMargin', min: 1, max: 15, step: 0.5, scale: 100, fmt: (v) => v.toFixed(1) + '¢' }), 'exit sell early'),
      srow('Minimum hold time (seconds)', 'Stops the bot from flipping a bet on noise.', num('exec.minHoldSec', { min: 0, w: '110px' }), 'hold churn'),
      srow('Prove strategies before real money', 'On: a strategy paper-trades until it beats the market with statistical significance, then gets real money. Off ("trade now"): every strategy can place real orders right away, small while unproven.', sw('edge.requireGate'), 'gate live safety prove trade now'),
    ] },
    { id: 'always', title: 'Run while my phone is off', ico: 'bolt', blurb: 'This page only trades while it is open. For round-the-clock trading the same engine runs as a headless runner.', rows: [
      { label: 'run while phone is off 24/7 always on background github actions server runner', kw: 'run while phone is off 24/7 always on background github actions server runner export config bot.config.json auto trade', el: h('div', { class: 'srow full' }, h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'A web page cannot trade when the screen is off or the tab is closed. The runner is the same engine without the browser: free on GitHub Actions (no server) or on any machine that stays on. It reads the settings you export below. Your Kalshi key never goes in this file or in the repo — it lives in GitHub Secrets or the server\'s .env. The runner starts in practice/paper mode until you switch it to live there.'),
        h('div', { class: 'rowx' }, btn('Download bot.config.json', () => { download('bot.config.json', JSON.stringify(runnerConfig(s), null, 2), 'application/json'); toast('Saved — add it to the repo root (next to package.json)', 'good'); }, { kind: 'sm primary', ico: 'download' }),
          h('a', { class: 'btn sm', href: 'https://github.com/okmantz/KALSHI-TRADING-BOT/blob/main/docs/ALWAYS-ON.md', target: '_blank', rel: 'noopener' }, 'Step-by-step setup'))))},
    ] },
    { id: 'alerts', title: 'Phone alerts', ico: 'bolt', blurb: 'Get a message when the bot trades, hits a problem or trips a safety stop.', rows: [
      srow('Alert address', 'A Discord or Slack webhook, or an ntfy.sh topic address (free phone push: install the ntfy app and subscribe to your topic). Works while this page is open; for always-on alerts use the 24/7 runner.', h('input', { value: real.s.alerts?.webhookUrl || '', placeholder: 'https://ntfy.sh/your-secret-topic', autocomplete: 'off', spellcheck: 'false', onChange: (ev) => { real.s.alerts = { ...real.s.alerts, webhookUrl: ev.target.value.trim() }; A.notifier.url = real.s.alerts.webhookUrl; A.save(); } }), 'alerts notifications webhook discord slack ntfy phone push'),
      srow('Send a test alert', '', btn('Send test', async () => { if (!A.notifier.url) return toast('Add an alert address first', 'bad'); A.notifier.push('info', 'Test alert — it works.'); await A.notifier.flush(); toast('Test sent (check your phone)', 'good'); }, { kind: 'sm', ico: 'bolt' }), 'test alert'),
    ] },
    { id: 'look', title: 'Appearance', ico: 'sun', blurb: '', rows: [srow('Theme', 'Dark or light.', btn(document.documentElement.dataset.theme === 'light' ? 'Switch to dark' : 'Switch to light', () => { A.theme(); A.nav('settings'); }, { kind: 'sm', ico: document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun' }), 'dark light theme night')] },
    { id: 'data', title: 'Data & backup', ico: 'download', blurb: '', rows: [
      srow('Export all trades', 'Spreadsheet-ready CSV with the data behind every trade.', h('div', { class: 'rowx' }, btn('CSV', () => download('kalshi-trades.csv', toCsv(e.trades().map(flattenTrade)), 'text/csv'), { kind: 'sm primary', ico: 'download' }), btn('JSON', () => download('kalshi-trades.json', JSON.stringify(e.trades(), null, 2), 'application/json'), { kind: 'sm' })), 'export trades csv json'),
      srow('Full backup', 'Settings, ledgers and prediction log.', btn('Download backup', () => download('kalshi-quant-backup.json', JSON.stringify({ settings: { ...s, keyId: '' }, ledgers: e.ledgers, predictions: e.preds, calibRules: e.calibRules }), 'application/json'), { kind: 'sm' }), 'backup'),
      srow('Clear prediction log', 'Model accuracy and trust start over.', btn('Clear', async () => { if (confirm('Delete all logged predictions?')) { await e.store.clear('predictions'); e.preds = []; e.lastLogged.clear(); e.refreshGates(); e.refreshLearn(); toast('Cleared'); } }, { kind: 'sm' }), 'predictions reset'),
      srow('Reset to default', 'Every slider and limit back to its default. Your account, Kalshi key, mode and paper balance are kept.', btn('Reset to default', resetDials, { kind: 'sm danger', ico: 'refresh' }), 'defaults reset restore sliders'),
    ] },
    { id: 'diagnostics', title: 'Diagnostics', ico: 'shield', blurb: 'Check every data feed.', rows: [
      srow('Connection test', 'Checks Kalshi, weather, sports and crypto feeds.', btn('Run test', async () => { diagOut.replaceChildren(h('p', { class: 'muted' }, 'Testing…')); const r = await e.diagnostics(); diagOut.replaceChildren(table('diag', [{ k: 'ok', label: '', hideLabel: true, r: (x) => h('span', { class: x.ok === true ? 'dot-ok' : x.ok === false ? 'dot-bad' : 'dot-na' }) }, { k: 'name', label: 'Check' }, { k: 'ms', label: 'ms', align: 'r' }, { k: 'detail', label: 'Result', wide: true, r: (x) => x.ok === false ? h('span', { class: 'neg diagfix' }, x.detail, ' ', fixButton(A, new Error(`${x.name}: ${x.detail}`))) : h('span', { class: 'muted' }, x.detail) }], r)); }, { kind: 'sm primary', ico: 'shield' }), 'connection test diagnostics cors failed'),
      { label: 'results', kw: 'results diagnostics', el: diagOut },
    ] },
    { id: 'about', title: 'About', ico: 'info', blurb: '', rows: [{ label: 'about', kw: 'about honest not financial advice disclaimer', el: h('p', { class: 'hint', style: { padding: '14px 0' } }, 'Research software, not financial advice. Trading can lose money. Nothing here guarantees profit: wins in Demo mode come from a simulator, and the only honest test is Paper mode on real markets. The bot shows its own measured win rate and accuracy so you can judge it.') }] },
  ];
  // ---- the learning rows (new in v6): how the bot teaches itself and how it is allowed to use what it learned
  const ql = e.quick || {}, qlLast = ql.last;
  const learnRows = [
    srow('Learn from results', 'Trust each strategy only as much as it has earned by beating the market price on settled questions.', sw('learn.enabled'), 'learning track record trust'),
    srow('Quick Learn', 'When the bot starts (and every few hours) it replays its models on Kalshi\'s own recently settled markets, so the scorecards fill in minutes instead of weeks. Uses only real settled results and data that existed at the time.', h('div', { class: 'stack' }, sw('learn.quickLearn'), h('small', { class: 'muted' }, ql.running ? `Running… ${ql.progress?.text || ''}` : qlLast?.ts ? `Last run ${new Date(qlLast.ts).toLocaleString()}: ${qlLast.settled ?? 0} settled markets, ${Object.values(qlLast.backfill || {}).reduce((a, b) => a + b, 0)} replayed predictions, ${qlLast.rules ?? 0} price-pattern rule(s).` : 'Not run yet — it starts after the first scan.'), btn(ql.running ? 'Learning…' : 'Run Quick Learn now', async (ev) => { ev.target.disabled = true; toast('Quick Learn started — this takes a minute or two', 'good'); await e.runQuickLearn({ force: true }); A.nav('settings'); }, { kind: 'sm', ico: 'refresh' })), 'quick learn replay history backfill learn fast'),
    srow('Learn with small real bets', 'In Live: a strategy that has not passed the proving gate yet may still place REAL bets — only ones that clear the full edge test, each capped at the amount below, a few at a time. Off: unproven strategies paper-trade only.', sw('edge.probationLive'), 'probation learning bets small real money unproven trade now'),
    srow('Activity floor (stay active)', 'Keeps the bot trading when nothing clears the full-size bar: a few small bets a day on liquid favorites with a tight spread. By default it only takes bets its own estimate does not expect to lose after fees, so some days it places fewer than the target. Off: full-size and exploration bets only.', sw('edge.floor'), 'activity floor trade every day stay active minimum trades per day'),
    srow('Activity bets per day', 'How many bets the floor aims for each UTC day (real strategy bets count toward it).', num('edge.floorPerDay', { min: 0, step: 1, w: '110px' }), 'activity floor trades per day'),
    srow('Allowed expected loss per contract (¢)', '0 (default): never place a bet the bot expects to lose. Raising it fills the daily target more often and costs money on average; 5 was the old behaviour.', num('edge.floorMaxCost', { min: 0, step: 1, scale: 100, w: '110px' }), 'activity floor expected loss cost per contract negative edge'),
    srow('Largest activity bet ($)', 'The most one activity bet can cost.', num('edge.floorUsd', { min: 0.5, w: '110px' }), 'activity floor bet size dollars'),
    srow('Largest learning bet', 'The most a single learning bet (strategy not yet proven) can cost.', num('risk.probationMaxUsd', { min: 0.5, w: '110px' }), 'probation learning bet cap dollars'),
    srow('Open learning bets at once', '', num('risk.probationMaxOpen', { min: 0, w: '110px' }), 'probation learning open'),
    srow('Prove strategies before full-size bets', 'On: a strategy bets full size only after it beats the market with statistical significance. Off ("trade now"): every strategy bets full size right away (not recommended).', sw('edge.requireGate'), 'gate live safety prove trade now full size'),
    srow('Auto-tune', 'Every few hours the bot re-checks its minimum-edge and safety-margin settings against settled results, and changes them only if the newer half of the history confirms the improvement.', h('div', { class: 'stack' }, sw('learn.autoTune'), h('small', { class: 'muted' }, e.tune?.ts ? (e.tune.applied ? `Last check ${new Date(e.tune.ts).toLocaleString()}: using ${(e.tune.minEdge * 100).toFixed(0)}¢ minimum edge, margin ${e.tune.zConf}.` : `Last check ${new Date(e.tune.ts).toLocaleString()}: kept your settings — ${e.tune.why}.`) : 'Not checked yet.')), 'auto tune optimize optimise threshold'),
  ];
  // the old "Prove strategies" and "Learn from results" rows now live on the Learning page
  for (const sec of sections) sec.rows = sec.rows.filter((r) => !/^(prove strategies before real money|learn from results) /.test(r.kw));
  const byId = Object.fromEntries(sections.map((x) => [x.id, x]));
  const rowsOf = (...ids) => ids.flatMap((id) => byId[id]?.rows || []);
  /** the Settings sidebar: each item opens its own page */
  const pages = [
    { id: 'account', title: 'Account & Kalshi', ico: 'key', blurb: byId.account.blurb, rows: rowsOf('account') },
    { id: 'style', title: 'Trading style', ico: 'sliders', blurb: 'How bold the bot is, in one tap — plus the two main dials.', rows: rowsOf('style') },
    { id: 'learning', title: 'Learning', ico: 'chart', blurb: 'How the bot teaches itself, and how much it may bet while it is still proving itself.', rows: learnRows },
    { id: 'risk', title: 'Risk limits', ico: 'shield', blurb: byId.risk.blurb, rows: rowsOf('risk') },
    { id: 'markets', title: 'Markets & strategies', ico: 'markets', blurb: 'Which markets are scanned and which bots are switched on.', rows: rowsOf('models', 'markets') },
    { id: 'exec', title: 'Orders', ico: 'bolt', blurb: byId.exec.blurb, rows: rowsOf('exec') },
    { id: 'devices', title: 'Phone & alerts', ico: 'swap', blurb: 'Watch and control the bot from your phone, and get a message when it trades.', rows: rowsOf('desktop', 'alerts') },
    { id: 'always', title: 'Run 24/7', ico: 'bolt', blurb: byId.always.blurb, rows: rowsOf('always') },
    { id: 'data', title: 'Data & backup', ico: 'database', blurb: byId.data?.blurb, rows: rowsOf('data') },
    { id: 'diagnostics', title: 'Diagnostics', ico: 'info', blurb: byId.diagnostics?.blurb, rows: rowsOf('diagnostics') },
    { id: 'about', title: 'Appearance & about', ico: 'sun', blurb: 'Theme, version and the fine print.', rows: rowsOf('look', 'about') },
  ].filter((pg) => pg.rows.length);
  const OLD = { desktop: 'devices', alerts: 'devices', models: 'markets', look: 'about' };
  const root = h('div', { class: 'stack' });
  const search = h('input', { type: 'search', placeholder: 'Search all settings…  (try “risk”, “export”, “key”)', onInput: () => paint() });
  const nav = h('nav', { class: 'setnav', 'aria-label': 'Settings sections' });
  const content = h('div', { class: 'stack' });
  const want = A.focus?.section || A.sub || A.tab.settings; A.focus = null;
  let cur = pages.find((pg) => pg.id === (OLD[want] || want))?.id || pages[0].id;
  const open = (id) => { cur = id; A.tab.settings = id; search.value = ''; try { history.replaceState(null, '', '#settings/' + id); } catch { /* sandboxed */ } paint(); window.scrollTo?.({ top: 0, behavior: 'smooth' }); };
  function paint() {
    const q = search.value.trim().toLowerCase();
    nav.replaceChildren(...pages.map((pg) => h('button', { type: 'button', class: !q && pg.id === cur ? 'on' : '', 'aria-current': !q && pg.id === cur ? 'page' : null, onClick: () => open(pg.id) }, icon(pg.ico, 18), pg.title)));
    if (q) {
      const vis = pages.map((pg) => ({ pg, rows: pg.rows.filter((r) => r.kw.includes(q) || pg.title.toLowerCase().includes(q)) })).filter((x) => x.rows.length);
      content.replaceChildren(...(vis.length ? vis.map(({ pg, rows }) => h('section', { class: 'setsec', id: 'set-' + pg.id }, card(pg.title, rows.map((r) => r.el), { sub: pg.blurb }))) : [empty('No settings match', 'Try a different word, or ask the coach.', btn('Ask the coach', () => A.coach(search.value), { kind: '' }), 'search')]));
      return;
    }
    const pg = pages.find((x) => x.id === cur);
    setTimeout(() => { try { nav.querySelector('.on')?.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch { /* old browser */ } }, 0);
    content.replaceChildren(h('section', { class: 'setsec setpage', id: 'set-' + pg.id }, h('div', { class: 'sethead' }, h('span', { class: 'ic' }, icon(pg.ico, 22)), h('div', null, h('h2', null, pg.title), pg.blurb ? h('p', null, pg.blurb) : null)), card('', pg.rows.map((r) => r.el))));
  }
  paint();
  root.append(h('div', { class: 'settop' }, h('div', { class: 'searchbox' }, icon('search', 18), search), btn('Reset to default', resetDials, { kind: 'sm', ico: 'refresh', title: 'Reset sliders and limits to their defaults' })), h('div', { class: 'setlayout' }, nav, content));
  return { el: root };
}

// ------------------------------------------------------------------ coach
export function openCoach(A, query = '') {
  const e = A.engine;
  const input = h('input', { type: 'search', placeholder: 'What do you want to do?  e.g. “export trades”, “change risk”', value: query, autofocus: true });
  const res = h('div', { class: 'coachres' }), steps = h('div', { class: 'coachres' }), why = h('div');
  let close = () => {};
  const go = (g) => { close(); A.coachDo(g); };
  const paintRes = () => res.replaceChildren(...coachSearch(input.value, 6).map((r) => h('button', { type: 'button', onClick: () => go(r.go) }, icon('arrow', 16), h('span', { class: 'sp' }, r.label))));
  const paintSteps = () => { const st = e.getState(); steps.replaceChildren(...coachSteps({ mode: A.mode, running: e.running, scanned: !!st.scan.lastFull, autoTrade: e.s.autoTrade, nTrades: e.trades().length, nClosed: e.ledger.stats().n, hasKey: !!A.real.signer }).slice(0, 3).map((x, i) => h('div', { class: 'step' }, h('span', { class: 'n' }, i + 1), h('div', { class: 'tx' }, h('b', null, x.title), h('p', null, x.text)), btn(x.label, () => go(x.action), { kind: 'sm' })))); };
  input.addEventListener('input', paintRes);
  const showWhy = () => { const w = whyNoTrades(e); why.replaceChildren(h('div', { class: 'whybox' }, h('b', null, w.headline), h('ul', { style: { margin: 0, padding: 0 } }, w.lines.map((l) => h('li', null, l))))); };
  paintRes(); paintSteps();
  close = modal('Coach', h('div', { class: 'coachbox' }, h('div', { class: 'searchbox' }, icon('search', 18), input), res, h('div', { class: 'eyebrow' }, 'Your next steps'), steps, btn('Why isn\'t it trading?', showWhy, { ico: 'info' }), why), (c) => [btn('Close', c)]);
  if (query) paintRes();
  A._coachWhy = showWhy;
  setTimeout(() => input.focus(), 50);
}
