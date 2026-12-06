// doctorui.js — the "what is the bot doing and what's next" card (Home + Learning tab) and the order Journal (Trades tab).
import { h, card, pill, btn, note, table, toast, download, toCsv } from './ui.js';
import { diagnose } from './doctor.js';
import { openGoLive } from './golive.js';

const when = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

/** run the action a step or blocker points at */
export function doctorAct(A, id) {
  const e = A.engine;
  switch (id) {
    case 'start': return A.start();
    case 'quicklearn': toast('Quick Learn started — usually a minute or two', 'good'); return e.runQuickLearn({ force: true }).then(() => A.top?.()).catch((er) => toast(er.message, 'bad'));
    case 'autotrade': return A.coachDo('autotrade');
    case 'golive': return openGoLive(A);
    case 'controls': return A.coachDo('controls');
    case 'journal': A.tab.trades = 'journal'; return A.nav('trades');
    case 'trades': return A.nav('trades');
    case 'learning': A.tab.research = 'learn'; return A.nav('research');
    default: return undefined;
  }
}

export function doctorCard(A, { compact = false } = {}) {
  const d = diagnose(A.engine);
  const tone = d.stage === 'trading' ? 'pos' : d.stage === 'blocked' ? 'neg' : 'warn';
  const steps = h('div', { class: 'stack' }, d.steps.map((x) => h('div', { class: 'rowx' },
    h('span', { class: 'pill ' + (x.done ? 'pos' : '') }, x.done ? '✓' : '○'),
    h('span', null, x.label, x.note ? h('small', { class: 'muted' }, ' · ' + x.note) : null),
    h('span', { class: 'sp' }),
    !x.done && x.action ? btn(x.action === 'quicklearn' ? 'Learn now' : x.action === 'start' ? 'Start' : x.action === 'golive' ? 'Set up' : x.action === 'autotrade' ? 'Turn on' : 'Open', () => doctorAct(A, x.action), { kind: x.id === d.next?.id ? 'sm primary' : 'sm' }) : null)));
  const blockers = d.blockers.length ? h('div', { class: 'stack' }, d.blockers.slice(0, compact ? 2 : 5).map((b) => note(b.text, b.level === 'bad' ? 'bad' : b.level === 'warn' ? 'warn' : undefined))) : null;
  const reasons = !compact && d.topReasons.length ? h('p', { class: 'muted' }, 'Most common reasons markets are skipped: ' + d.topReasons.map(([r, n]) => `${r} (${n})`).join(' · ')) : null;
  const near = !compact && d.closest?.length ? h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'Closest to a trade right now:'), ...d.closest.map((c) => h('div', { class: 'rowx wrap' },
    pill(c.family, ''), h('span', null, `${String(c.side || '').toUpperCase()} ${c.title || c.ticker}${c.yesSub ? ' — ' + c.yesSub : ''} @ ${Math.round((c.price || 0) * 100)}¢`),
    h('span', { class: 'sp' }), h('small', { class: 'muted' }, `edge ${(c.edge * 100).toFixed(1)}¢ · win ${(c.win * 100).toFixed(0)}%${c.reasons.length ? ' · ' + c.reasons.join(' · ') : ''}`)))) : null;
  return card('What the bot is doing', h('div', { class: 'stack' }, h('div', { class: 'rowx' }, pill(d.stage, tone), h('b', null, d.headline)), compact && d.stage === 'trading' ? null : steps, blockers, reasons, near));
}

const JCOLS = (A) => [
  { k: 'ts', label: 'When', r: (r) => when(r.ts), v: (r) => r.ts },
  { k: 'outcome', label: 'Result', r: (r) => pill(r.outcome, r.outcome === 'filled' ? 'pos' : r.outcome === 'refused' ? 'neg' : 'warn') },
  { k: 'kind', label: 'Kind' },
  { k: 'mode', label: 'Mode' },
  { k: 'title', label: 'Market', r: (r) => h('div', null, h('b', null, r.title || r.ticker), h('div', { class: 't2' }, r.ticker)) },
  { k: 'side', label: 'Side', r: (r) => String(r.side || '').toUpperCase() },
  { k: 'count', label: 'Filled / wanted', align: 'r', r: (r) => `${r.count ?? 0} / ${r.wantCount ?? '—'}` },
  { k: 'price', label: 'Price', align: 'r', r: (r) => (r.price != null ? Math.round(r.price * 100) + '¢' : r.wantPrice != null ? '(' + Math.round(r.wantPrice * 100) + '¢)' : '—') },
  { k: 'reason', label: 'Why not', r: (r) => (r.reason ? h('small', { class: 'muted' }, r.reason) : '') },
];

/** every order attempt, including refused ones */
export function journalView(A) {
  const root = h('div', { class: 'stack' });
  const paint = () => {
    const rows = [...(A.engine.executor.journal || [])].reverse();
    const n = (o) => rows.filter((r) => r.outcome === o).length;
    root.replaceChildren(card('Order journal', h('div', { class: 'stack' },
      h('p', { class: 'muted' }, 'Every order the bot tried — filled, resting, or refused — with what it wanted and why it was or was not placed. Finished results and profit are on the All trades tab.'),
      h('div', { class: 'rowx wrap' }, pill(`${n('filled')} filled`, 'pos'), pill(`${n('resting')} resting`), pill(`${n('refused')} refused`, n('refused') ? 'warn' : ''), h('span', { class: 'sp' }), btn('Export CSV', () => { download('kalshi-order-journal.csv', toCsv(rows.map(({ id, ...r }) => r)), 'text/csv'); toast(`Exported ${rows.length} orders`, 'good'); }, { kind: 'sm', ico: 'download' })),
      table('journal', JCOLS(A), rows.slice(0, 300), { empty: 'No orders yet. Once the bot places (or tries to place) a bet, it is listed here.' }))));
  };
  paint();
  return { el: root, update: paint };
}
