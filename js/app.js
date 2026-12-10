// app.js — boot, shell, router, mode switch (Demo / Paper / Live). Engine logic lives in engine.js; this file wires the UI.
import { Engine } from './engine.js';
import { loadSettings, saveSettings, hasSavedSettings } from './config.js';
import { createAccounts } from './accounts.js';
import { authScreen, logoSvg } from './authui.js';
import { downloadBlock } from './installui.js';
import { openWizard } from './connect.js';
import { installMirror } from './mirrorui.js';
import { installGoLive, liveBanner, openGoLive, rememberArm, setupStrip } from './golive.js';
import { Notifier } from './alerts.js';
import { guidePage } from './datapages.js';
import { researchPage } from './researchui.js';
import { openStore, MemStore } from './store.js';
import { createDemoWorld, mergeDemoSettings } from './demo.js';
import { DEFAULTS } from './config.js';
import { h, pill, btn, icon, toast, toggle, modal } from './ui.js';
import { fmtUsd, fmtDur } from './util.js';
import { isNativeApp, platformLabel, webAppTarget, webAppDownloadUrl } from './platform.js';
import { homePage, marketsPage, tradesPage, openCand, startStopBtn } from './pages.js';
import { maybeTour, startTour } from './tour.js';
import { strategiesPage, settingsPage, openCoach } from './pages2.js';
import { download, toCsv } from './ui.js';
import { flattenTrade } from './trades.js';
import { isDesktopHost, desktopSyncUrl } from './desktop.js';
import { linkAccountsToDesktop } from './desktoplink.js';
import { installFixIt, pageError, bootError } from './fixui.js';

const VERSION = '6.11.0';
const NAV = [
  ['home', 'home', 'Home', homePage], ['markets', 'markets', 'Markets', marketsPage], ['trades', 'trades', 'Trades', tradesPage],
  ['strategies', 'strategies', 'Bots', strategiesPage], ['research', 'chart', 'Learning', researchPage], ['settings', 'settings', 'Settings', settingsPage],
];
const EXTRA = [['guide', 'book', 'Guide', guidePage]]; // reachable from the side menu, not the phone tab bar
const ALIAS = { portfolio: 'trades', trade: 'trades', data: 'research', sources: 'research', learning: 'research', bots: 'strategies' };
const ALIAS_TAB = { data: 'sources', sources: 'sources', learning: 'learn' };
const LS = { theme: 'kqe.theme', mode: 'kqe.mode', welcomed: 'kqe.welcomed2', guest: 'kqe.guest' };
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

async function boot() {
  const app = document.getElementById('app');
  document.documentElement.dataset.theme = lsGet(LS.theme) || (matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark');

  // ---- who is using this device? an account (encrypted vault + its own data) or a guest (demo / paper only)
  // ask the browser to keep this site's storage (trades, history, learning) instead of clearing it when space runs low
  try { navigator.storage?.persist?.().catch(() => {}); } catch { /* unsupported */ }
  // Chromebook: ChromeOS sometimes opens the Linux app as penguin.linux.test, where Chrome switches off the encryption the account needs.
  // Say so right away (with a one-click fix) instead of failing later at "Create account".
  if (window.KQE_DESKTOP?.chromebook && window.isSecureContext === false) throw Object.assign(new Error('Secure storage needs HTTPS (GitHub Pages is) or localhost.'), { code: 'nocrypto' });
  const accounts = createAccounts();
  // desktop app: mirror the (encrypted) account to the program, so a phone signs in with the same email + password
  if (isDesktopHost()) linkAccountsToDesktop(accounts, { url: desktopSyncUrl() });
  let session = await accounts.restore(), fresh = false;
  let guest = !session && sessionStorage?.getItem(LS.guest) === '1';
  if (!session && !guest) {
    const r = await authScreen({ accounts, hasLegacy: !!lsGet('kqe.settings.v1') && !accounts.legacyAdopted() });
    if (r.session) { session = r.session; fresh = !!r.fresh; } else { guest = true; try { sessionStorage.setItem(LS.guest, '1'); } catch { /* ignore */ } }
  }
  const ns = session ? session.ns : accounts.legacyAdopted() ? 'guest' : '';
  const s = loadSettings(ns);
  const store = await openStore({ ns });
  const real = new Engine({ settings: s, store });
  await real.init();
  if (session) {
    try { const v = await accounts.readVault(session); if (v.keyId && v.pem) { await real.setSigner(v.keyId, v.pem); s.keyId = v.keyId; } } catch (e) { console.warn('vault key rejected', e); }
  }
  const notifier = new Notifier({ url: s.alerts?.webhookUrl || '', name: 'Kalshi Quant' });
  notifier.attach(real);
  const kAuto = 'kqe.autostart.' + (ns || 'main');
  const kAutoDemo = kAuto + '.demo';
  const kMode = LS.mode + '.' + (ns || 'main');
  // Demo engine: simulated exchange + feeds. Its trades, history, learning and settings are saved in their own per-account
  // storage (separate from paper/live), so a refresh picks up exactly where it left off.
  const demoNs = (ns || 'main') + '.demo';
  let demo = null;
  const makeDemo = async () => {
    const world = createDemoWorld({ now: () => Date.now(), seed: 'kqe-live-demo' });
    const ds = mergeDemoSettings(DEFAULTS, hasSavedSettings(demoNs) ? loadSettings(demoNs) : null);
    let dstore;
    try { dstore = await openStore({ ns: demoNs }); } catch { dstore = new MemStore(); }
    const d = new Engine({ settings: ds, store: dstore, fetchImpl: world.fetchImpl, now: () => Date.now(), demo: true });
    await d.init();
    return d;
  };
  const saveDemo = () => { if (demo) saveSettings(demo.s, demoNs); };

  const A = {
    real, s, store, tab: {}, mode: 'paper', engine: real, accounts, account: session, guest, ns, notifier, version: VERSION,
    save: () => { if (A.engine === real) saveSettings(s, ns); else if (A.engine === demo) saveDemo(); },
    tour: () => startTour(A), nav: (id) => { if ((location.hash || '#home').slice(1).split('/')[0] === id) route(); else location.hash = id; }, top: () => renderTop(), focus: null,
    coach: (q) => openCoach(A, typeof q === 'string' ? q : ''),
    coachDo: (g) => coachDo(g),
    start: () => { A.engine.start(); lsSet(A.mode === 'demo' ? kAutoDemo : kAuto, '1'); renderTop(); route(); },
    stop: () => { A.engine.stop(); lsSet(A.mode === 'demo' ? kAutoDemo : kAuto, ''); renderTop(); route(); },
    // one tap: (connect if live) → start the bot → auto-trade on → learn from settled markets right now. The Autopilot card shows each stage.
    autopilot: async () => {
      const e = A.engine, es = e.s;
      if (A.mode === 'live' && !es.liveArmed) return openGoLive(A);
      es.autoTrade = true; A.save();
      if (!e.running) A.start(); else { renderTop(); route(); }
      toast('Started: scanning, then learning from recently settled markets, then small bets.', 'good');
      e.runQuickLearn({ force: true }).catch(() => {});
    },
    setMode: async (m, quiet = false) => {
      if (m === A.mode && A.engine) return;
      A.engine.stop();
      if (m === 'demo') { demo = demo || await makeDemo(); A.engine = demo; }
      else { A.engine = real; s.mode = m === 'live' ? 'live' : 'paper'; if (m !== 'live') { s.liveArmed = false; rememberArm(ns, null); } saveSettings(s, ns); real.applySettings(); }
      A.mode = m; lsSet(kMode, m); bind(); route();
      if (!quiet) {
        if (m === 'live' && !s.liveArmed) openGoLive(A); // switching to Live walks you through whatever is left (key, test, arm)
        else toast(m === 'demo' ? 'Demo mode — simulated exchange, no account needed.' : m === 'live' ? 'Live mode.' : 'Paper mode — real market data, simulated fills.', 'good');
      }
    },
  };
  A.wasRunning = () => lsGet(A.mode === 'demo' ? kAutoDemo : kAuto) === '1';
  window.KQE = A;
  installFixIt(A);
  installGoLive(A);
  try { installMirror(A); } catch (er) { console.warn('mirror', er); }

  const topEl = h('header', { class: 'top' });
  const bannerEl = h('div');
  const main = h('main', { class: 'page' });
  const sideEl = h('nav', { class: 'side' });
  const tabEl = h('nav', { class: 'tabbar' });
  let current = null, currentId = null;

  function renderNav() {
    sideEl.replaceChildren(
      h('div', { class: 'brand' }, h('span', { class: 'logo', html: logoSvg }), h('div', null, 'Kalshi Quant', h('small', null, 'research & trading engine'))),
      ...NAV.map(([id, ic, label]) => h('a', { class: 'nav' + (id === currentId ? ' on' : ''), href: '#' + id }, icon(ic, 20), label)),
      h('div', { class: 'grow' }),
      !isNativeApp() && !window.KQE_DESKTOP && webAppTarget() ? h('a', { class: 'nav sub getapplink', href: webAppDownloadUrl(webAppTarget()), rel: 'noopener' }, icon('download', 20), 'Download app') : null,
      ...EXTRA.map(([id, ic, label]) => h('a', { class: 'nav sub' + (id === currentId ? ' on' : ''), href: '#' + id }, icon(ic, 20), label)),
      h('div', { class: 'acctchip' }, icon('user', 18), h('div', null, h('b', null, session ? session.email : 'Guest'), h('small', null, session ? 'Signed in · encrypted on this device' : 'Demo & paper only')), session ? btn('', () => { accounts.signOut(); location.reload(); }, { kind: 'sm ghost iconbtn', ico: 'logout', title: 'Sign out' }) : btn('Sign in', () => { try { sessionStorage.removeItem(LS.guest); } catch { /* ignore */ } location.reload(); }, { kind: 'sm' })),
      h('div', { class: 'modechip' }, h('div', { class: 'rowx' }, h('span', { class: 'dot ' + (A.engine.running ? 'on' : '') }), h('b', null, A.mode === 'demo' ? 'Demo' : A.mode === 'live' ? 'Live' : 'Paper'), h('span', { class: 'sp' }), btn('', () => { A.theme(); }, { kind: 'sm ghost iconbtn', ico: document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun', title: 'Toggle theme' }))),
      h('div', { class: 'sidefoot' }, h('span', { class: 'plat' }, `v${VERSION} · ${platformLabel()}`), 'Research software. Not financial advice. Trading can lose money; no profit is implied or promised.'));
    tabEl.replaceChildren(...NAV.map(([id, ic, label]) => h('a', { class: id === currentId ? 'on' : '', href: '#' + id }, icon(ic, 22), label)));
  }
  A.theme = () => { const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; document.documentElement.dataset.theme = t; lsSet(LS.theme, t); renderNav(); renderTop(); };

  function renderTop() {
    const e = A.engine, st = e.getState();
    const title = (NAV.find((n) => n[0] === currentId) || EXTRA.find((n) => n[0] === currentId) || NAV[0])[2];
    topEl.replaceChildren(
      h('h1', null, title),
      h('span', { class: 'meta' }, st.scan.lastFull ? `${st.scan.nMarkets} markets · scanned ${fmtDur(Date.now() - st.scan.lastFull)} ago${st.scan.busy ? ' · scanning…' : ''}` : (e.running ? 'scanning…' : '')),
      h('span', { class: 'sp' }),
      st.kill.on ? pill('KILL SWITCH', 'neg') : null, st.dayHalt.on ? pill('DAY HALT', 'warn') : null,
      h('div', { class: 'seg' }, [['demo', 'Demo'], ['paper', 'Paper'], ['live', 'Live']].map(([m, l]) => h('button', { type: 'button', class: A.mode === m ? 'on' : '', onClick: () => A.setMode(m) }, l))),
      e.running ? btn('Stop', () => A.stop(), { kind: 'sm startbtn', ico: 'stop' }) : btn('Start', () => A.start(), { kind: 'sm primary startbtn', ico: 'play' }));
    const live = A.mode === 'live';
    bannerEl.className = '';
    let strip = null; try { strip = setupStrip(A); } catch (er) { console.error(er); }
    bannerEl.replaceChildren(
      strip,
      A.mode === 'demo' ? h('div', { class: 'banner demo' }, icon('flask', 18), h('span', null, h('b', null, 'DEMO — '), 'simulated markets & fills. Not evidence of profitability.'))
        : live ? liveBanner(A)
          : h('div', { class: 'banner' }, icon('shield', 18), h('span', null, 'Paper mode — real market data, simulated fills. No real orders.')));
  }
  function route() {
    let [id, sub] = (location.hash || '#home').slice(1).split('/');
    if (ALIAS_TAB[id]) { A.focus = { tab: ALIAS_TAB[id] }; A.tab.research = ALIAS_TAB[id]; }
    id = ALIAS[id] || id;
    if (sub && id === 'settings') A.focus = { section: sub };
    const entry = NAV.find((n) => n[0] === id) || EXTRA.find((n) => n[0] === id) || NAV[0];
    currentId = entry[0];
    try { current = entry[3](A); main.replaceChildren(current.el); } catch (er) { console.error(er); current = null; main.replaceChildren(pageError(A, er)); }
    renderNav(); renderTop(); window.scrollTo(0, 0);
  }
  let pending = false;
  const onUpdate = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; try { const a = document.activeElement; if (!(a && main.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) current?.update?.(); renderTop(); } catch (er) { console.error(er); } }, 500); };
  const onLog = (l) => { if (l.level === 'error') toast(l.text, 'bad', new Error(l.text)); };
  const bound = new Set();
  function bind() { for (const e of [real, demo]) if (e && !bound.has(e)) { bound.add(e); e.on('update', () => { if (e === A.engine) onUpdate(); }); e.on('log', (l) => { if (e === A.engine) onLog(l); }); } }
  bind();

  const exportCsv = () => { const rows = A.engine.trades(); download(`kalshi-trades-${A.mode}.csv`, toCsv(rows.map(flattenTrade)), 'text/csv'); toast(`Exported ${rows.length} trades`, 'good'); };
  function coachDo(g) {
    const [kind, a, b] = String(g).split(':');
    const route2 = (id, tab) => { if (id === 'settings' && tab) A.focus = { section: tab }; if (id === 'strategies' && tab) { A.focus = { tab }; A.tab.strategies = tab; } if (id === 'trades' && tab) A.tab.trades = tab; if (id === 'research' && tab) { A.focus = { tab }; A.tab.research = tab; } A.nav(id); };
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
      case 'markets': case 'trades': case 'strategies': case 'research': return A.nav(g);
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
  // come back exactly as you left it: same mode (Demo / Paper / Live — Live is never re-armed), and running if it was running
  const lastMode = lsGet(kMode);
  if (lastMode === 'demo') { await A.setMode('demo', true); if (lsGet(kAutoDemo) === '1') A.start(); }
  else {
    if (real.s.mode === 'live' || lastMode === 'live') await A.setMode('live', true);
    if (lsGet(kAuto) === '1') { real.start(); renderTop(); }
  }
  // reconnect on every start: reload the saved key, test Kalshi, and re-arm live trading if it was armed when you left
  if (real.signer) A.reconnect({ quiet: true });
  // save everything the moment the page is hidden or closed (the periodic save runs every 20 s; this closes the gap)
  const flushAll = () => { for (const e of [real, demo]) if (e) e.persist(true).catch(() => {}); saveSettings(s, ns); saveDemo(); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(); });
  window.addEventListener('pagehide', flushAll);
  A.ready = true;

  const wKey = LS.welcomed + '.' + (ns || 'main');
  if (!lsGet(wKey)) welcome();
  else setTimeout(() => { if (!document.querySelector('.modalback, .modal, .wiz')) maybeTour(A); }, 900);
  function welcome() {
    const done = async (m) => { lsSet(wKey, '1'); wel.remove(); await A.setMode(m === 'connect' || m === 'live' ? 'paper' : m); if (m === 'demo') { A.engine.s.autoTrade = true; A.start(); } A.nav('home'); maybeTour(A, { onDone: () => { if (m !== 'connect') return A.nav('home'); if (guest) { A.focus = { section: 'account' }; A.nav('settings'); toast('Create an account first — it keeps your Kalshi key encrypted.', 'warn'); } else openWizard(A); } }); };
    const choice = (ic, title, text, go, rec) => h('button', { class: 'choice' + (rec ? ' rec' : ''), type: 'button', onClick: () => done(go) }, h('span', { class: 'ic' }, icon(ic, 24)), h('b', null, title), h('p', null, text), h('span', { class: 'go' }, rec ? 'Recommended' : 'Choose', icon('arrow', 18)));
    const wel = h('div', { class: 'welcome' }, h('div', { class: 'inner' },
      h('div', { class: 'rowx' }, h('span', { class: 'logo', html: logoSvg }), h('b', null, 'Kalshi Quant Engine')),
      h('h1', null, 'Find edges in prediction markets.', h('br'), 'Test everything risk-free first.'),
      h('p', { class: 'lead' }, session ? `Welcome${fresh ? '' : ' back'}, ${session.email.split('@')[0]}. Pick how you want to start — nothing real is ever traded until you say so.` : 'Scan Kalshi markets, price them with weather, rain, crypto and sports models, and see exactly what a strategy would do — with simulated money until you decide otherwise.'),
      h('div', { class: 'grid g3' },
        choice('flask', 'Try the demo', 'A simulated exchange runs right in your browser. No account, no keys, nothing to install.', 'demo', true),
        choice('markets', 'Paper trade real markets', 'Live Kalshi market data with simulated fills. No account needed.', 'paper'),
        choice('key', 'Connect my Kalshi account', 'A guided 2-minute setup. Start with Kalshi\'s practice money.', 'connect')),
      downloadBlock(),
      h('p', { class: 'muted', style: { fontSize: '12.5px' } }, 'Research software, not financial advice. Trading can lose money. No profitability is claimed or implied.')));
    document.body.append(wel);
  }
}
// installable web app: the service worker is only for the website (https); the Android app ships its files inside the app
function registerSW() {
  try {
    if (isNativeApp() || !('serviceWorker' in navigator) || location.protocol !== 'https:') return;
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker not registered', e));
  } catch { /* unsupported */ }
}
// Chrome's own install prompt: keep it so Settings can offer "Install on this device"
window.addEventListener?.('beforeinstallprompt', (e) => { e.preventDefault(); window.__kqeInstall = e; });
registerSW();
boot().catch((e) => { console.error(e); try { document.getElementById('app').replaceChildren(bootError(e)); } catch { document.getElementById('app').textContent = 'Failed to start: ' + String(e.message || e) + ' — reload the page.'; } });
