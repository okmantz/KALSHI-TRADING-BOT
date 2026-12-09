// dashboard.js — Home: the account's profit and loss, what the bot is doing, how hard it should work, and the latest bets.
import { h, card, pill, btn, note, empty, segmented, cls, money, sparkline, icon, toast, toggle } from './ui.js';
import { fmtUsd, isNum } from './util.js';
import { PRESETS, presetWarning, applyPreset, detectPreset, PACES, applyPace, detectPace } from './config.js';
import { diagnose } from './doctor.js';
import { doctorAct } from './doctorui.js';
import { readinessCard, openGoLive } from './golive.js';
import { watchCard } from './mirrorui.js';
import { phoneHomeCard } from './desktopui.js';
import { fold, meter } from './uikit.js';
import { oppCard, tradeCard } from './pages.js';

const signedPct = (x) => (isNum(x) ? (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x * 100).toFixed(Math.abs(x) < 0.001 ? 2 : 1) + '%' : '');

function pnlCard(A) {
  const e = A.engine, s = e.s, demo = A.mode === 'demo', live = !demo && s.mode === 'live';
  const snap = e.getState().snap, L = e.ledger;
  const day = snap.equity - snap.dayStart, all = snap.equity - L.startBankroll;
  const eq = L.equityHistory.map((p) => p[1]);
  const stats = L.stats();
  const waiting = live && !s.liveArmed && L.startBankroll === 0;
  const stat = (label, value, sub, tone = '') => h('div', null, h('small', null, label), h('b', { class: 'num ' + tone }, value), sub ? h('em', null, sub) : null);
  return h('section', { class: 'card hero pnlcard' }, h('div', { class: 'body' },
    h('div', { class: 'rowx' }, h('span', { class: 'eyebrow' }, demo ? 'Demo account · simulated money' : live ? (s.env === 'demo' ? 'Live · Kalshi practice account' : 'Live account · real money') : 'Paper account · simulated money'), h('span', { class: 'sp' }), e.running ? pill('● running', 'pos') : pill('stopped')),
    h('div', { class: 'pnltop' },
      h('div', null, h('small', null, 'Total profit / loss'), h('div', { class: 'big ' + (waiting ? '' : cls(all)) }, waiting ? '—' : money(all)), h('em', null, waiting ? 'Connect Kalshi to see your account' : L.startBankroll > 0 ? `${signedPct(all / L.startBankroll)} on ${fmtUsd(L.startBankroll)} ${demo || !live ? 'starting balance' : 'since you connected'}` : '')),
      eq.length > 2 ? h('div', { class: 'pnlspark' }, sparkline(eq, { color: all >= 0 ? 'var(--pos)' : 'var(--neg)' })) : null),
    h('div', { class: 'statrow' },
      stat('Account value', waiting ? '—' : fmtUsd(snap.equity)),
      stat('Today', waiting ? '—' : money(day), 'since 00:00 UTC', cls(day)),
      stat('Cash', waiting ? '—' : fmtUsd(snap.cash)),
      stat('In open bets', fmtUsd(snap.exposure.total), `${snap.openCount} open`),
      stat("Bot's win rate", stats.n ? Math.round(stats.winRate * 100) + '%' : '—', `${stats.n} finished`))));
}

function botCard(A, render) {
  const e = A.engine, s = e.s, d = diagnose(e), st = e.getState();
  const act = e.activityStats();
  const tone = d.stage === 'trading' || d.stage === 'ready' ? 'pos' : d.stage === 'blocked' ? 'neg' : 'warn';
  const label = { trading: 'Trading', ready: 'Looking for bets', stopped: 'Stopped', scanning: 'Scanning', blocked: 'Needs you', learning: 'Learning' }[d.stage] || d.stage;
  const deep = st.deep || {}, q = st.quick || {};
  const working = deep.running ? meter(deep.progress?.frac || 0.03, `Studying Kalshi's history · ${deep.progress?.text || ''}`)
    : q.running ? meter(q.progress?.total ? q.progress.done / q.progress.total : 0.1, q.progress?.text || 'Learning from settled markets…') : null;
  const next = d.blockers.find((b) => b.level === 'bad') || (d.stage === 'stopped' ? { action: 'start' } : null);
  const nextLabel = { golive: 'Finish live setup', autotrade: 'Turn on auto-trade', controls: 'Open safety controls', start: 'Start' }[next?.action];
  const last = [...e.logs].reverse().find((l) => l.level === 'trade') || [...e.logs].reverse()[0];
  const infos = d.blockers.filter((b) => b.level !== 'bad').slice(0, 2);
  return card('What the bot is doing', h('div', { class: 'stack' },
    h('div', { class: 'rowx wrap' }, pill(label, tone), h('b', { class: 'headline' }, d.headline)),
    working,
    h('div', { class: 'statrow small' },
      h('div', null, h('small', null, 'Bets opened today'), h('b', { class: 'num' }, String(act.buysToday)), h('em', null, s.edge.floor === false ? 'real-edge bets only' : `aiming for ${s.edge.floorPerDay}+`)),
      h('div', null, h('small', null, 'Markets watched'), h('b', { class: 'num' }, Number(st.scan.nMarkets || 0).toLocaleString('en-US'))),
      h('div', null, h('small', null, 'Pass every rule now'), h('b', { class: 'num' }, String(e.cands.filter((c) => c.status === 'ready').length)))),
    infos.map((b) => note(b.text, b.level === 'warn' ? 'warn' : undefined)),
    h('div', { class: 'rowx wrap' },
      nextLabel ? btn(nextLabel, () => doctorAct(A, next.action), { kind: 'primary' }) : null,
      e.running ? btn('Stop', () => A.stop(), { ico: 'stop' }) : next?.action === 'start' ? null : btn('Start', () => A.start(), { kind: 'primary', ico: 'play' }),
      toggle(!!s.autoTrade, (v) => { s.autoTrade = v; A.save(); A.top(); render(); }, 'Auto-trade'),
      h('span', { class: 'sp' }), btn('Order journal', () => { A.tab.trades = 'journal'; A.nav('trades'); }, { kind: 'sm ghost' })),
    last ? h('p', { class: 'lastline' }, h('span', null, new Date(last.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })), last.text) : null), { cls: 'botcard' });
}

function paceCard(A, render) {
  const e = A.engine, s = e.s;
  const pace = detectPace(s), preset = detectPreset(s);
  const equity = Math.max(0, e.getState().snap.equity);
  const cap = Math.min(s.edge.floorDailyCostUsd ?? 0.5, (s.edge.floorDailyCostPct ?? 0.01) * equity);
  const save = () => { A.save(); e.applySettings(); render(); };
  return card('How much it trades', h('div', { class: 'stack' },
    h('div', { class: 'ctl' }, h('span', { class: 'eyebrow' }, 'Pace'),
      segmented(Object.entries(PACES).map(([k, p]) => [k, p.label]), pace, (v) => { applyPace(s, v); toast(`${PACES[v].label}: ${PACES[v].blurb}`); save(); }, { full: true }),
      h('p', { class: 'hint' }, pace === 'off' ? 'Activity bets are off: the bot only bets when it finds a real edge, which can mean days without a trade.' : pace === 'custom' ? 'Custom pace (set in Settings).' : PACES[pace].blurb)),
    h('div', { class: 'ctl' }, h('span', { class: 'eyebrow' }, 'Risk style'),
      segmented([['safe', 'Safe'], ['balanced', 'Balanced'], ['active', 'Active'], ['sprint', 'Sprint'], ['challenge', 'Goal']], preset === 'custom' ? '' : preset, (v) => { if (presetWarning(v) && !confirm(presetWarning(v))) return render(); applyPreset(s, v); toast(`${PRESETS[v].label}: ${PRESETS[v].blurb}`); save(); }, { full: true }),
      h('p', { class: 'hint' }, preset === 'custom' ? 'Custom limits in use (set in Settings).' : PRESETS[preset].blurb)),
    toggle(s.edge.floor !== false, (v) => { s.edge.floor = v; save(); }, 'Keep trading when nothing stands out'),
    s.edge.floor === false ? null : note((s.edge.floorMaxCost ?? 0) > 0
      ? `Those fill-in bets are small (about ${fmtUsd(s.edge.floorUsd ?? 1.5)} each) and you allow them to be expected to lose up to ${Math.round(s.edge.floorMaxCost * 100)}¢ a contract. Today's expected cost is capped at ${fmtUsd(cap)}. Set that allowance to 0 in Settings to stop paying to stay busy.`
      : `Those fill-in bets are small (about ${fmtUsd(s.edge.floorUsd ?? 1.5)} each) and are only placed when the bot's own estimate does not expect them to lose after fees, so some days will have fewer than the target. An estimate is not a promise of profit.`)), { cls: 'pacecard' });
}

export function homePage(A) {
  const root = h('div', { class: 'stack home' });
  const render = () => {
    const e = A.engine, s = e.s, demo = A.mode === 'demo', rows = e.trades();
    const top = e.cands.filter((c) => c.status === 'ready').sort((a, b) => b.evCons * b.pSide - a.evCons * a.pSide).slice(0, 3);
    const needsSetup = !demo && s.mode === 'live' && A.readiness().some((x) => !x.ok);
    const open = rows.filter((r) => r.status === 'open' || r.status === 'pending');
    const done = rows.filter((r) => r.status === 'won' || r.status === 'lost');
    const recent = [...open, ...done].slice(0, 6);
    root.replaceChildren(
      h('div', { class: 'homeseg' }, segmented([['demo', 'Demo', 'flask'], ['paper', 'Paper', 'markets'], ['live', 'Live', 'bolt']], A.mode, (m) => A.setMode(m), { full: true })),
      watchCard(A) || '', phoneHomeCard(A) || '',
      pnlCard(A),
      needsSetup ? readinessCard(A) : !demo && s.mode !== 'live' && A.account && !A.real.signer ? h('button', { type: 'button', class: 'golivecta', onClick: () => openGoLive(A) }, h('span', { class: 'ic' }, icon('bolt', 20)), h('span', null, h('b', null, 'Trade real money'), h('small', null, 'Connect Kalshi and go live — guided, about 2 minutes')), icon('arrow', 18)) : '',
      h('div', { class: 'grid g2 aligned' }, botCard(A, render), paceCard(A, render)),
      h('div', { class: 'grid g2 aligned' },
        card(open.length ? 'Open and latest bets' : 'Latest bets', recent.length ? h('div', { class: 'tlist' }, recent.map((r) => tradeCard(A, r))) : empty('No bets yet', 'Every bet the bot places is listed here. Tap one to see what it was.', null, 'trades'), { actions: btn('All trades', () => A.nav('trades'), { kind: 'sm ghost' }) }),
        card('Next in line', top.length ? h('div', { class: 'opps one' }, top.map((c) => oppCard(A, c))) : empty(e.running ? 'Nothing clears the bar right now' : 'Bot is stopped', e.running ? 'Markets that pass every rule show up here.' : 'Press Start and it begins looking.', null, 'markets'), { actions: btn('All markets', () => A.nav('markets'), { kind: 'sm ghost' }) })),
      fold(A, 'activity', 'Activity log', h('div', { class: 'feed' }, [...e.logs].reverse().slice(0, 15).map((l) => h('div', { class: l.level }, h('span', { class: 't' }, new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), h('span', null, l.text))), e.logs.length ? null : h('p', { class: 'muted' }, 'Nothing yet.')), { sub: 'What happened, newest first' }));
  };
  render();
  return { el: root, update: render };
}
