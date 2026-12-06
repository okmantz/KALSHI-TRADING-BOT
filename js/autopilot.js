// autopilot.js — ONE button that does every step: connect (live only) → scan → learn from settled history → trade small → keep improving.
// `autopilotState` is pure (engine in, plain description out) so it is tested without a browser; `autopilotCard` draws it.
import { h, card, pill, btn, note, toast } from './ui.js';
import { diagnose } from './doctor.js';
import { fmtUsd, isNum } from './util.js';
import { openGoLive } from './golive.js';

const settledPreds = (e) => e.preds.filter((r) => r.result === 0 || r.result === 1);

/**
 * Where the bot is on its way from "just installed" to "trading and improving", in plain words.
 * @returns {{phase:string, tone:'pos'|'warn'|'neg'|'', pct:number, title:string, text:string, button:string, action:string, steps:{label:string,done:boolean,active:boolean}[], facts:string[]}}
 */
export function autopilotState(e, A = {}) {
  const s = e.s, d = diagnose(e), st = e.getState(), q = e.quick || {}, live = s.mode === 'live';
  const bar = s.gate?.minEvents ?? 30;
  const settled = settledPreds(e), events = new Set(settled.map((r) => r.event)).size;
  const own = e.ledger.closed.length, openN = e.ledger.positions.size;
  const learning = !!q.running;
  const learned = settled.length > 0 || (q.last && !q.last.error && (q.last.settled ?? 0) > 0);
  const traded = own + openN > 0 || (e.executor?.journal || []).some((j) => j.outcome === 'filled');
  const steps = [
    ...(live ? [{ label: 'Connect Kalshi', done: !!s.liveArmed }] : []),
    { label: 'Scan markets', done: !!st.scan?.lastFull },
    { label: 'Learn from settled markets', done: learned && !learning },
    { label: 'Place small bets', done: traded },
    { label: 'Improve every cycle', done: traded && own >= 5 },
  ];
  const firstOpen = steps.findIndex((x) => !x.done);
  steps.forEach((x, i) => { x.active = i === firstOpen; });
  const facts = [];
  facts.push(`${events} settled market${events === 1 ? '' : 's'} learned from`);
  if (e.priceTable?.n) facts.push(`price model trained on ${e.priceTable.n}`);
  if (own) facts.push(`${own} finished bet${own === 1 ? '' : 's'}`);
  if (openN) facts.push(`${openN} open`);

  let o;
  if (st.kill?.on) o = { phase: 'blocked', tone: 'neg', pct: 100, title: 'Stopped by the safety switch', text: `The kill switch is on${st.kill.reason ? ' (' + st.kill.reason + ')' : ''}. Nothing trades until you reset it.`, button: 'Open safety controls', action: 'controls' };
  else if (live && !s.liveArmed) o = { phase: 'connect', tone: 'warn', pct: 5, title: 'Connect your Kalshi account', text: 'Live mode needs your API key. A guided setup takes about two minutes, then everything below runs by itself.', button: 'Connect Kalshi', action: 'golive' };
  else if (!e.running) o = { phase: 'stopped', tone: '', pct: 0, title: 'Start learning and trading', text: 'One tap. The bot scans Kalshi, learns from the markets that settled recently (a minute or two), then places small bets as it finds mispriced markets, and keeps improving from every result.', button: 'Start', action: 'start' };
  else if (!st.scan?.lastFull) o = { phase: 'scanning', tone: 'warn', pct: 10, title: 'Scanning the markets…', text: 'Reading every open Kalshi market. This takes under a minute.', button: 'Working…', action: 'wait' };
  else if (learning) {
    const p = q.progress, frac = p && p.total ? Math.min(1, p.done / p.total) : 0.1;
    o = { phase: 'learning', tone: 'warn', pct: Math.round(15 + 55 * frac), title: 'Learning from settled markets…', text: p?.text || 'Reading prices from just before each market closed and checking them against how it ended.', button: 'Working…', action: 'wait' };
  } else if (!s.autoTrade) o = { phase: 'ready-off', tone: 'warn', pct: 70, title: 'Learned — turn on auto-trade', text: 'The models have settled results to be judged on. Auto-trade lets the bot place its own bets.', button: 'Turn on auto-trade', action: 'autotrade' };
  else if (d.blockers.some((b) => b.level === 'bad')) { const b = d.blockers.find((x) => x.level === 'bad'); o = { phase: 'blocked', tone: 'neg', pct: 70, title: 'Needs your attention', text: b.text, button: b.action === 'golive' ? 'Fix' : 'Open', action: b.action || 'trades' }; }
  else if (traded) o = { phase: 'trading', tone: 'pos', pct: 100, title: 'Trading and learning', text: `${own} finished bet${own === 1 ? '' : 's'}, ${openN} open. Every result trains the models; bets that work get more room, bets that lose get less.`, button: 'See every trade', action: 'trades' };
  else o = { phase: 'waiting', tone: 'pos', pct: 85, title: 'Learned — waiting for the first bet', text: `${events >= bar ? 'The scorecards are full.' : `${events} of ${bar} settled events scored so far.`} The bot only bets when a market looks mispriced after fees; tiny starter bets begin as soon as one qualifies. Nothing is wrong — it is looking.`, button: 'Learn more now', action: 'quicklearn' };
  return { ...o, steps, facts };
}

/** run whatever the card's button means */
export function autopilotAct(A, action) {
  const e = A.engine, s = e.s;
  switch (action) {
    case 'start': return A.autopilot();
    case 'golive': return openGoLive(A);
    case 'autotrade': s.autoTrade = true; A.save(); A.top?.(); return A.nav('home');
    case 'quicklearn': toast('Learning from the latest settled markets…', 'good'); return e.runQuickLearn({ force: true }).catch((er) => toast(er.message, 'bad'));
    case 'controls': A.tab.trades = 'controls'; return A.nav('trades');
    case 'trades': return A.nav('trades');
    default: return undefined;
  }
}

export function autopilotCard(A, { compact = false } = {}) {
  const e = A.engine, o = autopilotState(e, A);
  const busy = o.action === 'wait';
  const go = btn(o.button, () => autopilotAct(A, o.action), { kind: busy ? 'lg' : 'primary lg', disabled: busy });
  const stepRow = h('div', { class: 'rowx wrap' }, o.steps.map((x, i) => h('span', { class: 'pill ' + (x.done ? 'pos' : x.active ? 'warn' : '') }, (x.done ? '✓ ' : `${i + 1}. `) + x.label)));
  const bar = h('div', { class: 'progress' }, h('i', { style: { width: Math.max(3, o.pct) + '%' } }));
  return card('Autopilot', h('div', { class: 'stack' },
    h('div', { class: 'rowx' }, pill(o.phase === 'trading' ? 'trading' : o.phase, o.tone), h('b', null, o.title)),
    h('p', { class: 'muted' }, o.text),
    o.phase === 'trading' && compact ? null : bar,
    stepRow,
    h('div', { class: 'rowx wrap' }, go, h('small', { class: 'muted' }, o.facts.join(' · '))),
    e.s.mode === 'live' ? note('Real money: bets are small and capped (Settings → Learning). Trading can lose money; nothing here promises profit.', 'warn') : null));
}
