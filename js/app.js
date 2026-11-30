// app.js — boot, shell, router, mode switch (Demo / Paper / Live). Engine logic lives in engine.js; this file wires the UI.
import { Engine } from './engine.js';
import { loadSettings, saveSettings, loadStoredKey } from './config.js';
import { openStore, MemStore } from './store.js';
import { createDemoWorld, demoSettings } from './demo.js';
import { DEFAULTS } from './config.js';
import { h, pill, btn, icon, toast, toggle, modal } from './ui.js';
import { fmtUsd, fmtDur } from './util.js';
import { homePage, marketsPage, tradesPage, openCand, startStopBtn } from './pages.js';
import { strategiesPage, settingsPage, openCoach } from './pages2.js';
import { download, toCsv } from './ui.js';
import { flattenTrade } from './trades.js';

const NAV = [
  ['home', 'home', 'Home', homePage], ['markets', 'markets', 'Markets', marketsPage], ['trades', 'trades', 'Trades', tradesPage],
  ['strategies', 'strategies', 'Strategies', strategiesPage], ['settings', 'settings', 'Settings', settingsPage],
];
const ALIAS = { portfolio: 'trades', trade: 'trades' };
const LS = { theme: 'kqe.theme', mode: 'kqe.mode', welcomed: 'kqe.welcomed2' };
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

async function boot() {
  const app = document.getElementById('app');
  document.documentElement.dataset.theme = lsGet(LS.theme) || (matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark');

  const s = loadSettings();
  const store = await openStore();
  const real = new Engine({ settings: s, store });
  await real.init();
  if (s.rememberKey && s.keyId) { try { await real.setSigner(s.keyId, loadStoredKey()); } catch (e) { console.warn('stored key rejected', e); } }

  // Demo engine: simulated exchange + feeds, in-memory store, never persisted.
  let demo = null;
  const makeDemo = async () => {
    const world = createDemoWorld({ now: () => Date.now(), seed: 'kqe-live-demo' });
    const d = new Engine({ settings: demoSettings(DEFAULTS), store: new MemStore(), fetchImpl: world.fetchImpl, now: () => Date.now(), demo: true });
    await d.init();
    return d;
  };

  const A = {
    real, s, store, tab: {}, mode: 'paper', engine: real,
    save: () => { if (A.engine === real) saveSettings(s); },
    nav: (id) => { if ((location.hash || '#home').slice(1) === id) route(); else location.hash = id; }, top: () => renderTop(), focus: null,
    coach: (q) => openCoach(A, typeof q === 'string' ? q : ''),
    coachDo: (g) => coachDo(g),
    start: () => { A.engine.start(); lsSet('kqe.autostart', A.mode === 'demo' ? '' : '1'); renderTop(); route(); },
    stop: () => { A.engine.stop(); lsSet('kqe.autostart', ''); renderTop(); route(); },
    setMode: async (m) => {
      if (m === A.mode && A.engine) return;
      A.engine.stop();
      if (m === 'demo') { demo = demo || await makeDemo(); A.engine = demo; }
      else { A.engine = real; s.mode = m === 'live' ? 'live' : 'paper'; if (m !== 'live') s.liveArmed = false; saveSettings(s); real.applySettings(); }
      A.mode = m; lsSet(LS.mode, m); bind(); route(); toast(m === 'demo' ? 'Demo mode — simulated exchange, no account needed.' : m === 'live' ? 'Live mode selected. Nothing is sent until you arm it in Trade.' : 'Paper mode — real market data, simulated fills.', m === 'live' ? 'bad' : 'good');
    },
  };
  window.KQE = A;

  const topEl = h('header', { class: 'top' });
  const bannerEl = h('div');
  const main = h('main', { class: 'page' });
  const sideEl = h('nav', { class: 'side' });
  const tabEl = h('nav', { class: 'tabbar' });
  let current = null, currentId = null;

  const logoSvg = '<svg viewBox="0 0 32 32" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22l7-8 5 4 10-12"/></svg>';
  function renderNav() {
    sideEl.replaceChildren(
      h('div', { class: 'brand' }, h('span', { class: 'logo', html: logoSvg }), h('div', null, 'Kalshi Quant', h('small', null, 'research & trading engine'))),
      ...NAV.map(([id, ic, label]) => h('a', { class: 'nav' + (id === currentId ? ' on' : ''), href: '#' + id }, icon(ic, 20), label)),
      h('div', { class: 'grow' }),
      h('div', { class: 'modechip' }, h('div', { class: 'rowx' }, h('span', { class: 'dot ' + (A.engine.running ? 'on' : '') }), h('b', null, A.mode === 'demo' ? 'Demo' : A.mode === 'live' ? 'Live' : 'Paper'), h('span', { class: 'sp' }), btn('', () => { A.theme(); }, { kind: 'sm ghost iconbtn', ico: document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun', title: 'Toggle theme' }))),
      h('div', { class: 'sidefoot' }, 'Research software. Not financial advice. Trading can lose money; no profit is implied or promised.'));
    tabEl.replaceChildren(...NAV.map(([id, ic, label]) => h('a', { class: id === currentId ? 'on' : '', href: '#' + id }, icon(ic, 22), label)));
  }
  A.theme = () => { const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; document.documentElement.dataset.theme = t; lsSet(LS.theme, t); renderNav(); renderTop(); };

  function renderTop() {
    const e = A.engine, st = e.getState();
    const title = (NAV.find((n) => n[0] === currentId) || NAV[0])[2];
    topEl.replaceChildren(
      h('h1', null, title),
      h('span', { class: 'meta' }, st.scan.lastFull ? `${st.scan.nMarkets} markets · scanned ${fmtDur(Date.now() - st.scan.lastFull)} ago${st.scan.busy ? ' · scanning…' : ''}` : (e.running ? 'scanning…' : '')),
      h('span', { class: 'sp' }),
      st.kill.on ? pill('KILL SWITCH', 'neg') : null, st.dayHalt.on ? pill('DAY HALT', 'warn') : null,
      h('div', { class: 'seg' }, [['demo', 'Demo'], ['paper', 'Paper'], ['live', 'Live']].map(([m, l]) => h('button', { type: 'button', class: A.mode === m ? 'on' : '', onClick: () => A.setMode(m) }, l))),
      e.running ? btn('Stop', () => A.stop(), { kind: 'sm startbtn', ico: 'stop' }) : btn('Start', () => A.start(), { kind: 'sm primary startbtn', ico: 'play' }));
    const live = A.mode === 'live', sx = e.s;
    bannerEl.className = '';
    bannerEl.replaceChildren(
      A.mode === 'demo' ? h('div', { class: 'banner demo' }, icon('flask', 18), h('span', null, h('b', null, 'DEMO — '), 'simulated markets & fills. Not evidence of profitability.'))
        : live ? h('div', { class: 'banner live' }, icon('warn', 18), h('span', null, sx.liveArmed ? `LIVE ARMED on ${sx.env.toUpperCase()} — real orders can be sent (cap $${sx.risk.maxOrderUsd}/order).` : 'Live selected, NOT armed — no orders will be sent. Arm in Trade.'))
          : h('div', { class: 'banner' }, icon('shield', 18), h('span', null, 'Paper mode — real market data, simulated fills. No real orders.')));
  }
  function route() {
    let id = (location.hash || '#home').slice(1);
    id = ALIAS[id] || id;
    const entry = NAV.find((n) => n[0] === id) || NAV[0];
    currentId = entry[0];
    try { current = entry[3](A); main.replaceChildren(current.el); } catch (er) { console.error(er); current = null; main.replaceChildren(h('div', { class: 'note bad' }, 'This page failed to render: ' + (er.message || er))); }
    renderNav(); renderTop(); window.scrollTo(0, 0);
  }
  let pending = false;
  const onUpdate = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; try { const a = document.activeElement; if (!(a && main.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) current?.update?.(); renderTop(); } catch (er) { console.error(er); } }, 500); };
  const onLog = (l) => { if (l.level === 'error') toast(l.text, 'bad'); };
  const bound = new Set();
  function bind() { for (const e of [real, demo]) if (e && !bound.has(e)) { bound.add(e); e.on('update', () => { if (e === A.engine) onUpdate(); }); e.on('log', (l) => { if (e === A.engine) onLog(l); }); } }
  bind();

  const exportCsv = () => { const rows = A.engine.trades(); download(`kalshi-trades-${A.mode}.csv`, toCsv(rows.map(flattenTrade)), 'text/csv'); toast(`Exported ${rows.length} trades`, 'good'); };
  function coachDo(g) {
    const [kind, a, b] = String(g).split(':');
    const route2 = (id, tab) => { if (id === 'settings' && tab) A.focus = { section: tab }; if (id === 'strategies' && tab) { A.focus = { tab }; A.tab.strategies = tab; } if (id === 'trades' && tab) A.tab.trades = tab; A.nav(id); };
    if (kind === 'route') return route2(a, b);
    if (kind === 'action') {
      if (a === 'export-csv') return exportCsv();
      if (a === 'export-json') { const rows = A.engine.trades(); return download(`kalshi-trades-${A.mode}.json`, JSON.stringify(rows, null, 2), 'application/json'); }
      if (a === 'demo') return A.setMode('demo').then(() => A.start());
      if (a === 'paper') return A.setMode('paper');
      if (a === 'theme') return A.theme();
      if (a === 'why') { openCoach(A); return A._coachWhy?.(); }
    }
    switch (g) {
      case 'start': return A.start();
      case 'autotrade': A.engine.s.autoTrade = true; A.save(); renderTop(); return route();
      case 'markets': case 'trades': case 'strategies': return A.nav(g);
      case 'connect': return route2('settings', 'account');
      case 'controls': return route2('trades', 'controls');
      case 'paper': return A.setMode('paper');
      case 'why': openCoach(A); return A._coachWhy?.();
      default: return undefined;
    }
  }
  const fab = h('button', { class: 'coachfab', type: 'button', onClick: () => A.coach(), 'aria-label': 'Open the coach' }, icon('coach', 20), 'Coach');
  app.replaceChildren(h('div', { class: 'shell' }, sideEl, h('div', { class: 'col' }, topEl, bannerEl, main)), tabEl, fab);
  window.addEventListener('hashchange', route);
  route();
  setInterval(() => renderTop(), 5000);
  if (lsGet('kqe.autostart') === '1') { real.start(); renderTop(); }

  if (!lsGet(LS.welcomed)) welcome();
  function welcome() {
    const done = async (m) => { lsSet(LS.welcomed, '1'); wel.remove(); await A.setMode(m === 'connect' || m === 'live' ? 'paper' : m); if (m === 'demo') { A.engine.s.autoTrade = true; A.start(); } if (m === 'connect') { A.focus = { section: 'account' }; A.nav('settings'); } else if (m !== 'demo') A.nav('home'); };
    const choice = (ic, title, text, go, rec) => h('button', { class: 'choice' + (rec ? ' rec' : ''), type: 'button', onClick: () => done(go) }, h('span', { class: 'ic' }, icon(ic, 24)), h('b', null, title), h('p', null, text), h('span', { class: 'go' }, rec ? 'Recommended' : 'Choose', icon('arrow', 18)));
    const wel = h('div', { class: 'welcome' }, h('div', { class: 'inner' },
      h('div', { class: 'rowx' }, h('span', { class: 'logo', html: logoSvg }), h('b', null, 'Kalshi Quant Engine')),
      h('h1', null, 'Find edges in prediction markets.', h('br'), 'Test everything risk-free first.'),
      h('p', { class: 'lead' }, 'Scan Kalshi markets, price them with weather, crypto and sports models, and see exactly what a strategy would do — with simulated money until you decide otherwise.'),
      h('div', { class: 'grid g3' },
        choice('flask', 'Try the demo', 'A simulated exchange runs right in your browser. No account, no keys, nothing to install.', 'demo', true),
        choice('markets', 'Paper trade real markets', 'Live Kalshi market data with simulated fills. No account needed.', 'paper'),
        choice('key', 'Connect my Kalshi account', 'Add an API key to see your balance and, when you choose, trade live.', 'connect')),
      h('p', { class: 'muted', style: { fontSize: '12.5px' } }, 'Research software, not financial advice. Trading can lose money. No profitability is claimed or implied.')));
    document.body.append(wel);
  }
}
boot().catch((e) => { document.getElementById('app').innerHTML = `<div class="boot"><b>Failed to start:</b>&nbsp;${String(e.message || e)}</div>`; console.error(e); });
