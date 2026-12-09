// fixui.js — the "How to fix" sheet. Every error message in the app gets a button that opens it: what happened, why, numbered
// steps, and buttons that take you straight to the place that fixes it. Also catches any unexpected error anywhere in the app.
import { h, btn, icon, toast, modal } from './ui.js';
import { diagnose, fixContext, isNoise } from './fixit.js';
import { openGoLive } from './golive.js';
import { openWizard } from './connect.js';
import { appDownloadUrl, repoSlug, webAppTarget, webAppDownloadUrl, webAppReleaseUrl } from './platform.js';
import { desktopUrl } from './desktop.js';

export const desktopDownloadUrl = (loc) => `https://github.com/${repoSlug(loc)}/releases/tag/desktop-app`;

function run(A, go, close) {
  const g = String(go || '');
  close?.();
  if (g === 'reload') return location.reload();
  if (g === 'reconnect') return A.reconnect?.();
  if (g === 'golive') return openGoLive(A);
  if (g === 'wizard') return openWizard(A, { onDone: () => A.reconnect?.({ quiet: true }) });
  if (g === 'action:takeover') return A.armNow?.({ tradeNow: A.real?.s?.edge?.requireGate === false, force: true }).then((b) => toast(`You took over live trading here${b?.cash !== undefined ? '' : ''}.`, 'good')).catch((e) => showFix(A, e));
  if (g === 'action:phone') { A.focus = { section: 'desktop' }; return A.nav('settings'); }
  if (g === 'url:android') return window.open(appDownloadUrl(), '_blank', 'noopener');
  if (g === 'url:desktop') return window.open(webAppTarget() ? webAppDownloadUrl(webAppTarget()) : webAppReleaseUrl(), '_blank', 'noopener');
  if (g.startsWith('url:')) return window.open(g.slice(4), '_blank', 'noopener');
  return A.coachDo?.(g);
}

/** open the fix sheet for an error (Error object or text) */
export function showFix(A, err) {
  const f = diagnose(err, fixContext(A));
  const details = `Kalshi Quant ${A?.version || ''} · ${fixContext(A).desktop ? 'desktop app' : fixContext(A).native ? 'Android app' : 'website'} · ${navigator.userAgent}\n${f.message}`;
  const copy = async (b) => { try { await navigator.clipboard.writeText(details); b.textContent = 'Copied'; } catch { b.textContent = 'Could not copy'; } };
  const copyBtn = h('button', { type: 'button', class: 'linkbtn', onClick: (e) => copy(e.currentTarget) }, 'Copy details');
  const body = h('div', { class: 'fixsheet' },
    h('p', { class: 'fixwhy' }, f.why),
    h('div', { class: 'eyebrow' }, 'How to fix it'),
    h('ol', { class: 'fixsteps' }, f.steps.map((s) => h('li', null, s))),
    f.message && f.id !== 'lease' ? h('details', { class: 'fixraw' }, h('summary', null, 'What the app saw'), h('code', null, f.message), copyBtn) : null);
  let close = () => {};
  close = modal(f.title, body, (c) => [btn('Close', c), ...f.actions.map((a, i) => btn(a.label, () => run(A, a.go, c), { kind: i === 0 ? 'primary' : '' }))]);
  return f;
}

/** "How to fix" button for any error line */
export const fixButton = (A, err, label = 'How to fix') => btn(label, () => showFix(A, err), { kind: 'sm', ico: 'info' });

/**
 * Wire it in: every red notice gets a "How to fix" button, and an unexpected error anywhere shows a notice instead of
 * silently breaking. Call once after A exists.
 */
export function installFixIt(A) {
  A.fix = (err) => showFix(A, err);
  toast.onFix = (msg) => showFix(A, msg);
  toast.canFix = (x) => typeof x !== 'string' || diagnose(x, fixContext(A)).id !== 'generic';
  let last = '', lastAt = 0;
  const report = (err) => {
    if (isNoise(err)) return;
    const m = String(err?.message || err?.reason?.message || err?.reason || err || '');
    if (m === last && Date.now() - lastAt < 30_000) return; // the same error in a loop gets one notice, not fifty
    last = m; lastAt = Date.now();
    console.error(err);
    toast(diagnose(err?.reason || err, fixContext(A)).title + ' — tap for the fix', 'bad', err?.reason || err);
  };
  window.addEventListener('error', (e) => report(e.error || e.message));
  window.addEventListener('unhandledrejection', (e) => report(e.reason));
  return A;
}

/** shown in place of a page that crashed while drawing */
export function pageError(A, err) {
  const f = diagnose(err, fixContext(A));
  return h('section', { class: 'card fixcard' }, h('header', null, h('div', null, h('h3', null, 'This page hit a problem'), h('p', { class: 'sub' }, f.title))),
    h('div', { class: 'body stack' }, h('p', null, 'Everything else still works, and nothing was lost.'), h('div', { class: 'rowx wrap' }, btn('How to fix', () => showFix(A, err), { kind: 'primary', ico: 'info' }), btn('Reload the app', () => location.reload(), { ico: 'refresh' }), btn('Go to Home', () => A.nav('home')))));
}

/** for the boot screen when the app could not start at all (no A yet) */
export function bootError(err) {
  const f = diagnose(err, fixContext({}));
  const el = h('div', { class: 'boot booterr' }, h('div', { class: 'stack', style: { maxWidth: '560px' } },
    h('b', null, 'Kalshi Quant could not start — ' + f.title), h('p', null, f.why),
    h('ol', null, f.steps.map((s) => h('li', null, s))),
    h('code', { style: { fontSize: '12px', opacity: 0.7 } }, f.message),
    h('div', { class: 'rowx wrap' },
      ...(f.actions || []).filter((a) => a.go.startsWith('url:http')).map((a, i) => h('a', { class: 'btn' + (i === 0 ? ' primary' : ''), href: a.go.slice(4) }, a.label)),
      btn('Reload', () => location.reload(), { kind: (f.actions || []).some((a) => a.go.startsWith('url:http')) ? '' : 'primary' }),
      fixContext({}).desktop ? h('a', { class: 'btn', href: desktopUrl('phone') }, 'Phone connection page') : null)));
  return el;
}

export { icon };
