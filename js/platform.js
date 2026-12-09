// platform.js — where is the dashboard running, and can it talk to Kalshi's signed endpoints directly?
//
// Kalshi answers public market data to any web page, but its servers do not allow signed (account / order) requests from a
// web page on another site — the browser blocks them before they leave the phone ("CORS"). Three places the dashboard runs:
//   • Android app (Capacitor): requests go through the phone's native HTTP stack, so nothing is blocked → direct, no setup.
//   • Website / home-screen web app: public data works; signed requests need either the Android app or a relay.
//   • Node runner (cli/run.mjs, GitHub Actions): not a browser → direct.

/** true inside the installed Android/iOS app */
export function isNativeApp() {
  try { return !!globalThis.Capacitor?.isNativePlatform?.(); } catch { return false; }
}
/** true in a web browser (site or home-screen web app) — the only place signed Kalshi requests can be blocked */
export function isBrowserPage() {
  return typeof window !== 'undefined' && typeof document !== 'undefined' && !isNativeApp();
}
export function platformLabel() {
  if (isNativeApp()) return 'Android app';
  try { const d = typeof window !== 'undefined' && window.KQE_DESKTOP; if (d) return d.local ? 'desktop app' : `phone via ${d.computer || 'desktop app'}`; } catch { /* no window */ }
  if (typeof window === 'undefined') return 'server';
  try { if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) return 'home-screen web app'; } catch { /* old browser */ }
  return 'website';
}
export const isAndroidDevice = () => { try { return /Android/i.test(navigator.userAgent || ''); } catch { return false; } };
export const isIOSDevice = () => { try { return /iPhone|iPad|iPod/i.test(navigator.userAgent || ''); } catch { return false; } };

const FALLBACK_REPO = 'okmantz/KALSHI-TRADING-BOT';
/** owner/repo of the GitHub repo this site is served from (GitHub Pages: <owner>.github.io/<repo>/) */
export function repoSlug(loc = typeof location !== 'undefined' ? location : null) {
  try {
    const m = String(loc?.hostname || '').match(/^([a-z0-9-]+)\.github\.io$/i);
    const seg = String(loc?.pathname || '').split('/').filter(Boolean)[0];
    if (m && seg) return `${m[1]}/${seg}`;
  } catch { /* not a GitHub Pages URL */ }
  return FALLBACK_REPO;
}
/** the APK built by .github/workflows/android.yml, always the newest one */
export const appDownloadUrl = (loc) => `https://github.com/${repoSlug(loc)}/releases/latest/download/KalshiQuant.apk`;
export const releasesUrl = (loc) => `https://github.com/${repoSlug(loc)}/releases/latest`;


/** which web-app zip fits this computer (built by .github/workflows/web-cross-platform.yml) — null on phones and tablets */
export function webAppTarget(ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '', touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0) {
  if (/Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return null;
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS-AppleSilicon'; // browsers do not say which chip a Mac has; Intel is offered beside it
  if (/CrOS|Linux|X11/i.test(ua)) return /aarch64|arm64/i.test(ua) ? 'Linux-ARM64' : 'Linux-x64';
  return null;
}
export const webAppDownloadUrl = (target, loc) => `https://github.com/${repoSlug(loc)}/releases/download/web-app/Kalshi-Web-App-${target}.zip`;
export const webAppReleaseUrl = (loc) => `https://github.com/${repoSlug(loc)}/releases/tag/web-app`;

/**
 * Read a connection test (rows from Engine.diagnostics) and say what is wrong.
 * Returns 'ok' | 'blocked' (public data works, every signed request failed at the network level → browser CORS block) |
 *         'offline' (nothing reached Kalshi) | 'key' (Kalshi answered and rejected the key) | 'paused' | 'other'.
 */
export function classifyConnection(rows) {
  const k = (rows || []).filter((r) => /^Kalshi/.test(r.name));
  const isNet = (r) => r.ok === false && /Network failure|Failed to fetch|NetworkError|Load failed|CORS|no answer after/i.test(String(r.detail || ''));
  const pub = k.filter((r) => !/signed|positions/i.test(r.name));
  const signed = k.filter((r) => /signed|positions/i.test(r.name) && r.ok !== null);
  if (!k.length) return 'other';
  if (pub.length && pub.every(isNet)) return 'offline';
  if (signed.length && signed.some((r) => r.ok === false && /\b(401|403)\b|signature|INCORRECT|unauthor|key/i.test(r.detail) && !isNet(r))) return 'key';
  if (signed.length && signed.every(isNet) && pub.some((r) => r.ok)) return 'blocked';
  if (k.some((r) => r.ok === false && /paused/i.test(r.detail))) return 'paused';
  return k.some((r) => r.ok === false) ? 'other' : 'ok';
}
