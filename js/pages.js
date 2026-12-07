// pages.js — Home, Markets and Trades. Plain-language, mobile-first. Engine logic lives elsewhere; this file only presents it.
import { h, card, kpi, pill, btn, note, empty, segmented, tabbed, table, cls, money, sparkline, icon, toast, toggle, modal, download, toCsv } from './ui.js';
import { phoneHomeCard } from './desktopui.js';
import { fmtUsd, fmtPct, fmtDur, isNum } from './util.js';
import { PRESETS, applyPreset, detectPreset } from './config.js';
import { explain } from './explain.js';
import { flattenTrade, tradeSummary, tradeBreakdown } from './trades.js';
import { autopilotCard } from './autopilot.js';
import { coachSteps } from './coach.js';
import { execution } from './views1.js';
import { sourceList } from './datapages.js';
import { watchCard } from './mirrorui.js';
import { readinessCard, openGoLive } from './golive.js';
import { doctorCard, journalView } from './doctorui.js';

export const c1 = (x) => (isNum(x) ? Math.round(x * 100) + '¢' : '—');
export const pc = (x) => (isNum(x) ? Math.round(x * 100) + '%' : '—');
export const ago = (ts) => (ts ? fmtDur(Date.now() - ts) + ' ago' : 'never');
export const FAM = { weather: ['cloud', 'acc', 'Weather'], rain: ['cloud', 'acc', 'Rain'], crypto: ['coin', 'warn', 'Crypto'], finance: ['chart', 'acc', 'Indices & commodities'], sports: ['ball', 'pos', 'Sports'], calibration: ['chart', 'vio', 'Learned rules'], arb: ['swap', 'vio', 'Arbitrage'], politics: ['shield', 'acc', 'Politics'], elections: ['check', 'acc', 'Elections'], economics: ['chart', 'pos', 'Economics'], culture: ['play', 'vio', 'Culture'], techsci: ['cpu', 'acc', 'Tech & Science'], world: ['layers', 'warn', 'World'], other: ['info', '', 'Other'] };
export const famPill = (f) => pill((FAM[f] || [0, '', f || 'Other'])[2], (FAM[f] || [0, ''])[1]);
const tone = (p) => (p >= 0.7 ? '' : p >= 0.5 ? 'mid' : 'low');

export function startStopBtn(A, size = 'lg') {
  const e = A.engine;
  return e.running ? btn('Stop', () => A.stop(), { kind: size, ico: 'stop' }) : btn(A.mode === 'demo' ? 'Start demo' : 'Start', () => A.start(), { kind: 'primary ' + size, ico: 'play' });
}

/** one opportunity as a tappable card */
export function oppCard(A, c) {
  const left = c.closeMs ? fmtDur(c.closeMs - Date.now()) : '';
  const st = c.status === 'ready' ? pill('Ready', 'pos') : c.status === 'watch' ? pill('Watching', 'warn') : pill('No edge');
  return h('button', { class: 'opp', type: 'button', onClick: () => openCand(A, c) },
    h('div', { class: 'rowx' }, famPill(c.family), st, h('span', { class: 'sp' }), left ? h('span', { class: 'muted', style: { fontSize: '12px' } }, 'closes in ' + left) : null),
    h('div', { class: 'ttl' }, c.title || c.ticker, c.yesSub ? h('span', { class: 'muted' }, ' · ' + c.yesSub) : null),
    h('div', { class: 'winbar' }, h('i', { class: tone(c.pSide), style: { width: Math.round(c.pSide * 100) + '%' } }), h('span', null, `${pc(c.pSide)} chance ${c.side.toUpperCase()} wins`)),
    h('div', { class: 'nums' },
      h('div', null, h('small', null, 'Bet'), h('b', null, `${c.side.toUpperCase()} @ ${c1(c.price)}`)),
      h('div', null, h('small', null, 'Edge'), h('b', { class: cls(c.evCons) }, (c.evCons >= 0 ? '+' : '') + (c.evCons * 100).toFixed(1) + '¢')),
      h('div', null, h('small', null, 'Size'), h('b', null, c.count ? fmtUsd(c.stake, 0) : '—'))));
}

/** detail sheet for an opportunity: the data behind it + a one-tap simulated/real order */
export function openCand(A, c) {
  const e = A.engine, ex = explain(c), live = e.s.mode === 'live';
  modal(c.title || c.ticker, h('div', { class: 'stack' },
    h('div', { class: 'rowx' }, famPill(c.family), c.status === 'ready' ? pill('Ready to trade', 'pos') : pill(c.status === 'watch' ? 'Watching' : 'No edge', c.status === 'watch' ? 'warn' : ''), pill(c.category)),
    h('div', { class: 'winbar' }, h('i', { class: tone(c.pSide), style: { width: Math.round(c.pSide * 100) + '%' } }), h('span', null, ex.headline)),
    h('div', { class: 'stack' }, ex.lines.map((l) => h('p', { class: 'hint' }, l))),
    h('div', { class: 'kv' }, h('span', null, 'Market price'), h('b', null, `${c.side.toUpperCase()} at ${c1(c.price)} (bid ${c1(c.bid)} / ask ${c1(c.ask)})`),
      h('span', null, 'Model chance'), h('b', null, `${pc(c.pSide)} (raw model ${pc(c.side === 'yes' ? c.pRaw : 1 - c.pRaw)})`), h('span', null, 'Fee'), h('b', null, c1(c.fee1) + ' per contract'),
      h('span', null, 'Edge'), h('b', null, `${(c.evPoint * 100).toFixed(1)}¢ expected · ${(c.evCons * 100).toFixed(1)}¢ with safety margin`), h('span', null, 'Suggested size'), h('b', null, c.count ? `${c.count} contracts · ${fmtUsd(c.stake)}` : 'none'),
      h('span', null, 'Closes'), h('b', null, c.closeMs ? new Date(c.closeMs).toLocaleString() : '—')),
    h('details', { class: 'help', open: true }, h('summary', null, icon('info', 16), 'Where this prediction comes from'), h('div', { class: 'inner' }, sourceList(c, e.getState().health))),
    c.reasons.length ? note('Not trading this yet: ' + c.reasons.join(' · '), 'warn') : note(live ? 'Passes every rule. A real order goes out only if live trading is armed.' : 'Passes every rule — auto-trade will take it on the next scan, or you can buy it now.', 'good'),
  ), (close) => [btn('Close', close), btn(live ? 'Buy (real money)' : 'Buy (simulated)', async () => { const r = await e.manual(c.ticker); toast(r.ok ? 'Order placed' : 'Not placed: ' + r.reason, r.ok ? 'good' : 'bad'); if (r.ok) close(); }, { kind: live ? 'danger' : 'primary', disabled: !c.count })]);
}

/** detail sheet for any trade row (open or closed) */
export function openTrade(A, r) {
  const w = r.why || {};
  const res = r.status === 'won' ? pill('Won', 'pos') : r.status === 'lost' ? pill('Lost', 'neg') : r.status === 'open' ? pill('Open', 'acc') : pill('Pending');
  modal(r.title || r.ticker, h('div', { class: 'stack' },
    h('div', { class: 'rowx wrap' }, famPill(r.family), res, pill(r.how), pill(r.mode === 'live' ? 'Real money' : 'Simulated', r.mode === 'live' ? 'warn' : ''), r.tag === 'activity' ? pill('Small activity bet', 'vio') : r.tag === 'explore' ? pill('Small exploration bet', 'vio') : r.tag === 'learning' ? pill('Learning bet', 'vio') : r.tag === 'manual' ? pill('Placed by you') : null),
    h('div', { class: 'kv' },
      h('span', null, 'Bet'), h('b', null, `${String(r.side).toUpperCase()} · ${r.qty} contracts @ ${c1(r.entry)}`),
      h('span', null, 'Bet size (cost incl. fees)'), h('b', null, fmtUsd(r.cost)),
      isNum(r.fees) ? [h('span', null, 'Fees'), h('b', null, fmtUsd(r.fees))] : null,
      isNum(r.proceeds) ? [h('span', null, 'Paid back'), h('b', null, fmtUsd(r.proceeds))] : null,
      r.result ? [h('span', null, 'Market outcome'), h('b', null, `${String(r.result).toUpperCase()} — your ${String(r.side).toUpperCase()} bet ${String(r.result) === String(r.side) ? 'won' : 'lost'}`)] : null,
      r.closeMs ? [h('span', null, r.status === 'open' ? 'Market closes' : 'Market closed'), h('b', null, new Date(r.closeMs).toLocaleString())] : null,
      h('span', null, 'Market'), h('b', { class: 'mono' }, r.ticker),
      isNum(r.pnl) ? [h('span', null, 'Result'), h('b', { class: cls(r.pnl) }, `${money(r.pnl)} (${fmtPct(r.roi, 0)})`)] : [h('span', null, 'If sold now'), h('b', { class: cls(r.unrealBid) }, money(r.unrealBid)), h('span', null, 'At model fair value'), h('b', { class: cls(r.unrealFair) }, money(r.unrealFair))],
      h('span', null, 'Opened'), h('b', null, r.openedAt ? new Date(r.openedAt).toLocaleString() : '—'), r.closedAt ? [h('span', null, 'Closed'), h('b', null, new Date(r.closedAt).toLocaleString())] : null,
      isNum(w.modelWinProb) ? [h('span', null, 'Model win chance'), h('b', null, pc(w.modelWinProb))] : null, isNum(w.edgePoint) ? [h('span', null, 'Edge at entry'), h('b', null, (w.edgePoint * 100).toFixed(1) + '¢')] : null),
    h('div', null, h('div', { class: 'eyebrow' }, 'Why the bot took this trade'), h('p', { class: 'hint', style: { marginTop: '6px' } }, w.text || 'No evidence was recorded for this trade (it predates the trade log).')),
    w.features && Object.keys(w.features).length ? h('details', { class: 'help' }, h('summary', null, icon('info', 16), 'Raw data used'), h('div', { class: 'inner' }, h('pre', { class: 'json' }, JSON.stringify(w.features, null, 2)))) : null,
  ), (close) => [btn('Close', close)]);
}

function tradeCard(A, r) {
  const amt = isNum(r.pnl) ? h('span', { class: 'amt ' + cls(r.pnl) }, money(r.pnl)) : h('span', { class: 'amt ' + cls(r.unrealFair ?? r.unrealBid) }, isNum(r.unrealFair ?? r.unrealBid) ? money(r.unrealFair ?? r.unrealBid) : '…');
  return h('button', { class: 'tradecard', type: 'button', onClick: () => openTrade(A, r) },
    h('div', null, h('div', { class: 'ttl' }, r.title || r.ticker), h('div', { class: 'sub' }, `${String(r.side).toUpperCase()} ×${r.qty} @ ${c1(r.entry)} · ${fmtUsd(r.cost)} · ${r.status === 'open' ? 'open' : r.status}${r.result ? ` (${String(r.result).toUpperCase()})` : ''}${r.tag === 'activity' ? ' · activity bet' : r.tag === 'explore' ? ' · exploration bet' : r.tag === 'learning' ? ' · learning bet' : ''}`)), amt);
}

// ------------------------------------------------------------------ Home
export function homePage(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, st = e.getState(), snap = st.snap, s = e.s, stats = e.ledger.stats();
    const day = snap.equity - snap.dayStart, demo = A.mode === 'demo', rows = e.trades();
    const eq = e.ledger.equityHistory.map((p) => p[1]);
    const ready = e.cands.filter((c) => c.status === 'ready');
    const preset = detectPreset(s);
    const steps = coachSteps({ mode: A.mode, running: e.running, scanned: !!st.scan.lastFull, autoTrade: s.autoTrade, nTrades: rows.length, nClosed: stats.n, hasKey: !!A.real.signer });
    const hero = card(null, h('div', { class: 'stack' },
      h('div', { class: 'rowx' }, h('span', { class: 'eyebrow' }, demo ? 'Demo account · simulated' : s.mode === 'live' ? 'Live account' : 'Paper account · simulated'), h('span', { class: 'sp' }), e.running ? pill('● running', 'pos') : pill('stopped')),
      h('div', { class: 'big' }, fmtUsd(snap.equity)),
      h('div', { class: 'heromini' }, h('div', null, h('small', null, 'Today'), h('b', { class: 'num ' + cls(day) }, money(day))), h('div', null, h('small', null, 'Profit'), h('b', { class: 'num ' + cls(stats.pnl) }, money(stats.pnl))), h('div', null, h('small', null, 'Cash'), h('b', { class: 'num' }, fmtUsd(snap.cash)))),
      eq.length > 1 ? h('div', { style: { margin: '0 -6px' } }, sparkline(eq, { color: day >= 0 ? 'var(--pos)' : 'var(--neg)' })) : h('p', { class: 'muted' }, e.running ? 'Collecting data — the chart fills in as the bot works.' : 'Press Start and the chart fills in as the bot works.'),
      h('div', { class: 'rowx' }, startStopBtn(A), toggle(!!s.autoTrade, (v) => { s.autoTrade = v; A.save(); A.top(); render(); }, 'Auto-trade ' + (s.mode === 'live' && !demo ? '(real orders when armed)' : '(simulated)'))),
      h('div', { class: 'stack' }, h('div', { class: 'eyebrow' }, 'Trading style'),
        segmented([['safe', 'Safe'], ['balanced', 'Balanced'], ['active', 'Active']], preset === 'custom' ? '' : preset, (v) => { applyPreset(s, v); A.save(); e.applySettings(); toast(`${PRESETS[v].label}: ${PRESETS[v].blurb}`); render(); }, { full: true }),
        h('p', { class: 'hint' }, preset === 'custom' ? 'Custom settings in use (change in Settings).' : PRESETS[preset].blurb),
        e.turbo() > 0 ? h('div', { class: 'rowx' }, pill('⚡ Turbo', 'warn'), h('small', { class: 'muted' }, `Small-account Turbo is ${e.turbo() >= 0.99 ? 'on' : 'fading out'} at ${fmtUsd(snap.equity, 0)}: small-lot trading so a small balance can place bets at all; size grows only for strategies that have earned it${e.turbo() >= 0.99 ? '' : ' (easing back to normal limits)'}.`), h('span', { class: 'sp' }), btn('Change', () => { A.focus = { section: 'style' }; A.nav('settings'); }, { kind: 'sm' })) : null)), { cls: 'hero' });
    const nextCard = card('Your next step', h('div', { class: 'coachres' }, steps.slice(0, 2).map((x, i) => h('div', { class: 'step' }, h('span', { class: 'n' }, i + 1), h('div', { class: 'tx' }, h('b', null, x.title), h('p', null, x.text)), btn(x.label, () => A.coachDo(x.action), { kind: 'sm' }))),
      h('button', { type: 'button', onClick: () => A.coach() }, icon('coach', 20), h('span', { class: 'sp' }, 'Ask the coach — find anything'), icon('arrow', 16))));
    const kp = h('div', { class: 'kpis' },
      kpi('Win rate', stats.n ? pc(stats.winRate) : '—', `${stats.n} finished trade${stats.n === 1 ? '' : 's'}`, stats.n && stats.winRate >= 0.5 ? 'pos' : ''),
      kpi('Profit / loss', stats.n ? money(stats.pnl) : '—', stats.n ? `${fmtPct(stats.roi, 1)} on money risked` : 'no finished trades yet', cls(stats.pnl)),
      kpi('Open bets', String(snap.openCount), `${fmtUsd(snap.exposure.total, 0)} at risk`),
      kpi('Ready signals', String(ready.length), `${e.cands.length} priced · ${st.scan.nMarkets || 0} scanned`, ready.length ? 'pos' : ''));
    const top = [...e.cands].filter((c) => c.status === 'ready').sort((a, b) => b.evCons * b.pSide - a.evCons * a.pSide).slice(0, 4);
    const recent = rows.slice(0, 6);
    root.replaceChildren(
      h('div', { class: 'homeseg' }, segmented([['demo', 'Demo', 'flask'], ['paper', 'Paper', 'markets'], ['live', 'Live', 'bolt']], A.mode, (m) => A.setMode(m), { full: true })),
      autopilotCard(A),
      watchCard(A),
      phoneHomeCard(A),
      !demo && (s.mode === 'live' || A.account) ? (s.mode === 'live' || A.real.signer ? readinessCard(A) : h('button', { type: 'button', class: 'golivecta', onClick: () => openGoLive(A) }, h('span', { class: 'ic' }, icon('bolt', 20)), h('span', null, h('b', null, 'Trade real money'), h('small', null, 'Connect Kalshi and go live — guided, about 2 minutes')), icon('arrow', 18))) : null,
      hero, doctorCard(A, { compact: true }), nextCard, kp,
      h('div', { class: 'grid g2' },
        card('Best bets right now', top.length ? h('div', { class: 'opps', style: { gridTemplateColumns: 'minmax(0,1fr)' } }, top.map((c) => oppCard(A, c))) : empty(e.running ? 'Looking for a good bet…' : 'Nothing yet', e.running ? 'Signals appear here when the data shows a real edge.' : 'Start the bot and its best opportunities show up here.', null, 'markets'), { actions: btn('See all', () => A.nav('markets'), { kind: 'sm ghost' }) }),
        card('Latest trades', recent.length ? h('div', { class: 'tlist' }, recent.map((r) => tradeCard(A, r))) : empty('No trades yet', 'Every trade the bot makes is listed here with the data behind it.', null, 'trades'), { actions: btn('All trades', () => A.nav('trades'), { kind: 'sm ghost' }) })),
      card('Activity', h('div', { class: 'feed' }, [...e.logs].reverse().slice(0, 8).map((l) => h('div', { class: l.level }, h('span', { class: 't' }, new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), h('span', null, l.text))), e.logs.length ? null : h('p', { class: 'muted' }, 'Nothing yet.'))));
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Markets
const CATS = [['all', 'All'], ['Weather', 'Weather'], ['Crypto', 'Crypto'], ['Sports', 'Sports'], ['Financials', 'Indices'], ['Elections', 'Elections'], ['Politics', 'Politics'], ['Economics', 'Economics'], ['Culture', 'Culture'], ['Tech & Science', 'Tech & Science'], ['World', 'World'], ['other', 'Other']];
const NAMED = CATS.map((c) => c[0]).filter((k) => k !== 'all' && k !== 'other');
const inCat = (k, c) => k === 'all' || (k === 'other' ? !NAMED.includes(c.category) : c.category === k);
export function marketsPage(A) {
  const root = h('div', { class: 'stack' });
  const F = (A.tab.mk ||= { cat: 'all', view: 'ready', q: '', n: 24 });
  const list = h('div');
  const chipsEl = h('div', { class: 'chips' });
  const paintList = () => {
    const e = A.engine, q = F.q.trim().toLowerCase();
    let rows = e.cands.filter((c) => inCat(F.cat, c) && (F.view === 'all' || (F.view === 'ready' ? c.status === 'ready' : c.status !== 'no-edge')) && (!q || `${c.title} ${c.ticker} ${c.yesSub} ${c.category}`.toLowerCase().includes(q)));
    rows = rows.sort((a, b) => b.evCons * b.pSide - a.evCons * a.pSide);
    const shown = rows.slice(0, F.n);
    const st = e.getState();
    list.replaceChildren(
      h('p', { class: 'hint' }, `${rows.length} match${rows.length === 1 ? '' : 'es'} · ${st.scan.nMarkets || 0} markets scanned ${st.scan.lastFull ? ago(st.scan.lastFull) : ''}`),
      shown.length ? h('div', { class: 'opps' }, shown.map((c) => oppCard(A, c))) : empty(e.running ? 'No matches yet' : 'The bot is stopped', e.running ? 'Try “Watching” or “Everything” above — or wait for the next scan.' : 'Press Start to scan markets.', e.running ? null : startStopBtn(A, ''), 'markets'),
      rows.length > shown.length ? h('div', { style: { textAlign: 'center' } }, btn(`Show more (${rows.length - shown.length})`, () => { F.n += 24; paintList(); })) : null);
  };
  const paintChips = () => {
    const e = A.engine, count = (k) => e.cands.filter((c) => inCat(k, c)).length;
    chipsEl.replaceChildren(...CATS.filter(([k]) => k === 'all' || k === F.cat || count(k) > 0 || ['Weather', 'Crypto', 'Sports'].includes(k)).map(([k, l]) => h('button', { class: 'chip' + (F.cat === k ? ' on' : ''), type: 'button', onClick: () => { F.cat = k; F.n = 24; paintChips(); paintList(); } }, l, h('small', null, count(k)))));
  };
  root.append(
    h('div', { class: 'searchbox' }, icon('search', 18), h('input', { type: 'search', placeholder: 'Search markets…', value: F.q, onInput: (ev) => { F.q = ev.target.value; paintList(); } })),
    chipsEl,
    segmented([['ready', 'Ready to trade'], ['watch', 'Watching'], ['all', 'Everything']], F.view, (v) => { F.view = v; F.n = 24; paintList(); }, { full: true }),
    list);
  paintChips(); paintList();
  return { el: root, update: () => { paintChips(); paintList(); } };
}

// ------------------------------------------------------------------ Trades
function breakdownCard(b) {
  if (!b.byKind.length) return null;
  const cols = (first) => [{ k: 'label', label: first, r: (x) => h('b', null, (FAM[x.key] || [0, 0, x.label])[2] || x.label) }, { k: 'n', label: 'Finished', align: 'r' }, { k: 'winRate', label: 'Win rate', align: 'r', v: (x) => x.winRate, r: (x) => pc(x.winRate) }, { k: 'cost', label: 'Risked', align: 'r', v: (x) => x.cost, r: (x) => fmtUsd(x.cost) }, { k: 'pnl', label: 'Profit / loss', align: 'r', v: (x) => x.pnl, r: (x) => h('b', { class: cls(x.pnl) }, money(x.pnl)) }, { k: 'roi', label: 'Return', align: 'r', v: (x) => x.roi, r: (x) => fmtPct(x.roi, 1) }];
  return card('Where the profit and loss comes from', h('div', { class: 'stack' },
    table('bk-kind', cols('Kind of bet').map((c, i) => (i === 0 ? { ...c, r: (x) => h('b', null, x.label) } : c)), b.byKind, { empty: '' }),
    table('bk-fam', cols('Strategy'), b.byFamily, { empty: '' }),
    table('bk-cat', cols('Category').map((c, i) => (i === 0 ? { ...c, r: (x) => h('b', null, x.label) } : c)), b.byCategory.slice(0, 8), { empty: '' })), { sub: 'Only finished trades. Small exploration bets are how the bot finds out what works — judge the strategies by their own rows.' });
}
function allTrades(A) {
  const root = h('div', { class: 'stack' });
  const F = (A.tab.tr ||= { status: 'all', fam: 'all', q: '' });
  const body = h('div', { class: 'stack' });
  const paint = () => {
    const e = A.engine, all = e.trades(), q = F.q.trim().toLowerCase();
    const rows = all.filter((r) => (F.status === 'all' || (F.status === 'closed' ? r.status === 'won' || r.status === 'lost' : r.status === F.status)) && (F.fam === 'all' || r.family === F.fam) && (!q || `${r.title} ${r.ticker} ${r.category}`.toLowerCase().includes(q)));
    const sm = tradeSummary(all);
    const fams = [...new Set(all.map((r) => r.family).filter(Boolean))];
    const exportCsv = () => { download(`kalshi-trades-${A.mode}-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(rows.map(flattenTrade)), 'text/csv'); toast(`Exported ${rows.length} trades`, 'good'); };
    const exportJson = () => { download(`kalshi-trades-${A.mode}-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(rows.map((r) => ({ ...flattenTrade(r), why: r.why })), null, 2), 'application/json'); toast(`Exported ${rows.length} trades`, 'good'); };
    A.exportTrades = { csv: exportCsv, json: exportJson };
    body.replaceChildren(
      h('div', { class: 'kpis' }, kpi('Win rate', sm.closed ? pc(sm.winRate) : '—', `${sm.wins} won · ${sm.losses} lost`, sm.closed && sm.winRate >= 0.5 ? 'pos' : ''), kpi('Profit / loss', sm.closed ? money(sm.pnl) : '—', sm.closed ? fmtPct(sm.roi, 1) + ' on money risked' : '', cls(sm.pnl)),
        kpi('Avg win / loss', sm.closed ? `${money(sm.avgWin)} / ${money(-sm.avgLoss)}` : '—', isNum(sm.profitFactor) && sm.profitFactor !== Infinity ? `profit factor ${sm.profitFactor.toFixed(2)}` : ''), kpi('Open', String(sm.open), `${all.length} trade${all.length === 1 ? "" : "s"} total`)),
      h('div', { class: 'rowx' },
        segmented([['all', 'All'], ['open', 'Open'], ['won', 'Won'], ['lost', 'Lost']], F.status, (v) => { F.status = v; paint(); }),
        h('select', { style: { width: 'auto' }, onChange: (ev) => { F.fam = ev.target.value; paint(); } }, h('option', { value: 'all' }, 'All strategies'), ...fams.map((f) => h('option', { value: f, selected: F.fam === f }, (FAM[f] || [0, 0, f])[2]))),
        h('span', { class: 'sp' }), btn('Export CSV', exportCsv, { kind: 'sm primary', ico: 'download', disabled: !rows.length }), btn('JSON', exportJson, { kind: 'sm', disabled: !rows.length })),
      breakdownCard(tradeBreakdown(all)),
      h('div', { class: 'searchbox' }, icon('search', 18), h('input', { type: 'search', placeholder: 'Search trades…', value: F.q, onInput: (ev) => { F.q = ev.target.value; paintRows(); } })),
      rowsEl);
    function paintRows() { /* only the list re-renders while typing (keeps focus) */ const q2 = F.q.trim().toLowerCase(); const rr = all.filter((r) => (F.status === 'all' || (F.status === 'closed' ? r.status === 'won' || r.status === 'lost' : r.status === F.status)) && (F.fam === 'all' || r.family === F.fam) && (!q2 || `${r.title} ${r.ticker} ${r.category}`.toLowerCase().includes(q2))); drawRows(rr); }
    drawRows(rows);
  };
  const rowsEl = h('div');
  const drawRows = (rows) => rowsEl.replaceChildren(table('trades', [
    { k: 'when', label: 'When', v: (r) => r.closedAt || r.openedAt, r: (r) => new Date(r.closedAt || r.openedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) },
    { k: 'title', label: 'Market', wide: true, r: (r) => h('div', null, h('div', { class: 't1' }, r.title || r.ticker), h('div', { class: 't2' }, r.ticker)) },
    { k: 'family', label: 'Strategy', r: (r) => famPill(r.family) },
    { k: 'bet', label: 'Bet', r: (r) => h('div', null, h('div', null, `${String(r.side).toUpperCase()} ×${r.qty} @ ${c1(r.entry)}`), h('div', { class: 't2' }, `${fmtUsd(r.cost)} staked${r.tag === 'activity' ? ' · activity bet' : r.tag === 'explore' ? ' · exploration bet' : r.tag === 'learning' ? ' · learning bet' : ''}`)) },
    { k: 'status', label: 'Result', r: (r) => h('div', null, r.status === 'won' ? pill('Won', 'pos') : r.status === 'lost' ? pill('Lost', 'neg') : r.status === 'open' ? pill('Open', 'acc') : pill('Pending'), r.result || (r.how && r.how !== 'open') ? h('div', { class: 't2' }, r.result ? `settled ${String(r.result).toUpperCase()}` : r.how) : null) },
    { k: 'pnl', label: 'P&L', align: 'r', v: (r) => r.pnl ?? r.unrealFair ?? 0, r: (r) => (isNum(r.pnl) ? h('b', { class: cls(r.pnl) }, money(r.pnl)) : h('span', { class: 'muted' }, isNum(r.unrealFair) ? money(r.unrealFair) + ' (est.)' : '—')) },
  ], rows, { empty: 'No trades match. They appear here as soon as the bot places one.', onRow: (r) => openTrade(A, r), limit: 300, defaultSort: { k: 'when', dir: 'desc' } }));
  root.append(body);
  paint();
  return { el: root, update: paint };
}

export function tradesPage(A) {
  const t = tabbed([{ id: 'all', label: 'All trades', render: () => allTrades(A) }, { id: 'journal', label: 'Order journal', render: () => journalView(A) }, { id: 'controls', label: 'Live & risk controls', render: () => execution(A) }], A.tab.trades || 'all', (x) => { A.tab.trades = x; });
  return { el: t.el, update: () => t.update() };
}
