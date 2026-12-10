// views1.js — Dashboard, Scanner, Portfolio, Execution.
import { fold } from './uikit.js';
import { h, card, kpi, pill, btn, note, table, cls, signed, money, lineChart, bars, modal, toast, download, toCsv } from './ui.js';
import { fmtUsd, fmtPct, fmtDur, isNum, fmtNum } from './util.js';
import { FAMILIES } from './analytics.js';
import { openGoLive } from './golive.js';

const c1 = (x) => (isNum(x) ? Math.round(x * 100) + '¢' : '—');
const ago = (ts) => (ts ? fmtDur(Date.now() - ts) + ' ago' : 'never');
const FAM_TONE = { weather: 'acc', crypto: 'warn', sports: 'pos', calibration: 'vio', arb: 'vio' };
const famPill = (f) => pill(f, FAM_TONE[f] || '');

// ------------------------------------------------------------------ Dashboard
export function dashboard(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, st = e.getState(), L = e.ledger, snap = st.snap, s = e.s;
    const closedPnl = L.stats().pnl;
    const dayPnl = snap.equity - snap.dayStart;
    const ref = snap.peakRecent > 0 ? snap.peakRecent : snap.peak; // drawdown is measured from the 7-day high (the governor's reference), not the all-time peak
    const dd = ref > 0 ? Math.max(0, (ref - snap.equity) / ref) : 0;
    const stats = L.stats();
    const ready = e.cands.filter((c) => c.status === 'ready');
    const kp = h('div', { class: 'kpis' },
      kpi('Equity', fmtUsd(snap.equity), `${s.mode} · cash ${fmtUsd(snap.cash)}`),
      kpi('Today', money(dayPnl), s.risk.hardStops ? `limit −${(s.risk.dailyLossPct * 100).toFixed(0)}%` : `loss budget −${(s.risk.dailyLossPct * 100).toFixed(0)}%`, cls(dayPnl)),
      kpi('Realised P&L', money(closedPnl), `${stats.n} closed · ROI ${fmtPct(stats.roi)}`, cls(closedPnl)),
      kpi('Exposure', fmtUsd(snap.exposure.total), `${snap.openCount} positions · ${fmtPct(snap.exposure.total / Math.max(snap.equity, 1), 0)} of equity`),
      kpi('Drawdown', fmtPct(dd), s.risk.hardStops ? `kill at ${(s.risk.maxDrawdownPct * 100).toFixed(0)}%` : st.regime && st.regime.tier !== 'normal' ? `${st.regime.tier} · bets at ${(st.regime.mult * 100).toFixed(0)}%` : 'bets at full size', dd > s.risk.maxDrawdownPct * 0.6 ? 'warn' : ''),
      kpi('Signals', `${ready.length}`, `${e.cands.length} priced · ${st.arbs.length} arbs`, ready.length ? 'pos' : ''),
    );
    const eq = L.equityHistory.map(([t, v]) => [t, v]);
    const gates = h('div', { class: 'bar-row' }, FAMILIES.map((f) => { const g = st.gates[f]; return h('span', { title: g ? g.reasons.join('\n') || 'passed' : '' }, famPill(f), ' ', pill(g?.pass ? 'live-eligible' : 'paper only', g?.pass ? 'pos' : 'warn'), ' '); }));
    const health = h('div', null, Object.keys(st.health).length ? Object.entries(st.health).map(([k, v]) => h('div', null, h('span', { class: v.ok ? 'dot-ok' : 'dot-bad' }), k, h('span', { class: 'muted' }, v.ok ? `  ${v.ms}ms · ${ago(v.ts)}` : `  ${v.err}`))) : h('span', { class: 'muted' }, 'No data pulled yet — press Start.'));
    const uni = st.scan.universe;
    const topSig = [...e.cands].filter((c) => c.status !== 'no-edge').slice(0, 8);
    root.replaceChildren(
      kp,
      h('div', { class: 'grid g32' },
        card('Equity curve', lineChart([{ data: eq, color: 'var(--accent)' }], { yFmt: (v) => '$' + v.toFixed(0), xFmt: (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }), { sub: eq.length < 2 ? 'Fills in as the engine runs.' : `${eq.length} points` }),
        card('Statistical gate', h('div', null, note('A model family may trade live only after its logged predictions beat the market price out-of-sample (Brier, clustered by event) AND paper trading is profitable after fees.'), gates, h('p', { class: 'muted' }, 'Hover a pill for the blocking reasons. Manage in Predictions.')))),
      h('div', { class: 'grid g2', style: { marginTop: '14px' } },
        card('Top signals', table('dash-sig', [
          { k: 't', label: 'Market', r: (c) => h('div', null, h('div', { class: 't1' }, c.title || c.ticker), h('div', { class: 't2' }, c.ticker)) },
          { k: 'f', label: 'Model', r: (c) => famPill(c.family) },
          { k: 'b', label: 'Bet', r: (c) => `${c.side.toUpperCase()} @${c1(c.price)}` },
          { k: 'e', label: 'Edge', align: 'r', r: (c) => h('span', { class: cls(c.evCons) }, signed(c.evCons * 100, (v) => v.toFixed(1)) + '¢') },
          { k: 's', label: 'Status', r: (c) => pill(c.status, c.status === 'ready' ? 'pos' : 'warn') },
        ], topSig, { empty: 'No candidates yet.', onRow: (c) => A.nav('markets') })),
        card('Data sources & universe', h('div', null, health, h('hr', { class: 's' }), h('div', { class: 'muted' }, `Scanned ${st.scan.nMarkets} markets · ${ago(st.scan.lastFull)} · ${st.scan.durMs}ms`), h('div', { style: { marginTop: '8px' } }, Object.entries(uni).sort((a, b) => b[1] - a[1]).map(([k, v]) => pill(`${k} ${v}`, '')).flatMap((p) => [p, ' ']))))),
      h('div', { style: { marginTop: '14px' } }, card('Activity log', h('div', { class: 'log' }, [...e.logs].reverse().slice(0, 40).map((l) => h('div', { class: l.level }, h('span', { class: 't' }, new Date(l.ts).toLocaleTimeString()), l.text))))),
    );
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Scanner
const F = { family: 'all', status: 'actionable', q: '' };

export function scanner(A) {
  const root = h('div', { class: 'stack' });
  const region = h('div', { class: 'stack' });
  const arbRegion = h('div', { class: 'stack' });
  const bar = h('div', { class: 'bar-row' },
    h('label', { class: 'f' }, 'Model', h('select', { onChange: (e) => { F.family = e.target.value; render(); } }, ['all', 'weather', 'rain', 'crypto', 'finance', 'sports', 'calibration'].map((v) => h('option', { value: v, selected: F.family === v }, v)))),
    h('label', { class: 'f' }, 'Show', h('select', { onChange: (e) => { F.status = e.target.value; render(); } }, [['actionable', 'ready + watch'], ['ready', 'ready only'], ['all', 'everything priced']].map(([v, l]) => h('option', { value: v, selected: F.status === v }, l)))),
    h('label', { class: 'f' }, 'Search', h('input', { value: F.q, placeholder: 'ticker / title', onInput: (e) => { F.q = e.target.value.toLowerCase(); render(); } })),
    h('span', { class: 'sp' }), btn('Scan now', () => A.engine.scanFull(), { kind: 'primary' }),
  );
  function detail(c) {
    const e = A.engine;
    modal(c.title || c.ticker, h('div', null,
      h('div', { class: 'muted mono' }, c.ticker),
      h('div', { class: 'kpis', style: { marginTop: '10px' } },
        kpi('Bet', `${c.side.toUpperCase()} @ ${c1(c.price)}`, `fee ${(c.fee1 * 100).toFixed(1)}¢/contract`),
        kpi('Model p(YES)', fmtPct(c.pRaw), `±${(c.seRaw * 100).toFixed(1)}pt`),
        kpi('Posterior p(YES)', fmtPct(c.p), `${(c.w * 100).toFixed(0)}% model weight`),
        kpi('Conservative edge', signed(c.evCons * 100, (v) => v.toFixed(1)) + '¢', `point ${signed(c.evPoint * 100, (v) => v.toFixed(1))}¢`, cls(c.evCons)),
        kpi('Size', `${c.count || 0} × `, `${fmtUsd(c.stake || 0)} risk`)),
      c.reasons.length ? note('Blocked / watch reasons: ' + c.reasons.join(' · '), 'warn') : note('All checks passed.', 'good'),
      c.note ? note(c.note) : null,
      h('details', { open: true }, h('summary', null, 'Model features'), h('pre', { class: 'json' }, JSON.stringify(c.features, null, 2))),
      h('div', { class: 'muted' }, `Closes in ${fmtDur(c.closeMs - Date.now())} · bid ${c1(c.bid)} / ask ${c1(c.ask)} · depth ${c.bidSize ?? '?'} / ${c.askSize ?? '?'} · live-gate ${c.gatePass ? 'passed' : 'not passed'}`)),
    (close) => [btn('Close', close), btn(`Place ${e.s.mode.toUpperCase()} order`, async () => { const r = await e.manual(c.ticker); toast(r.ok ? `Order accepted${r.resting ? ' (resting)' : ''}` : 'Rejected: ' + r.reason, r.ok ? 'good' : 'bad'); close(); }, { kind: c.status === 'ready' ? 'primary' : '' })]);
  }
  function render() {
    const e = A.engine;
    let rows = e.cands;
    if (F.family !== 'all') rows = rows.filter((c) => c.family === F.family);
    if (F.status === 'ready') rows = rows.filter((c) => c.status === 'ready');
    else if (F.status === 'actionable') rows = rows.filter((c) => c.status !== 'no-edge');
    if (F.q) rows = rows.filter((c) => (c.ticker + ' ' + c.title).toLowerCase().includes(F.q));
    region.replaceChildren(card(`Opportunities (${rows.length})`, table('scan', [
      { k: 'title', label: 'Market', v: (c) => c.title, r: (c) => h('div', null, h('div', { class: 't1' }, c.title || c.ticker, c.yesSub ? h('span', { class: 'muted' }, ' · ' + c.yesSub) : ''), h('div', { class: 't2' }, c.ticker)) },
      { k: 'family', label: 'Model', r: (c) => famPill(c.family) },
      { k: 'closeMs', label: 'Closes', align: 'r', r: (c) => fmtDur(c.closeMs - Date.now()) },
      { k: 'bid', label: 'Bid/Ask', align: 'r', v: (c) => c.ask, r: (c) => `${c1(c.bid)}/${c1(c.ask)}` },
      { k: 'p', label: 'p(YES) model→post', align: 'r', v: (c) => c.p, r: (c) => `${(c.pRaw * 100).toFixed(0)}→${(c.p * 100).toFixed(0)}%` },
      { k: 'side', label: 'Bet', r: (c) => pill(`${c.side.toUpperCase()} @${c1(c.price)}`, c.side === 'yes' ? 'pos' : 'neg') },
      { k: 'evCons', label: 'Edge (net, LCB)', align: 'r', r: (c) => h('span', { class: cls(c.evCons) }, signed(c.evCons * 100, (v) => v.toFixed(1)) + '¢') },
      { k: 'count', label: 'Size', align: 'r', r: (c) => (c.count ? `${c.count} · ${fmtUsd(c.stake, 0)}` : '—') },
      { k: 'status', label: 'Status', v: (c) => c.status, r: (c) => h('div', null, pill(c.status, c.status === 'ready' ? 'pos' : c.status === 'watch' ? 'warn' : ''), c.reasons[0] ? h('div', { class: 't2' }, c.reasons[0]) : null) },
    ], rows, { empty: e.running ? 'No priced candidates yet — waiting for the first scan.' : 'Engine is stopped. Press Start in the top bar.', onRow: detail, defaultSort: { k: 'evCons', dir: 'desc' } })));
    const arbs = e.arbs;
    arbRegion.replaceChildren(card(`Structural arbitrage (${arbs.length})`, h('div', null,
      note('Model-free inconsistencies inside one event (threshold ladders; exhaustive bracket sets). Profit is after Kalshi fees and sized to the thinnest leg. Multi-leg: a partial fill leaves a directional position, so live execution is off unless enabled in Settings → Execution.'),
      table('arbs', [
        { k: 'event', label: 'Event', r: (a) => h('div', null, h('div', { class: 't1' }, a.event), h('div', { class: 't2' }, a.note)) },
        { k: 'kind', label: 'Type', r: (a) => pill(a.kind, 'vio') },
        { k: 'legs', label: 'Legs', align: 'r', r: (a) => a.legs.length },
        { k: 'n', label: 'Units', align: 'r' },
        { k: 'cost', label: 'Cost', align: 'r', r: (a) => fmtUsd(a.cost + a.fees) },
        { k: 'profit', label: 'Locked profit', align: 'r', v: (a) => a.profit, r: (a) => h('span', { class: 'pos' }, '+' + fmtUsd(a.profit)) },
        { k: 'roi', label: 'ROI', align: 'r', r: (a) => fmtPct(a.roi) },
        { k: 'x', label: '', r: (a) => btn('Execute', async () => { const r = await e.executor.submitArb(a); toast(r.ok ? 'Basket placed' : 'Rejected: ' + r.reason, r.ok ? 'good' : 'bad'); }, { kind: 'sm' }) },
      ], arbs, { empty: 'No arbitrage detected right now.' }))));
  }
  root.append(bar, region, arbRegion);
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Portfolio
export function portfolio(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, L = e.ledger, snap = L.snapshot(e.markets);
    const pos = [...L.positions.values()].map((p) => {
      const m = e.markets.get(p.ticker);
      const mark = m ? (p.side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null) : null;
      const pr = e.predByTicker.get(p.ticker);
      return { ...p, avg: p.cost / p.count, mark, unreal: isNum(mark) ? p.count * mark - p.cost : null, fair: pr ? (p.side === 'yes' ? pr.p : 1 - pr.p) : null };
    });
    const catBars = Object.entries(snap.exposure.byCategory).map(([k, v]) => ({ label: k, value: v }));
    root.replaceChildren(
      h('div', { class: 'kpis' }, kpi('Equity', fmtUsd(snap.equity)), kpi('Cash', fmtUsd(snap.cash)), kpi('Open value (bid)', fmtUsd(snap.mtm)), kpi('Unrealised', money(snap.mtm - snap.exposure.total), '', cls(snap.mtm - snap.exposure.total)), kpi('Resting orders', String(L.resting.length + e.executor.liveResting.size))),
      h('div', { class: 'grid g32' },
        card(`Open positions (${pos.length})`, table('pos', [
          { k: 'title', label: 'Market', r: (p) => h('div', null, h('div', { class: 't1' }, p.title || p.ticker), h('div', { class: 't2' }, p.ticker)) },
          { k: 'family', label: 'Model', r: (p) => famPill(p.family || '') },
          { k: 'side', label: 'Side', r: (p) => pill(p.side.toUpperCase(), p.side === 'yes' ? 'pos' : 'neg') },
          { k: 'count', label: 'Qty', align: 'r' },
          { k: 'avg', label: 'Avg cost', align: 'r', r: (p) => c1(p.avg) },
          { k: 'mark', label: 'Exit bid', align: 'r', r: (p) => c1(p.mark) },
          { k: 'fair', label: 'Fair', align: 'r', r: (p) => (isNum(p.fair) ? (p.fair * 100).toFixed(0) + '¢' : '—') },
          { k: 'unreal', label: 'Unreal.', align: 'r', r: (p) => h('span', { class: cls(p.unreal) }, money(p.unreal)) },
          { k: 'closeMs', label: 'Closes', align: 'r', r: (p) => fmtDur(p.closeMs - Date.now()) },
          { k: 'x', label: '', r: (p) => (e.s.mode === 'paper' ? btn('Close', async () => { const r = await e.closePosition(p.ticker, p.side); toast(r.ok ? 'Closed' : r.reason, r.ok ? 'good' : 'bad'); }, { kind: 'sm' }) : '') },
        ], pos, { empty: 'No open positions.' })),
        card('Exposure by category', catBars.length ? bars(catBars, { fmt: (v) => fmtUsd(v, 0) }) : h('span', { class: 'muted' }, 'Flat.'))),
      h('div', { style: { marginTop: '14px' } }, card('Closed trades', table('closed', [
        { k: 'closedAt', label: 'Closed', v: (c) => c.closedAt, r: (c) => new Date(c.closedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) },
        { k: 'ticker', label: 'Market', r: (c) => h('div', null, h('div', { class: 't1' }, c.title || c.ticker), h('div', { class: 't2' }, c.ticker)) },
        { k: 'family', label: 'Model', r: (c) => famPill(c.family || '') },
        { k: 'side', label: 'Side', r: (c) => c.side.toUpperCase() },
        { k: 'count', label: 'Qty', align: 'r' },
        { k: 'cost', label: 'Cost', align: 'r', r: (c) => fmtUsd(c.cost) },
        { k: 'pnl', label: 'P&L', align: 'r', r: (c) => h('span', { class: cls(c.pnl) }, money(c.pnl)) },
        { k: 'roi', label: 'ROI', align: 'r', r: (c) => fmtPct(c.roi, 0) },
        { k: 'reason', label: 'Exit', r: (c) => c.reason },
      ], [...L.closed].reverse(), { empty: 'No closed trades yet.', limit: 150 }), { actions: [btn('Export CSV', () => download('closed-trades.csv', toCsv(L.closed), 'text/csv'), { kind: 'sm' })] })),
    );
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Execution
export function execution(A) {
  const root = h('div', { class: 'stack' });
  const status = h('div', { class: 'stack' });
  const orders = h('div', { class: 'stack' });
  const e = A.engine;
    const renderStatus = () => {
    const s = e.s, st = e.getState(), snap = st.snap, r = s.risk;
    const dayLoss = snap.dayStart > 0 ? Math.max(0, (snap.dayStart - snap.equity) / snap.dayStart) : 0;
    const dd = (snap.peakRecent > 0 ? snap.peakRecent : snap.peak) > 0 ? Math.max(0, ((snap.peakRecent > 0 ? snap.peakRecent : snap.peak) - snap.equity) / (snap.peakRecent > 0 ? snap.peakRecent : snap.peak)) : 0;
    const exp = snap.exposure.total / Math.max(snap.equity, 1);
    const meter = (label, val, lim) => h('div', { class: 'bar' }, h('span', { class: 'bl' }, label), h('span', { class: 'bt' }, h('i', { class: val / lim > 0.7 ? 'neg' : 'pos', style: { width: Math.min(100, (val / lim) * 100) + '%' } })), h('span', { class: 'bv' }, `${(val * 100).toFixed(1)}% / ${(lim * 100).toFixed(0)}%`));
    const live = s.mode === 'live';
    status.replaceChildren(
      h('div', { class: 'grid g2' },
        card('Mode & live arming', h('div', { class: 'stack' },
          h('div', { class: 'bar-row' },
            h('label', { class: 'f' }, 'Trading mode', h('select', { onChange: (ev) => { A.setMode(ev.target.value); } }, ['paper', 'live'].map((v) => h('option', { value: v, selected: s.mode === v }, v === 'paper' ? 'Paper (simulated fills)' : 'Live (real orders)')))),
            h('label', { class: 'f' }, 'Environment', h('select', { onChange: (ev) => { s.env = ev.target.value; A.save(); e.applySettings(); renderStatus(); } }, [['prod', 'Production'], ['demo', 'Demo (fake money)'], ['prod_legacy', 'Production (legacy host)'], ['demo_legacy', 'Demo (legacy host)']].map(([v, l]) => h('option', { value: v, selected: s.env === v }, l)))),
            h('label', { class: 'f row' }, h('input', { type: 'checkbox', checked: s.autoTrade, onChange: (ev) => { s.autoTrade = ev.target.checked; A.save(); A.top(); } }), 'Auto-trade ready signals')),
          !live ? note('Paper mode: orders are simulated against the real order book (depth walk, fees, conservative maker fills). No request that can move money is ever sent.', 'good') : h('div', null,
            note(`LIVE mode on ${s.env.toUpperCase()}. Real orders go out only when armed, the kill switch is clear, ${s.edge.requireGate ? 'the model family has passed the statistical gate, ' : ''}and each order is ≤ $${r.maxOrderUsd}.`, 'warn'),
            s.liveArmed ? h('div', { class: 'bar-row' }, pill('ARMED', 'neg'), btn('Test connection', () => A.reconnect(), { kind: 'sm', ico: 'refresh' }), btn('Disarm', () => { A.disarmNow ? A.disarmNow() : e.disarm(); renderStatus(); }, { kind: 'good' }))
              : h('div', { class: 'bar-row' }, btn('Arm live trading', () => openGoLive(A), { kind: 'primary', ico: 'bolt' }), btn('Test connection', () => A.reconnect(), { kind: 'sm', ico: 'refresh' })))),
        ),
        card('Safety limits', h('div', { class: 'stack' },
          st.kill.on ? note(`KILL SWITCH TRIPPED: ${st.kill.reason}`, 'bad') : st.dayHalt.on ? note('Day halt: ' + st.dayHalt.reason, 'warn') : st.regime && st.regime.tier !== 'normal' ? note(`Capital governor — ${st.regime.text} Trading stays on.`, st.regime.tier === 'hot' ? 'good' : 'warn') : note('Capital governor: normal size. No limits in force.', 'good'),
          h('div', { class: 'bars' }, meter('Daily loss', dayLoss, r.dailyLossPct), meter('Drawdown', dd, r.maxDrawdownPct), meter('Exposure', exp, r.maxTotalPct)),
          h('div', { class: 'rowx wrap' }, btn('Trip kill switch', async () => { await e.killSwitch('manual'); A.top(); renderStatus(); }, { kind: 'danger' }), btn('Reset kill switch', async () => { await e.resetKill(); renderStatus(); }, { disabled: !st.kill.on })))),
      ),
      card('Manual order', h('div', { class: 'stack' }, note('Manual orders skip the accuracy check. The kill switch, size caps and live arming still apply.'), manualTicket(A))),
      fold(A, 'ctl-gate', 'Which strategies may bet full size', table('gate', [
        { k: 'family', label: 'Strategy', r: (g) => famPill(g.family) },
        { k: 'pass', label: 'Allowed?', r: (g) => pill(g.pass ? 'yes' : 'not yet', g.pass ? 'pos' : 'warn') },
        { k: 'why', label: 'Why not', r: (g) => h('small', { class: 'muted' }, g.pass ? '' : g.reasons[0] || '') },
        { k: 'ev', label: 'Events', align: 'r', r: (g) => g.score.events },
        { k: 'sk', label: 'Skill', align: 'r', r: (g) => (isNum(g.score.skill) ? fmtPct(g.score.skill) : '—') },
      ], FAMILIES.map((f) => st.gates[f]).filter(Boolean)), { sub: 'A strategy has to beat the market price first' }),
    );
  };
  const renderOrders = () => {
    const rows = [...e.executor.orderLog].reverse().map((o) => ({ ts: o.ts, ticker: o.body.ticker, side: o.body.side, count: o.body.count, status: o.status, filled: o.fill.count, id: o.id }));
    const fills = [...e.ledger.fills].reverse().slice(0, 100);
    orders.replaceChildren(fold(A, 'ctl-fills', 'Fills and exchange order log', h('div', { class: 'stack' },
      card('Fills', table('fills', [
        { k: 'ts', label: 'Time', r: (f) => new Date(f.ts).toLocaleTimeString() }, { k: 'type', label: '', r: (f) => pill(f.type, f.type === 'buy' ? 'pos' : 'neg') },
        { k: 'ticker', label: 'Market', r: (f) => h('span', { class: 'mono' }, f.ticker) }, { k: 'side', label: 'Side', r: (f) => f.side.toUpperCase() },
        { k: 'count', label: 'Qty', align: 'r' }, { k: 'price', label: 'Price', align: 'r', r: (f) => (f.price * 100).toFixed(1) + '¢' }, { k: 'fee', label: 'Fee', align: 'r', r: (f) => fmtUsd(f.fee) },
      ], fills, { empty: 'No fills yet.' })),
      card('Exchange order log (live)', table('olog', [
        { k: 'ts', label: 'Time', r: (o) => new Date(o.ts).toLocaleTimeString() }, { k: 'ticker', label: 'Market', r: (o) => h('span', { class: 'mono' }, o.ticker) }, { k: 'side', label: 'Side' },
        { k: 'count', label: 'Qty', align: 'r' }, { k: 'filled', label: 'Filled', align: 'r' }, { k: 'status', label: 'Status' },
      ], rows, { empty: 'No live orders sent this session.' }))), { sub: 'The raw record of every order' }));
  };
  root.append(status, orders);
  renderStatus(); renderOrders();
  return { el: root, update: () => { if (!root.contains(document.activeElement) || document.activeElement.tagName === 'BODY') renderStatus(); renderOrders(); } };
}

function manualTicket(A) {
  const e = A.engine;
  const sel = h('select', null, h('option', { value: '' }, '— choose a priced market —'), ...e.cands.filter((c) => c.status !== 'no-edge').slice(0, 60).map((c) => h('option', { value: c.ticker }, `${c.ticker}  ${c.side.toUpperCase()}@${c1(c.price)}  edge ${(c.evCons * 100).toFixed(1)}¢`)));
  const qty = h('input', { type: 'number', min: 1, placeholder: 'contracts (blank = Kelly size)', style: { width: '210px' } });
  return h('div', { class: 'bar-row' }, sel, qty, btn('Send order', async () => {
    if (!sel.value) return toast('Pick a market first', 'bad');
    const r = await e.manual(sel.value, parseInt(qty.value, 10) || 0);
    toast(r.ok ? 'Order accepted' : 'Rejected: ' + r.reason, r.ok ? 'good' : 'bad');
  }, { kind: 'primary' }));
}
