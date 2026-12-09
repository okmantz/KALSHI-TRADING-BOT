// installui.js — "get the app": install this website like an app, or download the web app that runs on your computer and can trade live.
import { h, btn, icon, toast, note } from './ui.js';
import { isNativeApp, webAppTarget, webAppDownloadUrl, webAppReleaseUrl } from './platform.js';

const NAMES = { Windows: 'Windows', 'macOS-AppleSilicon': 'Mac (Apple chip)', 'macOS-Intel': 'Mac (Intel)', 'Linux-x64': 'Linux / Chromebook', 'Linux-ARM64': 'Linux ARM' };

/** the download buttons for this computer (a Mac gets both chips; a phone gets the list) */
export function webAppButtons() {
  const t = webAppTarget();
  const link = (k, kind) => h('a', { class: 'btn ' + kind, href: webAppDownloadUrl(k), rel: 'noopener' }, icon('download', 18), `Web app for ${NAMES[k]}`);
  return h('div', { class: 'rowx wrap' },
    t ? link(t, 'primary') : null,
    t === 'macOS-AppleSilicon' ? link('macOS-Intel', '') : null,
    h('a', { class: 'btn ghost', href: webAppReleaseUrl(), target: '_blank', rel: 'noopener' }, 'All downloads', icon('external', 14)));
}

/** "Install this website" — uses the browser's own install prompt when it offered one (captured in app.js) */
export function installSiteButton() {
  if (isNativeApp() || (typeof window !== 'undefined' && window.KQE_DESKTOP)) return null;
  return btn('Install on this device', async () => {
    const p = window.__kqeInstall;
    if (!p) return toast('Use your browser menu: "Install app" (Chrome / Edge) or Share → "Add to Home Screen" (iPhone). If it is not there, it may already be installed.', 'warn');
    window.__kqeInstall = null;
    await p.prompt();
    const r = await p.userChoice.catch(() => null);
    if (r?.outcome === 'accepted') toast('Installed — open "Kalshi Quant" like any other app', 'good');
  }, { ico: 'download' });
}

/** "Download the app" for the website's first screens. Null in the Android app and in the downloaded web app (already installed). */
export function downloadBlock() {
  if (isNativeApp() || (typeof window !== 'undefined' && window.KQE_DESKTOP)) return null;
  return h('div', { class: 'getapp' },
    h('b', null, 'Download the app'),
    h('small', null, webAppTarget() ? 'Unzip it and double-click Kalshi Quant. It runs in your web browser and can trade live.' : 'Open this page on a computer to download the web app, or install this site on your phone (demo and paper).'),
    webAppButtons(),
    installSiteButton());
}

export function getAppCard() {
  return h('div', { class: 'stack' },
    note('Download the web app, unzip it and double-click Kalshi Quant. It opens in your browser and can trade live. The website you can install is for demo and paper trading.', ''),
    webAppButtons(),
    installSiteButton());
}
