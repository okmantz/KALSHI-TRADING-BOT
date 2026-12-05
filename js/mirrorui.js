// mirrorui.js — phone watch mode. Runs in the desktop app and on every phone connected to it.
//   trading device  → publishes an encrypted snapshot every few seconds and carries out commands sent from a phone
//   watching device → reads the snapshot and shows it on Home: balance, today, open bets, every finished trade, with Pause / Resume /
//                     Stop and "Take over here" (moves live trading to this device through the lease)
import { h, card, kpi, pill, btn, note, toast, money, cls } from './ui.js';
import { fmtUsd, isNum } from './util.js';
import { createMirror, buildSnapshot, MIRROR_STALE_MS } from './mirror.js';
import { isDesktopHost, isDesktopLocal, desktopApi, deviceId, deviceLabel } from './desktop.js';
import { FAM } from './pages.js';

const EVERY_MS = 6_000;

/** is THIS device the one whose numbers matter? */
export function isTrader(A) {
  const live = A.mode === 'live' && A.real?.s?.liveArmed;
  return !!(live || (isDesktopLocal() && A.real?.running));
}

export function installMirror(A) {
  if (!isDesktopHost() || !A.account?.key || typeof crypto === 'undefined' || !crypto.subtle) return null;
  const device = deviceId();
  const m = createMirror({ key: A.account.key, url: desktopApi('mirror'), device });
  A.mirror = m; A.watch = null;
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      if (isTrader(A)) {
        A.watch = null;
        const snap = buildSnapshot(A.real, { mode: A.mode === 'live' ? 'live' : 'paper', label: deviceLabel(), env: A.real.s.env, armed: !!A.real.s.liveArmed });
        const todo = await m.publish(snap);
        for (const c of todo) apply(A, c);
      } else {
        const s = await m.read();
        const fresh = s && !s.foreign && s.from !== device && Date.now() - (s.relayAt || s.at || 0) < MIRROR_STALE_MS;
        const was = !!A.watch;
        A.watch = fresh ? s : null;
        if (fresh || was) A.real.emit('update');
      }
    } catch { /* the program may be restarting — try again next tick */ }
    finally { busy = false; }
  };
  setInterval(tick, EVERY_MS);
  setTimeout(tick, 1500);
  return m;
}

function apply(A, c) {
  const e = A.real, by = c.by ? 'from your phone' : 'remotely';
  if (c.cmd === 'pause') { e.s.autoTrade = false; A.save(); e.logMsg('warn', `Auto-trading paused ${by}. Open bets are kept; nothing new is placed.`); }
  else if (c.cmd === 'resume') { e.s.autoTrade = true; A.save(); e.logMsg('info', `Auto-trading resumed ${by}.`); }
  else if (c.cmd === 'stop') { e.logMsg('warn', `Bot stopped ${by}.`); if (A.engine === e) A.stop(); else e.stop(); }
  A.top?.(); e.emit('update');
}

const when = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const famName = (f) => (FAM[f] || [0, 0, f || ''])[2];

/** Home card on a watching phone. Returns null when there is nothing to watch. */
export function watchCard(A) {
  const w = A.watch;
  if (!w || isTrader(A)) return null;
  const send = (cmd, ok) => async () => { try { await A.mirror.send(cmd); toast(ok, 'good'); } catch (er) { toast('Could not reach the computer: ' + er.message, 'bad'); } };
  const age = Math.max(0, Math.round((Date.now() - (w.relayAt || w.at)) / 1000));
  const live = w.mode === 'live' && w.armed;
  const row = (t, right, sub) => h('div', { class: 'wrow' }, h('div', null, h('div', { class: 'ttl' }, t), h('small', { class: 'muted' }, sub)), right);
  return card(null, h('div', { class: 'stack' },
    h('div', { class: 'rowx' }, h('span', { class: 'eyebrow' }, `${live ? 'LIVE account' : 'Paper account'} · trading on ${w.label || 'your computer'}`), h('span', { class: 'sp' }), pill(w.running ? (w.autoTrade ? 'trading' : 'paused') : 'stopped', w.running && w.autoTrade ? 'pos' : 'warn'), h('small', { class: 'muted' }, `${age}s ago`)),
    h('div', { class: 'big' }, isNum(w.equity) ? fmtUsd(w.equity) : '—'),
    h('div', { class: 'kpis' },
      kpi('Today', isNum(w.dayPnl) ? money(w.dayPnl) : '—', '', cls(w.dayPnl)),
      kpi('Cash', isNum(w.cash) ? fmtUsd(w.cash) : '—'),
      kpi('Finished trades', `${w.wins}W · ${w.losses}L`, isNum(w.realised) ? `${money(w.realised)} realised` : '', cls(w.realised)),
      kpi('Open bets', String(w.open?.length || 0))),
    w.halted ? note(`Trading is halted on the computer: ${w.haltWhy}.`, 'warn') : null,
    h('div', { class: 'rowx wrap' },
      w.autoTrade ? btn('Pause trading', send('pause', 'Pause sent — the computer stops placing new bets'), { kind: 'sm', ico: 'stop' }) : btn('Resume trading', send('resume', 'Resume sent'), { kind: 'sm primary', ico: 'play' }),
      btn('Stop the bot', () => { if (confirm('Stop the bot on the computer? Open bets stay open.')) send('stop', 'Stop sent')(); }, { kind: 'sm ghost' }),
      live ? btn('Take over here', async () => { if (!confirm(`Move LIVE trading from ${w.label || 'the computer'} to this phone? The computer stops sending orders within 15 seconds.`)) return; try { if (A.mode !== 'live') await A.setMode('live'); await A.armNow({ tradeNow: A.real?.s?.edge?.requireGate === false, force: true }); A.start?.(); toast('Live trading now runs on this phone. Keep this screen open.', 'good'); } catch (er) { A.fix ? A.fix(er) : toast(er.message, 'bad'); } }, { kind: 'sm', ico: 'bolt', title: 'Move live trading to this phone' }) : null),
    w.open?.length ? h('div', { class: 'stack' }, h('div', { class: 'eyebrow' }, 'Open bets'), h('div', { class: 'wlist' }, w.open.slice(0, 12).map((o) => row(o.t, h('b', { class: 'num ' + cls(o.u) }, isNum(o.u) ? money(o.u) : '…'), `${String(o.s).toUpperCase()} ×${o.q} @ ${isNum(o.e) ? Math.round(o.e * 100) + '¢' : '—'} · ${fmtUsd(o.c)} · ${famName(o.f)}${o.tag === 'learning' ? ' · learning bet' : ''}`)))) : null,
    w.recent?.length ? h('div', { class: 'stack' }, h('div', { class: 'eyebrow' }, 'Finished trades'), h('div', { class: 'wlist' }, w.recent.slice(0, 15).map((r) => row(r.t, h('b', { class: 'num ' + cls(r.p) }, money(r.p)), `${r.st === 'won' ? 'Won' : 'Lost'} · ${String(r.s).toUpperCase()} ×${r.q} @ ${isNum(r.e) ? Math.round(r.e * 100) + '¢' : '—'} (${fmtUsd(r.c)}) · ${r.how} · ${when(r.d)}${r.tag === 'learning' ? ' · learning bet' : ''}`)))) : null,
    w.log?.length ? h('details', null, h('summary', null, 'Recent activity on the computer'), h('div', { class: 'feed' }, [...w.log].reverse().map((l) => h('div', { class: l.lv }, h('span', { class: 't' }, new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), l.tx)))) : null,
    h('small', { class: 'muted' }, 'Read-only view of the computer, end-to-end encrypted with your account key. The buttons above send a sealed command that only your account can create.')), { cls: 'watchcard' });
}
