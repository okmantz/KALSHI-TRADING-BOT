// golive.js — the "make it just work" layer.
//   • one guided checklist from "signed out" to "trading real money", each step with its own fix button (openGoLive)
//   • arming is remembered per account and restored after a refresh / app restart (re-armed only after Kalshi answers)
//   • reconnect(): reloads the key from the encrypted vault, re-tests Kalshi, re-arms, keeps the bot running — run on start,
//     when the app comes back to the foreground, when the phone goes back online, and from every "Test connection" button
import { h, btn, note, icon, toast, modal } from './ui.js';
import { openWizard } from './connect.js';
import { isBrowserPage, isNativeApp, appDownloadUrl, webAppTarget, webAppDownloadUrl } from './platform.js';
import { fmtUsd } from './util.js';
import { isDesktopHost, isDesktopLocal, createLease, LeaseError } from './desktop.js';

const ARM_KEY = (ns) => `kqe.armed.${ns || 'main'}`;
/** the saved arming record for an account: { env, at, tradeNow } or null */
export function savedArm(ns, storage = globalThis.localStorage) {
  try { const v = JSON.parse(storage?.getItem(ARM_KEY(ns)) || 'null'); return v && typeof v === 'object' && v.env ? v : null; } catch { return null; }
}
export function rememberArm(ns, v, storage = globalThis.localStorage) {
  try { if (v) storage.setItem(ARM_KEY(ns), JSON.stringify(v)); else storage.removeItem(ARM_KEY(ns)); } catch { /* storage unavailable */ }
}

/** what a failed connection test means, in plain words */
export function explainConn(err, publicOk) {
  const msg = String(err?.message || err || '');
  const net = !(err?.status > 0) && /fetch|network|load failed|cors|no answer|abort|timed out/i.test(msg);
  if (err?.status === 401 || err?.status === 403 || /signature|INCORRECT|unauthor/i.test(msg)) return { state: 'badkey', text: 'Kalshi rejected your key. Re-enter it (Key ID and private key must be from the same key, and from the account type you picked).' };
  if (net && isDesktopHost() && /desktop program/i.test(msg)) return { state: 'offline', text: isDesktopLocal() ? 'The Kalshi Quant program on this computer is not answering. Start it again, then tap Test connection.' : 'This phone cannot reach your computer. Check the computer is on with Kalshi Quant running, and that you are on the same Wi-Fi (or Tailscale is on).' };
  if (net && publicOk && isBrowserPage() && !isDesktopHost()) return { state: 'blocked', text: 'This web browser blocks signed Kalshi requests. Use the Android app (or a relay) for your balance and live orders.' };
  if (net) return { state: 'offline', text: 'Could not reach Kalshi. Check the internet connection and tap Test connection.' };
  return { state: 'error', text: msg.slice(0, 180) || 'The connection test failed. Tap Test connection to try again.' };
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer after ${ms / 1000}s`)), ms))]);

/**
 * Wire the go-live layer into the app object. Call once after A is built.
 * Adds A.conn, A.reconnect(), A.goLive(), A.armNow(), A.disarmNow().
 */
export function installGoLive(A) {
  const real = A.real;
  A.conn = { state: real.signer ? 'unknown' : 'nokey', at: 0, balance: null, text: '' };
  let busy = null;

  // every arm / disarm (from any screen) is remembered for this account
  const origArm = real.armLive.bind(real), origDisarm = real.disarm.bind(real);
  // desktop app: only ONE device (the computer or a phone connected to it) may trade live, or the same bet could be placed twice
  const lease = isDesktopHost() ? createLease() : null;
  A.lease = lease;
  let leaseForce = false, leaseTimer = null;
  const stopBeat = () => { clearInterval(leaseTimer); leaseTimer = null; };
  const startBeat = () => {
    stopBeat();
    leaseTimer = setInterval(async () => {
      if (!(A.mode === 'live' && real.s.liveArmed)) { stopBeat(); return; }
      const r = await lease.beat(real.s.env);
      if (r !== true) { // another device took over
        origDisarm(); rememberArm(A.ns, null); stopBeat();
        A.fix?.(new LeaseError(`Live trading moved to ${r.label || 'another device'}. This device stopped sending live orders so nothing is placed twice.`, r));
        real.emit('update'); A.top?.();
      }
    }, 15_000);
  };
  real.armLive = async (...a) => {
    if (lease) { const f = leaseForce; leaseForce = false; await lease.claim(real.s.env, { force: f }); }
    let b;
    try { b = await origArm(...a); } catch (e) { if (lease) lease.release(); throw e; }
    if (lease) startBeat();
    if (A.account) rememberArm(A.ns, { env: real.s.env, at: Date.now(), tradeNow: real.s.edge.requireGate === false });
    A.conn = { ...A.conn, state: 'ok', at: Date.now(), balance: b?.cash ?? A.conn.balance, text: '' };
    return b;
  };
  real.disarm = (...a) => { origDisarm(...a); rememberArm(A.ns, null); if (lease) { stopBeat(); lease.release(); } };
  A._forceLease = () => { leaseForce = true; };

  /** reload the key, test Kalshi, re-arm if it was armed. Never throws. Returns A.conn. */
  A.reconnect = (opts = {}) => (busy ||= doReconnect(opts).finally(() => { busy = null; }));
  async function doReconnect({ quiet = false } = {}) {
    A.conn = { ...A.conn, state: 'checking' }; A.top?.();
    try {
      if (A.account) {
        try { const v = await A.accounts.readVault(A.account); if (v.keyId && v.pem && (!real.signer || real.s.keyId !== v.keyId)) { await real.setSigner(v.keyId, v.pem); real.s.keyId = v.keyId; } } catch (e) { console.warn('vault', e); }
      }
      real.applySettings(); // fresh client (new connections, current host / relay)
      if (!real.signer) { A.conn = { state: 'nokey', at: Date.now(), balance: null, text: 'No Kalshi key yet.' }; return A.conn; }
      let publicOk = false;
      try { await withTimeout(real.client.get('/markets', { limit: 1, status: 'open' }), 12000, 'Kalshi'); publicOk = true; } catch { /* reported below */ }
      try {
        const b = await withTimeout(real.client.balance(), 12000, 'Kalshi balance');
        const cash = Number(b.balance_dollars ?? (b.balance || 0) / 100);
        A.conn = { state: 'ok', at: Date.now(), balance: cash, text: '' };
        setTimeout(() => { if (real.deepDue?.()) real.runDeepScan(); }, 1500); // first connection: study Kalshi's settled history (public data, a few minutes)
      } catch (e) {
        A.conn = { ...explainConn(e, publicOk), at: Date.now(), balance: null };
        if (!quiet) toast(A.conn.text, 'bad', e);
        return A.conn;
      }
      // put back exactly what was on before: live mode, armed, auto-trade, running
      const arm = A.account ? savedArm(A.ns) : null;
      if (arm && arm.env === real.s.env && !real.s.liveArmed) {
        if (A.mode !== 'live') await A.setMode('live', true);
        try { await real.armLive(); if (!quiet) toast(`Reconnected and re-armed · ${fmtUsd(A.conn.balance)}`, 'good'); }
        catch (e) {
          if (e instanceof LeaseError) { rememberArm(A.ns, null); A.conn = { ...A.conn, state: 'ok' }; toast(`Connected. Live trading is running on ${e.lease?.label || 'another device'}, so it was not re-armed here.`, 'warn'); }
          else { A.conn = { ...A.conn, state: 'error', text: 'Connected, but could not re-arm: ' + (e.message || e) }; if (!quiet) toast(A.conn.text, 'bad', e); }
        }
      } else if (!quiet) toast(`Kalshi connected · balance ${fmtUsd(A.conn.balance)}`, 'good');
      if (A.wasRunning?.() && !A.engine.running) A.start();
      return A.conn;
    } finally { real.emit('update'); A.top?.(); }
  }

  /** everything needed to trade real money, in order. Each item: { id, ok, title, text, action?, label? } */
  A.readiness = () => {
    const s = real.s, browserBlocked = isBrowserPage() && !s.proxy && !isDesktopHost();
    const items = [];
    items.push({ id: 'account', ok: !!A.account, title: A.account ? `Signed in as ${A.account.email}` : 'Create your account', text: A.account ? 'Your key, settings and arming are saved to this account on this device.' : 'An account keeps your Kalshi key (encrypted), settings and arming between visits. Guests lose them on refresh.', label: 'Create account', action: () => { try { sessionStorage.removeItem('kqe.guest'); } catch { /* ignore */ } location.reload(); } });
    items.push({ id: 'app', ok: !browserBlocked, title: isNativeApp() ? 'Android app — direct connection' : isDesktopHost() ? (isDesktopLocal() ? 'Desktop app — direct connection' : 'Connected through your desktop app') : browserBlocked ? 'Get the web app or the Android app' : 'Relay set up', text: browserBlocked ? 'Web browsers cannot send orders to Kalshi. The web app on your computer (Windows, Mac, Linux) or the Android app can — start it, sign in, and connect the same key.' : isDesktopHost() ? 'Orders go through the Kalshi Quant program on your computer. Nothing else to set up.' : 'Signed requests reach Kalshi from here.', label: 'Download app', href: webAppTarget() ? webAppDownloadUrl(webAppTarget()) : appDownloadUrl() });
    items.push({ id: 'key', ok: !!real.signer, title: real.signer ? `Kalshi key connected (${s.env === 'demo' ? 'practice' : 'real money'})` : 'Connect your Kalshi key', text: real.signer ? `Key ${String(s.keyId || '').slice(0, 8)}…` : 'A 2-minute guided setup: create an API key on Kalshi, paste it here.', label: real.signer ? 'Change key' : 'Connect', action: () => openWizard(A, { onDone: () => A.reconnect({ quiet: true }) }) });
    const c = A.conn;
    items.push({ id: 'conn', ok: c.state === 'ok', title: c.state === 'ok' ? `Kalshi answered · balance ${fmtUsd(c.balance)}` : c.state === 'checking' ? 'Testing the connection…' : 'Test the connection', text: c.state === 'ok' ? `Checked ${new Date(c.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : c.text || 'Reads your real balance to prove the key works.', label: 'Test connection', action: () => A.reconnect() });
    const armed = A.mode === 'live' && s.liveArmed;
    items.push({ id: 'arm', ok: armed, title: armed ? `Live trading armed on ${s.env === 'demo' ? 'practice money' : 'real money'}` : 'Arm live trading', text: armed ? (s.edge.requireGate === false ? 'Trading now with every strategy (small bets while unproven).' : 'Real orders only for strategies that passed the proving gate; the rest paper-trade until they do.') : 'One tap below: switches to Live, arms, turns on auto-trade and starts the bot.', label: 'Arm now', action: () => openGoLive(A) });
    items.push({ id: 'run', ok: A.engine.running && s.autoTrade, title: A.engine.running && s.autoTrade ? 'Bot running with auto-trade on' : 'Start the bot', text: A.engine.running && s.autoTrade ? 'It scans every few seconds and places orders when a bet passes every rule.' : 'Auto-trade lets it place orders by itself.', label: 'Start', action: () => { real.s.autoTrade = true; A.save(); A.start(); } });
    return items;
  };

  /** one tap: live mode + arm + auto-trade + start */
  A.armNow = async ({ tradeNow = true, force = false } = {}) => {
    if (!real.signer) throw new Error('Connect your Kalshi key first.');
    if (A.mode !== 'live') await A.setMode('live', true);
    real.s.edge.requireGate = !tradeNow;
    real.s.autoTrade = true;
    A.save(); real.applySettings();
    if (real.risk.kill.on) throw new Error(`The kill switch is on (${real.risk.kill.reason}). Reset it on Trades → Live & risk controls first.`);
    if (force) A._forceLease();
    const b = await real.armLive();
    A.conn = { state: 'ok', at: Date.now(), balance: b.cash, text: '' };
    if (!A.engine.running) A.start(); else { A.top?.(); }
    real.runQuickLearn({}).catch(() => {}); // learn right away; trading does not wait for it (small exploration bets start on the first scan)
    return b;
  };
  A.disarmNow = () => { real.disarm(); A.top?.(); };

  // come back to life on our own: app returns to the foreground, phone gets signal back
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 20_000 && real.signer) A.reconnect({ quiet: true });
  });
  window.addEventListener('online', () => { if (real.signer) A.reconnect({ quiet: true }); });
  return A;
}

/** the checklist sheet: every step to trade real money, each with its own button */
export function openGoLive(A) {
  const real = A.real;
  const body = h('div', { class: 'golive' });
  const ui = { tradeNow: real.s.edge.requireGate === false || !real.s.liveArmed, ack: false, err: '' };
  let close = () => {};
  const paint = () => {
    const items = A.readiness();
    const first = items.findIndex((x) => !x.ok);
    const blockers = items.slice(0, 4).filter((x) => !x.ok);
    const s = real.s, armed = A.mode === 'live' && s.liveArmed;
    const bal = A.conn.state === 'ok' ? A.conn.balance : null;
    go.disabled = !ui.ack;
    body.replaceChildren(
      h('p', { class: 'muted' }, armed ? 'Everything is on. The bot trades by itself whenever a bet passes every rule.' : 'Work down the list. Each step has its own button — nothing to look for.'),
      h('ol', { class: 'checklist' }, items.map((x, i) => h('li', { class: x.ok ? 'ok' : i === first ? 'next' : '' },
        h('span', { class: 'ck' }, x.ok ? icon('check', 16) : String(i + 1)),
        h('div', { class: 'tx' }, h('b', null, x.title), h('small', null, x.text)),
        x.ok && x.id !== 'conn' && x.id !== 'key' ? null
          : x.href ? h('a', { class: 'btn sm' + (i === first ? ' primary' : ''), href: x.href, target: '_blank', rel: 'noopener' }, x.label)
            : x.id === 'arm' || x.id === 'run' ? null
              : btn(x.label, async () => { await x.action(); paint(); }, { kind: 'sm' + (i === first ? ' primary' : '') })))),
      armed
        ? h('div', { class: 'stack' }, note(`Live on ${s.env === 'demo' ? 'practice money' : 'real money'}${bal !== null ? ` · ${fmtUsd(bal)} in the account` : ''}. Max ${fmtUsd(s.risk.maxOrderUsd, 0)} per order; the daily-loss stop and kill switch stay on.`, 'good'),
          h('div', { class: 'rowx' }, btn('Test connection', async () => { await A.reconnect(); paint(); }, { ico: 'refresh' }), h('span', { class: 'sp' }), btn('Disarm', () => { A.disarmNow(); paint(); toast('Disarmed — no real orders will be sent', 'good'); }, { kind: 'ghost' })))
        : blockers.length
          ? note(`Finish step ${items.indexOf(blockers[0]) + 1} first: ${blockers[0].title.toLowerCase()}.`, 'warn')
          : h('div', { class: 'stack armbox' },
            h('div', { class: 'eyebrow' }, 'How should it start?'),
            h('div', { class: 'grid g2' },
              opt('bolt', `Trade now${bal !== null ? ` with ${fmtUsd(bal)}` : ''}`, 'Every strategy can place real orders right away. Unproven ones bet small; sizes grow only with results.', ui.tradeNow, () => { ui.tradeNow = true; paint(); }, 'Fastest'),
              opt('shield', 'Prove it first', 'Strategies paper-trade at real prices and get real money only after beating the market with statistical significance. Can take weeks.', !ui.tradeNow, () => { ui.tradeNow = false; paint(); })),
            h('label', { class: 'chk' }, h('input', { type: 'checkbox', checked: ui.ack, onChange: (ev) => { ui.ack = ev.target.checked; go.disabled = !ui.ack; } }),
              `I understand these models are unproven, ${s.env === 'demo' ? 'practice' : 'real'} money can be lost, and no profit is guaranteed.`),
            ui.err ? note(ui.err, 'bad') : null,
            go),
    );
  };
  const go = btn('Start live trading', async () => {
    go.disabled = true; ui.err = '';
    const label = go.lastChild; label.textContent = 'Arming…';
    try { const b = await A.armNow({ tradeNow: ui.tradeNow }); toast(`Live and trading · ${fmtUsd(b.cash)} available`, 'good'); }
    catch (e) { ui.err = e.message || String(e); if (e instanceof LeaseError || /kill switch|Kalshi|key|clock|network/i.test(ui.err)) A.fix?.(e); }
    label.textContent = 'Start live trading'; go.disabled = !ui.ack; paint();
  }, { kind: 'primary big', ico: 'bolt', disabled: true });
  const opt = (ic, title, text, on, fn, tag) => h('button', { type: 'button', class: 'optcard' + (on ? ' on' : ''), onClick: fn }, h('span', { class: 'ic' }, icon(ic, 22)), h('b', null, title, tag ? h('em', null, tag) : null), h('small', null, text), on ? h('span', { class: 'tick' }, icon('check', 16)) : null);
  paint();
  close = modal('Go live', body, null, { wide: true });
  if (real.signer && A.conn.state !== 'ok' && A.conn.state !== 'checking') A.reconnect({ quiet: true }).then(() => { if (body.isConnected) paint(); });
  return close;
}

/** compact status used on Home: one line per step, tap to fix */
export function readinessCard(A, { onChange } = {}) {
  const items = A.readiness();
  const done = items.filter((x) => x.ok).length;
  const all = done === items.length;
  return h('section', { class: 'card ready' + (all ? ' allok' : '') },
    h('header', null, h('div', null, h('h3', null, all ? 'Live trading is on' : 'Get live trading working'), h('p', { class: 'sub' }, all ? `All ${items.length} checks pass.` : `${done} of ${items.length} done — tap the next step.`)),
      h('div', { class: 'actions' }, btn(all ? 'Details' : 'Continue', () => openGoLive(A), { kind: 'sm' + (all ? '' : ' primary'), ico: all ? 'shield' : 'arrow' }))),
    all ? null : h('div', { class: 'body' }, h('div', { class: 'progress' }, h('i', { style: { width: Math.round((done / items.length) * 100) + '%' } })),
      h('div', { class: 'readylist' }, items.map((x) => h('button', { type: 'button', class: x.ok ? 'ok' : '', onClick: () => { if (x.href && !x.ok) window.open(x.href, '_blank', 'noopener'); else openGoLive(A); onChange?.(); } }, h('span', { class: 'ck' }, icon(x.ok ? 'check' : 'arrow', 14)), x.title)))));
}

/** banner line shown under the top bar in Live mode */
export function liveBanner(A) {
  const s = A.real.s, c = A.conn;
  const fix = (label, fn, kind = 'sm primary') => btn(label, fn, { kind });
  if (!A.real.signer) return h('div', { class: 'banner live act' }, icon('key', 18), h('span', null, h('b', null, 'Live — no Kalshi key. '), 'Connect it to trade.'), fix('Connect', () => openGoLive(A)));
  if (c.state === 'checking') return h('div', { class: 'banner live' }, h('span', { class: 'spin' }), h('span', null, 'Checking your Kalshi connection…'));
  if (['offline', 'blocked', 'badkey', 'error'].includes(c.state)) return h('div', { class: 'banner live act bad' }, icon('warn', 18), h('span', null, h('b', null, 'Kalshi not reachable. '), c.text), fix('Test connection', () => A.reconnect()));
  if (!s.liveArmed) return h('button', { type: 'button', class: 'banner live act', onClick: () => openGoLive(A) }, icon('warn', 18), h('span', null, h('b', null, 'Live, not armed — '), 'no orders will be sent.'), h('span', { class: 'btn sm primary' }, 'Arm now', icon('arrow', 16)));
  return h('div', { class: 'banner live armed' }, h('span', { class: 'livedot' }), h('span', null, h('b', null, `LIVE · ${s.env === 'demo' ? 'practice' : 'real money'}`), c.balance !== null && c.balance !== undefined ? ` · ${fmtUsd(c.balance)}` : '', ` · max ${fmtUsd(s.risk.maxOrderUsd, 0)}/order`, A.engine.running && s.autoTrade ? ' · trading' : ' · bot stopped'),
    h('span', { class: 'sp' }), btn('', () => A.reconnect(), { kind: 'sm ghost iconbtn', ico: 'refresh', title: 'Test connection' }), btn('', () => openGoLive(A), { kind: 'sm ghost iconbtn', ico: 'shield', title: 'Live settings' }));
}

/**
 * The setup guide that follows you on EVERY page until live trading works: "Step 3 of 6 — Connect your Kalshi key  [Connect →]".
 * One button, always the next thing to do, so nobody has to hunt through Settings. Hidden in Demo mode (nothing to set up there) and once
 * every step passes; "Hide" hides it until the app is reopened.
 */
export function setupStrip(A, storage = globalThis.sessionStorage) {
  if (A.mode === 'demo') return null;
  try { if (storage?.getItem('kqe.setupstrip.hidden') === '1') return null; } catch { /* storage blocked */ }
  const items = A.readiness();
  const i = items.findIndex((x) => !x.ok);
  if (i < 0) return null;
  const x = items[i];
  // paper mode needs only the first 4 steps to be useful; the last two (arm, run) are the live part
  if (A.mode === 'paper' && i >= 4) return null;
  // in Live mode the live banner right below already carries the fix for a missing key, a failed connection and arming — no double button
  if (A.mode === 'live' && ['key', 'conn', 'arm'].includes(x.id)) return null;
  const go = () => { if (x.href) window.open(x.href, '_blank', 'noopener'); else if (x.id === 'arm' || x.id === 'run') openGoLive(A); else Promise.resolve(x.action?.()).finally(() => A.top?.()); };
  const hide = (ev) => { ev.stopPropagation(); try { storage.setItem('kqe.setupstrip.hidden', '1'); } catch { /* ignore */ } A.top?.(); };
  return h('div', { class: 'setupstrip' },
    h('div', { class: 'dots', 'aria-hidden': 'true' }, items.map((y, j) => h('i', { class: y.ok ? 'ok' : j === i ? 'now' : '' }))),
    h('span', { class: 'tx' }, h('b', null, `Setup · step ${i + 1} of ${items.length}: `), x.title, h('small', null, x.text)),
    btn(x.label || 'Continue', go, { kind: 'sm primary', ico: 'arrow' }),
    btn('All steps', () => openGoLive(A), { kind: 'sm ghost' }),
    h('button', { type: 'button', class: 'linkbtn', onClick: hide, title: 'Hide until the app is reopened' }, 'Hide'));
}
