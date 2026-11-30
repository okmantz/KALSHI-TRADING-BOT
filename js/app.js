// app.js — boot, shell, router. All engine logic lives in engine.js; this file only wires the UI.
import { Engine } from './engine.js';
import { loadSettings, saveSettings, loadStoredKey } from './config.js';
import { openStore } from './store.js';
import { h, pill, btn, table, toast } from './ui.js';
import { fmtUsd, fmtDur } from './util.js';
import { dashboard, scanner, portfolio, execution } from './views1.js';
import { predictions, lab, backtest, analytics, settings as settingsView } from './views2.js';

const NAV = [
  ['dashboard', '◈', 'Dashboard', dashboard], ['scanner', '⌕', 'Scanner', scanner], ['predictions', 'ƒ', 'Predictions', predictions],
  ['lab', '⚗', 'Strategy Lab', lab], ['backtest', '↺', 'Backtest', backtest], ['portfolio', '▤', 'Portfolio', portfolio],
  ['execution', '⚡', 'Execution', execution], ['analytics', '∑', 'Analytics', analytics], ['settings', '⚙', 'Settings', settingsView],
];

async function boot() {
  const app = document.getElementById('app');
  const s = loadSettings();
  const store = await openStore();
  const engine = new Engine({ settings: s, store });
  await engine.init();
  if (s.rememberKey && s.keyId) { try { await engine.setSigner(s.keyId, loadStoredKey()); } catch (e) { console.warn('stored key rejected', e); } }
  const A = { engine, store, s, save: () => saveSettings(s), nav: (id) => { location.hash = id; }, top: () => renderTop() };
  window.KQE = A; // handy for the console
  table.rerender = () => current?.update?.();

  const topEl = h('header', { class: 'top' });
  const banner = h('div');
  const main = h('main');
  const sideEl = h('nav', { class: 'side' });
  let current = null, currentId = null;

  function renderSide() {
    sideEl.replaceChildren(
      h('div', { class: 'brand' }, h('svg', { width: 26, height: 26, viewBox: '0 0 32 32', html: '<rect width="32" height="32" rx="7" fill="#11161f" stroke="#2a3548"/><path d="M5 22l7-8 5 4 10-12" fill="none" stroke="#4cc9f0" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>' }), h('div', null, 'Kalshi Quant', h('small', null, 'edge-gated trading engine'))),
      ...NAV.map(([id, ico, label]) => h('a', { class: 'nav' + (id === currentId ? ' on' : ''), href: '#' + id }, h('span', { class: 'ico' }, ico), label)),
      h('div', { class: 'sidefoot' }, 'Research software. Not financial advice. Trading can lose money; no profitability is implied or promised.'));
  }
  function renderTop() {
    const e = engine, st = e.getState(), live = s.mode === 'live';
    const title = (NAV.find((n) => n[0] === currentId) || NAV[0])[2];
    topEl.replaceChildren(
      h('h1', null, title),
      pill(e.running ? '● engine running' : '○ engine stopped', e.running ? 'pos' : ''),
      pill(live ? (s.liveArmed ? 'LIVE · ARMED' : 'LIVE · disarmed') : 'PAPER', live ? (s.liveArmed ? 'neg' : 'warn') : 'acc'),
      st.kill.on ? pill('KILL SWITCH', 'neg') : null, st.dayHalt.on ? pill('DAY HALT', 'warn') : null,
      h('span', { class: 'muted mono' }, `equity ${fmtUsd(st.snap.equity)}`),
      h('span', { class: 'muted' }, st.scan.lastFull ? `scan ${fmtDur(Date.now() - st.scan.lastFull)} ago · ${st.scan.nMarkets} mkts${st.scan.busy ? ' · scanning…' : ''}` : ''),
      h('span', { class: 'sp' }),
      h('label', { class: 'muted', style: { display: 'flex', gap: '6px', alignItems: 'center' } }, h('input', { type: 'checkbox', checked: s.autoTrade, onChange: (ev) => { s.autoTrade = ev.target.checked; A.save(); renderTop(); } }), 'auto-trade'),
      e.running ? btn('Stop', () => { e.stop(); renderTop(); }) : btn('Start engine', () => { e.start(); localStorage.setItem('kqe.autostart', '1'); renderTop(); }, { kind: 'primary' }));
    banner.replaceChildren(live ? h('div', { class: 'banner live' }, s.liveArmed ? `LIVE TRADING ARMED on ${s.env.toUpperCase()} — real orders can be sent. Absolute cap $${s.risk.maxOrderUsd}/order.` : 'Live mode selected but NOT armed — no orders will be sent.') : h('div', { class: 'banner' }, 'PAPER MODE — simulated fills against real order books. No real orders are sent. Research software, not financial advice.'));
  }
  function route() {
    const id = (location.hash || '#dashboard').slice(1);
    const entry = NAV.find((n) => n[0] === id) || NAV[0];
    currentId = entry[0];
    current = entry[3](A);
    main.replaceChildren(current.el);
    renderSide(); renderTop();
    window.scrollTo(0, 0);
  }
  let pending = false;
  engine.on('update', () => { if (pending) return; pending = true; setTimeout(() => { pending = false; try { current?.update?.(); renderTop(); } catch (er) { console.error(er); } }, 400); });
  engine.on('log', (l) => { if (l.level === 'error') toast(l.text, 'bad'); });

  app.replaceChildren(h('div', { class: 'shell' }, sideEl, h('div', null, topEl, banner, main)));
  window.addEventListener('hashchange', route);
  route();
  setInterval(() => renderTop(), 5000);
  if (localStorage.getItem('kqe.autostart') === '1') { engine.start(); renderTop(); }
  if (!localStorage.getItem('kqe.welcomed')) {
    localStorage.setItem('kqe.welcomed', '1');
    toast('Welcome. Open Settings → "Run connection test" first, then press Start engine. Everything starts in paper mode.', 'good');
  }
}
boot().catch((e) => { document.getElementById('app').innerHTML = `<div class="boot"><b>Failed to start:</b> ${String(e.message || e)}</div>`; console.error(e); });
