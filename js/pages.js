// pages.js — Markets and Trades (Home is dashboard.js). Plain-language, mobile-first. Engine logic lives elsewhere; this file only presents it.
import { h, card, kpi, pill, btn, note, empty, segmented, tabbed, table, cls, money, icon, toast, modal, download, toCsv } from './ui.js';
import { fmtUsd, fmtPct, fmtDur, isNum } from './util.js';
import { explain } from './explain.js';
import { flattenTrade, tradeSummary, tradeBreakdown } from './trades.js';
import { execution } from './views1.js';
import { sourceList } from './datapages.js';
import { journalView } from './doctorui.js';
import { fold } from './uikit.js';
export { homePage } from './dashboard.js';
export const c1 = (x) => (isNum(x) ? Math.round(x * 100) + '¢' : '—');
export const pc = (x) => (isNum(x) ? Math.round(x * 100) + '%' : '—');
export const ago = (ts) => (ts ? fmtDur(Date.now() - ts) + ' ago' : 'never');
export const FAM = { weather: ['cloud', 'acc', 'Weather'], rain: ['cloud', 'acc', 'Rain'], crypto: ['coin', 'warn', 'Crypto'], finance: ['chart', 'acc', 'Indices & commodities'], sports: ['ball', 'pos', 'Sports'], calibration: ['chart', 'vio', 'Learned rules'], arb: ['swap', 'vio', 'Arbitrage'], overnight: ['cloud', 'acc', 'Overnight weather'], tickfloor: ['layers', 'vio', 'Tick floor'], politics: ['shield', 'acc', 'Politics'], elections: ['check', 'acc', 'Elections'], economics: ['chart', 'pos', 'Economics'], culture: ['play', 'vio', 'Culture'], techsci: ['cpu', 'acc', 'Tech & Science'], world: ['layers', 'warn', 'World'], other: ['info', '', 'Other'] };
export const famPill = (f) => pill((FAM[f] || [0, '', f || 'Other'])[2], (FAM[f] || [0, ''])[1]);
const tone = (p) => (p >= 0.7 ? '' : p >= 0.5 ? 'mid' : 'low');

export function startStopBtn(A, size = 'lg') {
  const e = A.engine;
  return e.running ? btn('Stop', () => A.stop(), { kind: size, ico: 'stop' }) : btn(A.mode === 'demo' ? 'Start demo' : 'Start', () => A.start(), { kind: 'primary ' + size, ico: 'play' });
}

/** one opportunity as a tappable card */
export function oppCard(A, c) {
  const left = c.closeMs ? fmtDur(c.closeMs - (A.engine.now?.() ?? Date.now())) : '';
  const st = c.status === 'ready' ? pill('Ready', 'pos') : c.status === 'watch' ? pill('Watching', 'warn') : pill('No edge');
  return h('button', { class: 'opp', type: 'button', onClick: () => openCand(A, c) },
    h('div', { class: 'rowx' }, famPill(c.family), st, h('span', { class: 'sp' }), left ? h('span', { class: 'muted', style: { fontSize: '12px' } }, left === 'closed' ? 'closed' : 'closes in ' + left) : null),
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

const KIND_TAG = { activity: 'Fill-in bet', explore: 'Exploration bet', learning: 'Learning bet', manual: 'Placed by you', outside: 'Your own bet' };
const KIND_WHY = {
  activity: 'A small fill-in bet that keeps the bot trading and learning. It is not expected to make money.',
  explore: 'A tiny bet to find out whether this kind of market pays.',
  learning: 'A small real bet while this strategy is still proving itself.',
  outside: 'You (or another program) placed this on Kalshi. The app shows it and counts it in your balance, but not in the bot\'s win rate.',
};
const sentence = (r) => {
  if (r.side === 'basket') return 'A set of related bets bought together';
  const yes = String(r.side) === 'yes';
  if (!r.yesSub || r.yesSub === r.title) return yes ? 'YES — you win if the answer is yes' : 'NO — you win if the answer is no';
  return yes ? `YES — ${r.yesSub}` : `NO — against “${r.yesSub}”`;
};
const statusPill = (r) => (r.status === 'won' ? pill('Won', 'pos') : r.status === 'lost' ? pill('Lost', 'neg') : r.status === 'open' ? pill('Open', 'acc') : pill('Waiting to fill'));
const resultAmount = (r) => {
  if (isNum(r.pnl)) return h('span', { class: 'amt ' + cls(r.pnl) }, money(r.pnl));
  const v = r.unrealBid ?? r.unrealFair;
  return h('span', { class: 'amt est ' + cls(v) }, isNum(v) ? money(v) : '—');
};

/** detail sheet for any trade row (open or closed): what the market was, what you bet, how it ended, and why it was placed */
export function openTrade(A, r) {
  const w = r.why || {};
  const matchup = h('div', { class: 'matchup' }, h('small', null, 'The event'), h('b', null, r.eventTitle || r.title || r.ticker), h('span', { class: 'muted' }, 'Loading the details from Kalshi…'));
  const facts = h('div', { class: 'stack' });
  const money2 = (label, value, tone = '') => h('div', null, h('small', null, label), h('b', { class: 'num ' + tone }, value));
  const price = r.price ?? r.entry;
  const outcome = r.result ? `Settled ${String(r.result).toUpperCase()}. Your ${String(r.side).toUpperCase()} bet ${String(r.result) === String(r.side) ? 'won' : 'lost'}.` : r.status === 'open' ? 'Still open. It pays $1.00 per contract if you are right and nothing if you are wrong.' : r.how === 'sold early' ? 'Sold before the market settled.' : '';
  modal(r.title || r.ticker, h('div', { class: 'stack tradesheet' },
    h('div', { class: 'rowx wrap' }, statusPill(r), famPill(r.family), pill(r.mode === 'live' ? 'Real money' : 'Simulated', r.mode === 'live' ? 'warn' : ''), KIND_TAG[r.tag] ? pill(KIND_TAG[r.tag], 'vio') : null),
    matchup,
    h('div', { class: 'betline' }, h('small', null, 'Your bet'), h('b', null, sentence(r)), outcome ? h('p', null, outcome) : null),
    h('div', { class: 'statrow small' },
      money2('Contracts', String(r.qty)),
      money2(r.price == null ? 'Price (fees in)' : 'Price each', c1(price)),
      money2('Total paid', fmtUsd(r.cost)),
      isNum(r.fees) || isNum(r.entryFee) ? money2('Fees', fmtUsd((r.entryFee || 0) + (r.fees || 0))) : null,
      isNum(r.proceeds) ? money2('Paid back', fmtUsd(r.proceeds)) : money2('Pays if right', fmtUsd(r.qty)),
      isNum(r.pnl) ? money2('Profit / loss', `${money(r.pnl)}`, cls(r.pnl)) : money2('If sold now', isNum(r.unrealBid) ? money(r.unrealBid) : '—', cls(r.unrealBid))),
    facts,
    h('div', null, h('div', { class: 'eyebrow' }, r.tag === 'outside' ? 'About this bet' : 'Why the bot placed it'),
      KIND_WHY[r.tag] ? h('p', null, KIND_WHY[r.tag]) : null,
      r.tag === 'outside' ? null : h('p', { class: 'hint' }, w.text || 'No reasoning was recorded for this trade.'),
      isNum(w.modelWinProb) ? h('p', { class: 'hint' }, `When it bought, the model put the chance of winning at ${pc(w.modelWinProb)}${isNum(w.marketMid) ? ` while the market said ${pc(w.marketMid)}` : ''}.`) : null),
    h('div', { class: 'kv' }, h('span', null, 'Bought'), h('b', null, r.openedAt ? new Date(r.openedAt).toLocaleString() : '—'), r.closedAt ? [h('span', null, 'Finished'), h('b', null, new Date(r.closedAt).toLocaleString())] : null, h('span', null, 'Kalshi ticker'), h('b', { class: 'mono' }, r.ticker)),
    w.features && Object.keys(w.features).length ? h('details', { class: 'help' }, h('summary', null, icon('info', 16), 'Raw data used'), h('div', { class: 'inner' }, h('pre', { class: 'json' }, JSON.stringify(w.features, null, 2)))) : null,
  ), (close) => [h('a', { class: 'btn ghost', href: `https://kalshi.com/markets/${String(r.ticker).split('-')[0].toLowerCase()}`, target: '_blank', rel: 'noopener' }, 'Open on Kalshi'), btn('Close', close, { kind: 'primary' })]);
  Promise.resolve(A.engine.tradeContext?.(r.ticker)).then((ctx) => {
    const m = ctx?.market;
    matchup.replaceChildren(h('small', null, 'The event'), h('b', null, ctx?.eventTitle || r.eventTitle || m?.title || r.title || r.ticker),
      ctx?.eventSub ? h('span', { class: 'muted' }, ctx.eventSub) : null,
      m?.title && m.title !== ctx?.eventTitle ? h('span', null, m.title + (m.yesSub ? ` · ${m.yesSub}` : '')) : null,
      m?.closeMs ? h('span', { class: 'muted' }, `${m.closeMs > Date.now() ? 'Closes' : 'Closed'} ${new Date(m.closeMs).toLocaleString()}`) : null);
    if (!m) return;
    facts.replaceChildren(
      m.expirationValue ? h('div', { class: 'betline' }, h('small', null, 'What actually happened'), h('b', null, String(m.expirationValue))) : '',
      m.rules ? h('details', { class: 'help' }, h('summary', null, icon('info', 16), 'What counts as YES (Kalshi\'s rules)'), h('div', { class: 'inner' }, h('p', null, m.rules))) : '');
  }).catch(() => { matchup.lastChild.textContent = 'Could not reach Kalshi for more detail.'; });
}

export function tradeCard(A, r) {
  const bits = [`${String(r.side).toUpperCase()} ×${r.qty} at ${c1(r.price ?? r.entry)}`, fmtUsd(r.cost), new Date(r.closedAt || r.openedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })];
  return h('button', { class: 'tradecard rich ' + r.status, type: 'button', onClick: () => openTrade(A, r) },
    h('div', null,
      h('div', { class: 'ttl' }, r.title || r.ticker),
      h('div', { class: 'pick' }, sentence(r)),
      r.eventTitle && r.eventTitle !== r.title ? h('div', { class: 'sub' }, r.eventTitle) : null,
      h('div', { class: 'sub' }, bits.join(' · ') + (KIND_TAG[r.tag] ? ` · ${KIND_TAG[r.tag].toLowerCase()}` : ''))),
    h('div', { class: 'res' }, statusPill(r), resultAmount(r), isNum(r.pnl) ? null : h('small', { class: 'muted' }, 'if sold now')));
}

// ------------------------------------------------------------------ Markets
const CATS = [['all', 'All'], ['Weather', 'Weather'], ['Crypto', 'Crypto'], ['Sports', 'Sports'], ['Financials', 'Indices'], ['Elections', 'Elections'], ['Politics', 'Politics'], ['Economics', 'Economics'], ['Culture', 'Culture'], ['Tech & Science', 'Tech & Science'], ['World', 'World'], ['other', 'Other']];
const NAMED = CATS.map((c) => c[0]).filter((k) => k !== 'all' && k !== 'other');
const inCat = (k, c) => k === 'all' || (k === 'other' ? !NAMED.includes(c.category) : c.category === k);
export function marketsPage(A) {
  const root = h('div', { class: 'stack' });
  const F = (A.tab.mk ||= { cat: 'all', view: 'ready', q: '', n: 24 });
  const list = h('div', { class: 'stack' });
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
function breakdownTables(b) {
  const cols = (first) => [{ k: 'label', label: first, r: (x) => h('b', null, first === 'Strategy' ? (FAM[x.key] || [0, 0, x.label])[2] : x.label) }, { k: 'n', label: 'Finished', align: 'r' }, { k: 'winRate', label: 'Win rate', align: 'r', v: (x) => x.winRate, r: (x) => pc(x.winRate) }, { k: 'cost', label: 'Risked', align: 'r', v: (x) => x.cost, r: (x) => fmtUsd(x.cost) }, { k: 'pnl', label: 'Profit / loss', align: 'r', v: (x) => x.pnl, r: (x) => h('b', { class: cls(x.pnl) }, money(x.pnl)) }];
  return [table('bk-kind', cols('Kind of bet'), b.byKind, { empty: 'Nothing finished yet.' }), table('bk-fam', cols('Strategy'), b.byFamily, { empty: '' }), table('bk-cat', cols('Category'), b.byCategory.slice(0, 8), { empty: '' })];
}
const dayLabel = (ts) => {
  const d = new Date(ts), now = new Date(), y = new Date(Date.now() - 86_400_000);
  return d.toDateString() === now.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
};
function allTrades(A) {
  const root = h('div', { class: 'stack' });
  const F = (A.tab.tr ||= { status: 'all', fam: 'all', q: '', n: 60 });
  const top = h('div', { class: 'stack' }), list = h('div', { class: 'stack' }), bottom = h('div');
  let all = [];
  const filtered = () => { const q = F.q.trim().toLowerCase(); return all.filter((r) => (F.status === 'all' || (F.status === 'open' ? r.status === 'open' || r.status === 'pending' : r.status === F.status)) && (F.fam === 'all' || r.family === F.fam) && (!q || `${r.title} ${r.yesSub} ${r.eventTitle} ${r.ticker} ${r.category}`.toLowerCase().includes(q))); };
  const stamp = () => `kalshi-trades-${A.mode}-${new Date().toISOString().slice(0, 10)}`;
  const exportCsv = () => { const rows = filtered(); download(`${stamp()}.csv`, toCsv(rows.map(flattenTrade)), 'text/csv'); toast(`Exported ${rows.length} trades`, 'good'); };
  const exportJson = () => { const rows = filtered(); download(`${stamp()}.json`, JSON.stringify(rows.map((r) => ({ ...flattenTrade(r), why: r.why })), null, 2), 'application/json'); toast(`Exported ${rows.length} trades`, 'good'); };
  const paintList = () => {
    const rows = filtered(), shown = rows.slice(0, F.n);
    const groups = new Map();
    for (const r of shown) { const k = dayLabel(r.closedAt || r.openedAt); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    list.replaceChildren(...(shown.length ? [...groups].map(([day, rs]) => h('section', { class: 'daygroup' }, h('h4', null, day, h('span', null, `${rs.length} bet${rs.length === 1 ? '' : 's'}`)), h('div', { class: 'tlist' }, rs.map((r) => tradeCard(A, r))))) : [empty('No trades to show', all.length ? 'Nothing matches these filters.' : 'They appear here as soon as the bot places one.', null, 'trades')]),
      rows.length > shown.length ? h('div', { style: { textAlign: 'center' } }, btn(`Show more (${rows.length - shown.length})`, () => { F.n += 60; paintList(); })) : '');
  };
  const paint = () => {
    const e = A.engine;
    all = e.trades();
    A.exportTrades = { csv: exportCsv, json: exportJson };
    const bot = all.filter((r) => r.tag !== 'outside'), sm = tradeSummary(bot), mine = all.length - bot.length;
    const fams = [...new Set(all.map((r) => r.family).filter(Boolean))];
    top.replaceChildren(
      h('div', { class: 'kpis four' },
        kpi("Bot's profit / loss", sm.closed ? money(sm.pnl) : '—', sm.closed ? `${fmtPct(sm.roi, 1)} on money risked` : 'nothing finished yet', cls(sm.pnl)),
        kpi('Win rate', sm.closed ? pc(sm.winRate) : '—', `${sm.wins} won · ${sm.losses} lost`, ''),
        kpi('Open now', String(sm.open), 'waiting to settle'),
        kpi('Average win / loss', sm.closed ? `${isNum(sm.avgWin) ? money(sm.avgWin) : '—'} / ${isNum(sm.avgLoss) ? money(sm.avgLoss) : '—'}` : '—', 'per finished bet')),
      mine ? h('p', { class: 'hint' }, `${mine} bet${mine === 1 ? '' : 's'} you placed outside the app ${mine === 1 ? 'is' : 'are'} listed below but not counted in these numbers.`) : '',
      h('div', { class: 'toolbar' },
        segmented([['all', 'All'], ['open', 'Open'], ['won', 'Won'], ['lost', 'Lost']], F.status, (v) => { F.status = v; F.n = 60; paintList(); }),
        h('select', { 'aria-label': 'Strategy', onChange: (ev) => { F.fam = ev.target.value; paintList(); } }, h('option', { value: 'all' }, 'All strategies'), ...fams.map((f) => h('option', { value: f, selected: F.fam === f }, (FAM[f] || [0, 0, f])[2]))),
        h('span', { class: 'sp' }), btn('Export CSV', exportCsv, { kind: 'sm', ico: 'download', disabled: !all.length }), btn('JSON', exportJson, { kind: 'sm ghost', disabled: !all.length })));
    bottom.replaceChildren(all.length ? fold(A, 'breakdown', 'Where the profit and loss comes from', breakdownTables(tradeBreakdown(all)), { sub: 'By kind of bet, strategy and category' }) : '');
    paintList();
  };
  const search = h('div', { class: 'searchbox' }, icon('search', 18), h('input', { type: 'search', placeholder: 'Search by team, city, coin…', value: F.q, onInput: (ev) => { F.q = ev.target.value; paintList(); } }));
  root.append(top, search, list, bottom);
  paint();
  return { el: root, update: paint };
}

export function tradesPage(A) {
  const t = tabbed([{ id: 'all', label: 'All trades', render: () => allTrades(A) }, { id: 'journal', label: 'Order journal', render: () => journalView(A) }, { id: 'controls', label: 'Live & risk controls', render: () => execution(A) }], A.tab.trades || 'all', (x) => { A.tab.trades = x; });
  return { el: t.el, update: () => t.update() };
}
