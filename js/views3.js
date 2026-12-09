// views3.js — Home, Connect wizard, Self-test, and the tabbed pages (Markets / Trade / Portfolio / Strategies / Settings).
import { h, card, kpi, pill, btn, note, help, empty, segmented, tabbed, table, cls, money, lineChart, sparkline, icon, toast, toggle, field } from './ui.js';
import { fmtUsd, fmtPct, fmtDur, isNum } from './util.js';
import { FAMILIES } from './analytics.js';
import { scanner, portfolio, execution } from './views1.js';
import { predictions, lab, backtest, analytics } from './views2.js';
import { runSelfTest } from './selftest.js';

const c1 = (x) => (isNum(x) ? Math.round(x * 100) + '¢' : '—');
const ago = (ts) => (ts ? fmtDur(Date.now() - ts) + ' ago' : 'never');
const FAM = { weather: ['cloud', 'acc', 'Weather'], crypto: ['coin', 'warn', 'Crypto'], sports: ['ball', 'pos', 'Sports'], calibration: ['chart', 'vio', 'Calibration'], arb: ['swap', 'vio', 'Arbitrage'], overnight: ['cloud', 'acc', 'Overnight weather'], tickfloor: ['layers', 'vio', 'Tick floor'] };
const famPill = (f) => pill((FAM[f] || [0, '', f])[2], (FAM[f] || [0, ''])[1]);

// ------------------------------------------------------------------ Home
export function home(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, st = e.getState(), snap = st.snap, s = e.s, stats = e.ledger.stats();
    const day = snap.equity - snap.dayStart;
    const eq = e.ledger.equityHistory.map(([t, v]) => [t, v]);
    const ready = e.cands.filter((c) => c.status === 'ready');
    const top = [...e.cands].filter((c) => c.status !== 'no-edge').slice(0, 5);
    const demo = A.mode === 'demo';
    const hero = card(null, h('div', { class: 'stack' },
      h('div', { class: 'rowx' }, h('span', { class: 'eyebrow' }, demo ? 'Simulated account' : s.mode === 'live' ? 'Live account' : 'Paper account'), h('span', { class: 'sp' }), e.running ? pill('● running', 'pos') : pill('stopped')),
      h('div', { class: 'big' }, fmtUsd(snap.equity)),
      h('div', { class: 'rowx' }, h('span', { class: 'num ' + cls(day) }, `${money(day)} today`), h('span', { class: 'muted' }, `· realised ${money(stats.pnl)} · cash ${fmtUsd(snap.cash)}`)),
      eq.length > 1 ? h('div', { style: { margin: '0 -6px' } }, sparkline(eq.map((p) => p[1]), { color: day >= 0 ? 'var(--pos)' : 'var(--neg)' })) : h('p', { class: 'muted' }, e.running ? 'Collecting data — the chart fills in as the engine runs.' : 'Press Start — the chart fills in as the engine scans.'),
      h('div', { class: 'rowx' },
        e.running ? btn('Stop', () => { A.stop(); }, { kind: 'lg', ico: 'stop' }) : btn(demo ? 'Start demo' : 'Start scanning', () => A.start(), { kind: 'primary lg', ico: 'play' }),
        h('div', { class: 'rowx' }, toggle(!!s.autoTrade, (v) => { s.autoTrade = v; A.save(); A.top(); }, 'Auto-trade ' + (demo || s.mode === 'paper' ? '(simulated fills)' : '(LIVE orders when armed)'))))), { cls: 'hero' });
    const kp = h('div', { class: 'kpis' },
      kpi('Signals ready', String(ready.length), `${e.cands.length} priced · ${st.arbs.length} arbs`, ready.length ? 'pos' : ''),
      kpi('Open positions', String(snap.openCount), `${fmtUsd(snap.exposure.total)} at risk`),
      kpi('Win rate', stats.n ? fmtPct(stats.winRate, 0) : '—', `${stats.n} closed trades`),
      kpi('Markets scanned', String(st.scan.nMarkets || 0), st.scan.lastFull ? ago(st.scan.lastFull) : 'not yet'));
    const gates = h('div', { class: 'stack' }, FAMILIES.map((f) => { const g = st.gates[f]; return h('div', { class: 'rowx', title: g ? g.reasons.join('\n') : '' }, famPill(f), h('span', { class: 'sp' }), pill(g?.pass ? 'cleared for live' : 'paper only', g?.pass ? 'pos' : 'warn')); }));
    const health = Object.entries(st.health);
    root.replaceChildren(
      segmented([['demo', 'Demo', 'flask'], ['paper', 'Paper', 'markets'], ['live', 'Live', 'bolt']], A.mode, (m) => A.setMode(m), { full: true }),
      hero, kp,
      h('div', { class: 'grid g32' },
        card('Best opportunities', table('home-sig', [
          { k: 't', label: 'Market', r: (c) => h('div', null, h('div', { class: 't1' }, c.title || c.ticker), h('div', { class: 't2' }, c.ticker)) },
          { k: 'm', label: 'Model', r: (c) => famPill(c.family) },
          { k: 'b', label: 'Bet', r: (c) => `${c.side.toUpperCase()} @ ${c1(c.price)}` },
          { k: 'e', label: 'Edge', align: 'r', r: (c) => h('b', { class: cls(c.evCons) }, (c.evCons * 100 >= 0 ? '+' : '') + (c.evCons * 100).toFixed(1) + '¢') },
        ], top, { empty: e.running ? 'Scanning… signals appear here.' : 'Start the engine to find opportunities.', onRow: () => A.nav('markets') }), { actions: btn('See all', () => A.nav('markets'), { kind: 'sm ghost' }) }),
        card('Safety gate', h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'A model may trade real money only after its logged predictions beat the market out-of-sample and paper trading is profitable after fees.'), gates))),
      h('div', { class: 'grid g2' },
        card('Data feeds', health.length ? h('div', { class: 'stack' }, health.map(([k, v]) => h('div', { class: 'rowx' }, h('span', { class: v.ok ? 'dot-ok' : 'dot-bad' }), h('b', null, k), h('span', { class: 'muted' }, v.ok ? `${v.ms}ms · ${ago(v.ts)}` : v.err)))) : h('p', { class: 'muted' }, 'No data pulled yet.')),
        card('Activity', h('div', { class: 'feed' }, [...e.logs].reverse().slice(0, 8).map((l) => h('div', { class: l.level }, h('span', { class: 't' }, new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), h('span', null, l.text))), e.logs.length ? null : h('p', { class: 'muted' }, 'Nothing yet.')))));
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Self-test
export function selftestView(A) {
  const root = h('div', { class: 'stack' });
  const out = h('div', { class: 'stack' });
  let running = false;
  const intro = () => out.replaceChildren(card('Run every strategy end-to-end', h('div', { class: 'stack' },
    h('p', { class: 'muted' }, 'Spins up a simulated Kalshi exchange and drives the weather, crypto, sports, calibration and arbitrage bots through three virtual hours: scanning, pricing, sizing, risk limits, paper and practice-account orders, settlement, the Strategy Lab and backtests. Takes about 10 seconds and touches nothing real.'),
    btn('Run self-test', run, { kind: 'primary lg', ico: 'play' }),
    note('A pass means the machinery works as designed on synthetic data. It cannot tell you whether a strategy is profitable in real markets.'))));
  async function run() {
    if (running) return; running = true;
    const rows = h('div'); const bar = h('i', { style: { width: '2%' } });
    out.replaceChildren(card('Running…', h('div', { class: 'stack' }, h('div', { class: 'progress' }, bar), rows)));
    try {
      const res = await runSelfTest({ onProgress: (r, n) => { bar.style.width = Math.min(98, (n / 27) * 100) + '%'; rows.prepend(testRow(r)); } });
      out.replaceChildren(
        card(res.failed ? `${res.failed} check${res.failed > 1 ? 's' : ''} failed` : 'All checks passed', h('div', { class: 'stack' },
          h('div', { class: 'kpis' }, kpi('Passed', String(res.passed), null, 'pos'), kpi('Failed', String(res.failed), null, res.failed ? 'neg' : ''), kpi('Time', (res.ms / 1000).toFixed(1) + 's')),
          btn('Run again', run, { ico: 'refresh' })), { cls: 'hero' }),
        card('Per-strategy summary (simulated data)', table('st-sum', [
          { k: 'family', label: 'Bot', r: (x) => famPill(x.family) }, { k: 'candidates', label: 'Candidates', align: 'r' }, { k: 'resolved', label: 'Resolved', align: 'r' },
          { k: 'trades', label: 'Trades', align: 'r' }, { k: 'pnl', label: 'P&L', align: 'r', r: (x) => h('span', { class: cls(x.pnl) }, money(x.pnl)) }],
          res.summary, { empty: 'No data' }), { sub: 'Simulated P&L is noise by design — it is not evidence of profitability.' }),
        card('Every check', h('div', null, res.results.map(testRow))));
    } catch (er) { out.replaceChildren(note('Self-test crashed: ' + (er.message || er), 'bad'), btn('Retry', run)); }
    running = false;
  }
  intro(); root.append(out);
  return { el: root };
}
const testRow = (r) => h('div', { class: 'testrow' }, h('span', { class: r.ok ? 'ok' : 'bad' }, icon(r.ok ? 'check' : 'x', 18)), h('div', null, h('b', null, r.name), h('small', null, `${r.group} · ${r.detail || ''}`)));

// ------------------------------------------------------------------ tabbed pages
function tabPage(id, items) {
  return (A) => {
    const t = tabbed(items.map(([tid, label, fn]) => ({ id: tid, label, render: () => fn(A) })), A.tab[id] || items[0][0], (x) => { A.tab[id] = x; });
    return { el: t.el, update: () => t.update() };
  };
}
export const markets = tabPage('markets', [['scan', 'Scanner', scanner]]);
export const trade = tabPage('trade', [['exec', 'Execution & risk', execution]]);
export const portfolioPage = tabPage('portfolio', [['pos', 'Positions', portfolio], ['an', 'Analytics', analytics]]);
export const strategies = tabPage('strategies', [['models', 'Models', predictions], ['lab', 'Strategy Lab', lab], ['bt', 'Backtest', backtest], ['test', 'Self-test', selftestView]]);
