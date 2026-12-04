// tests/engine10.mjs — v4.8: connecting from a phone. The Android app (native HTTP) calls Kalshi directly; a web browser blocks
// signed Kalshi requests, which the wizard must recognise and explain; the optional relay; the installable web app; the app build.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { classifyConnection, repoSlug, appDownloadUrl, releasesUrl, isNativeApp } from '../js/platform.js';
import { KalshiClient } from '../js/kalshi.js';
import { DEFAULTS } from '../js/config.js';
import { Engine } from '../js/engine.js';
import { MemStore } from '../js/store.js';
import relay from '../worker/cors-proxy.js';

let passed = 0, failed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const net = (name) => ({ name, ok: false, detail: `Network failure calling external-api.kalshi.com. (TypeError: Failed to fetch)` });
const okRow = (name, detail = 'fine') => ({ name, ok: true, detail });

// ---------------------------------------------------------------- what went wrong?
test('classifyConnection: public data OK + every signed request a network failure = browser block (the screenshot case)', () => {
  const rows = [okRow('Kalshi public markets'), okRow('Kalshi historical cutoff'), okRow('Kalshi exchange status'), net('Kalshi signed request (balance)'), net('Kalshi positions'), okRow('Computer clock vs Kalshi')];
  assert.equal(classifyConnection(rows), 'blocked');
});
test('classifyConnection: nothing reaches Kalshi = offline, not "blocked"', () => {
  assert.equal(classifyConnection([net('Kalshi public markets'), net('Kalshi historical cutoff'), net('Kalshi exchange status'), net('Kalshi signed request (balance)'), net('Kalshi positions')]), 'offline');
});
test('classifyConnection: Kalshi answers 401 = the key, never the network', () => {
  const rows = [okRow('Kalshi public markets'), okRow('Kalshi exchange status'), { name: 'Kalshi signed request (balance)', ok: false, detail: 'Kalshi GET /portfolio/balance → 401: INCORRECT_API_KEY_SIGNATURE' }];
  assert.equal(classifyConnection(rows), 'key');
});
test('classifyConnection: all green = ok; exchange paused = paused; no key loaded is not a failure', () => {
  assert.equal(classifyConnection([okRow('Kalshi public markets'), okRow('Kalshi signed request (balance)'), okRow('Kalshi positions')]), 'ok');
  assert.equal(classifyConnection([okRow('Kalshi public markets'), { name: 'Kalshi exchange status', ok: false, detail: 'Kalshi reports trading is currently paused' }]), 'paused');
  assert.equal(classifyConnection([okRow('Kalshi public markets'), { name: 'Kalshi signed request (balance)', ok: null, detail: 'no key loaded' }]), 'ok');
});
test('the browser error message names the fix in plain words (no "deploy worker/cors-proxy.js")', async () => {
  const g = globalThis;
  const saved = { window: g.window };
  g.window = {};
  try {
    const c = new KalshiClient({ env: 'prod', signer: { sign: async () => ({ 'KALSHI-ACCESS-KEY': 'k' }) }, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    c.minGap = 0;
    await assert.rejects(c.balance(), (e) => /Android app/.test(e.message) && !/cors-proxy\.js/.test(e.message) && e.status === 0);
  } finally { if (saved.window === undefined) delete g.window; else g.window = saved.window; }
});

// ---------------------------------------------------------------- the Android app calls Kalshi directly
test('in the Android app a relay address is ignored: requests go straight to Kalshi', async () => {
  const s = structuredClone(DEFAULTS); s.proxy = 'https://relay.example.workers.dev';
  const web = new Engine({ settings: s, store: new MemStore(), fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) });
  assert.match(web.client.root, /^https:\/\/relay\.example\.workers\.dev\/trade-api\/v2$/, 'website uses the relay');
  globalThis.Capacitor = { isNativePlatform: () => true };
  try {
    assert.equal(isNativeApp(), true);
    const app = new Engine({ settings: s, store: new MemStore(), fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) });
    assert.equal(app.client.root, 'https://external-api.kalshi.com/trade-api/v2');
    s.env = 'demo'; app.applySettings?.();
    const demo = new Engine({ settings: s, store: new MemStore() });
    assert.equal(demo.client.root, 'https://external-api.demo.kalshi.co/trade-api/v2');
  } finally { delete globalThis.Capacitor; }
  assert.equal(isNativeApp(), false);
});
test('signed path is the same with or without a relay (Kalshi verifies /trade-api/v2/…, never the host)', async () => {
  const seen = [];
  const signer = { sign: async (m, p) => { seen.push(p); return {}; } };
  const f = async () => ({ ok: true, status: 200, text: async () => '{"balance":100}' });
  for (const proxy of ['', 'https://r.example.workers.dev']) for (const env of ['prod', 'demo']) { const c = new KalshiClient({ env, proxy, signer, fetchImpl: f }); c.minGap = 0; await c.balance(); }
  assert.deepEqual([...new Set(seen)], ['/trade-api/v2/portfolio/balance']);
});
test('download link: derived from the GitHub Pages address; falls back to this repo', () => {
  assert.equal(repoSlug({ hostname: 'okmantz.github.io', pathname: '/KALSHI-TRADING-BOT/' }), 'okmantz/KALSHI-TRADING-BOT');
  assert.equal(repoSlug({ hostname: 'someone.github.io', pathname: '/fork/index.html' }), 'someone/fork');
  assert.equal(repoSlug({ hostname: 'localhost', pathname: '/' }), 'okmantz/KALSHI-TRADING-BOT');
  assert.equal(appDownloadUrl({ hostname: 'okmantz.github.io', pathname: '/KALSHI-TRADING-BOT/' }), 'https://github.com/okmantz/KALSHI-TRADING-BOT/releases/latest/download/KalshiQuant.apk');
  assert.match(releasesUrl({ hostname: 'x', pathname: '/' }), /\/releases\/latest$/);
  // the workflow must publish exactly that file name as the latest release
  const wf = read('.github/workflows/android.yml');
  assert.match(wf, /gh release create android-app KalshiQuant\.apk --latest/);
});

// ---------------------------------------------------------------- the optional relay (Cloudflare Worker)
test('relay: answers the browser preflight, exposes Date, has a health check', async () => {
  const pre = await relay.fetch(new Request('https://r.dev/trade-api/v2/portfolio/balance', { method: 'OPTIONS', headers: { origin: 'https://okmantz.github.io' } }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://okmantz.github.io');
  assert.match(pre.headers.get('access-control-allow-headers'), /kalshi-access-signature/);
  assert.match(pre.headers.get('access-control-expose-headers'), /date/);
  const hz = await relay.fetch(new Request('https://r.dev/health'));
  assert.deepEqual(await hz.json(), { relay: 'kalshi', ok: true });
});
test('relay: forwards only Kalshi API paths, only the signing headers, to prod or demo', async () => {
  const realFetch = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json', date: 'Thu, 03 Dec 2026 12:00:00 GMT' } }); };
  try {
    const hdr = { 'kalshi-access-key': 'k', 'kalshi-access-signature': 's', 'kalshi-access-timestamp': '1', cookie: 'secret=1', authorization: 'Bearer x', origin: 'https://okmantz.github.io' };
    const r1 = await relay.fetch(new Request('https://r.dev/trade-api/v2/portfolio/balance?x=1', { headers: hdr }));
    assert.equal(r1.status, 200); assert.equal(r1.headers.get('access-control-allow-origin'), 'https://okmantz.github.io');
    assert.equal(calls[0].url, 'https://external-api.kalshi.com/trade-api/v2/portfolio/balance?x=1');
    const sent = calls[0].init.headers;
    assert.equal(sent.get('kalshi-access-signature'), 's'); assert.equal(sent.get('cookie'), null); assert.equal(sent.get('authorization'), null); assert.equal(sent.get('origin'), null);
    await relay.fetch(new Request('https://r.dev/demo/trade-api/v2/portfolio/orders', { method: 'POST', headers: { ...hdr, 'content-type': 'application/json' }, body: '{"ticker":"T"}' }));
    assert.equal(calls[1].url, 'https://external-api.demo.kalshi.co/trade-api/v2/portfolio/orders'); assert.equal(calls[1].init.body, '{"ticker":"T"}');
    const r3 = await relay.fetch(new Request('https://r.dev/anything-else'));
    assert.equal(r3.status, 404); assert.equal(calls.length, 2, 'not forwarded');
    globalThis.fetch = async () => { throw new Error('down'); };
    const r4 = await relay.fetch(new Request('https://r.dev/trade-api/v2/markets'));
    assert.equal(r4.status, 502); assert.match((await r4.json()).error.message, /could not reach Kalshi/);
  } finally { globalThis.fetch = realFetch; }
});

// ---------------------------------------------------------------- installable web app + Android build
test('web app manifest: installable (name, standalone, start_url, 192 + 512 + maskable icons that exist)', () => {
  const m = JSON.parse(read('manifest.webmanifest'));
  assert.equal(m.display, 'standalone'); assert.ok(m.name && m.short_name && m.start_url);
  const sizes = m.icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512') && m.icons.some((i) => i.purpose === 'maskable'));
  for (const i of m.icons) {
    assert.ok(existsSync(new URL(i.src, root)), i.src);
    const png = readFileSync(new URL(i.src, root)); const [w, h] = i.sizes.split('x').map(Number);
    assert.equal(png.readUInt32BE(16), w, `${i.src} width`); assert.equal(png.readUInt32BE(20), h, `${i.src} height`);
  }
  const html = read('index.html');
  assert.match(html, /rel="manifest" href="manifest\.webmanifest"/); assert.match(html, /apple-touch-icon/); assert.match(html, /css\/app\.css/);
});
test('service worker: never touches Kalshi or other sites, caches only the app shell, every shell file exists', () => {
  const sw = read('sw.js');
  assert.match(sw, /url\.origin !== self\.location\.origin\) return/);
  assert.match(sw, /req\.method !== 'GET'\) return/);
  const shell = JSON.parse(sw.match(/const SHELL = (\[[^\]]+\])/)[1].replace(/'/g, '"'));
  for (const f of shell) if (f !== './') assert.ok(existsSync(new URL(f, root)), f);
});
test('one version everywhere: package.json = app = service-worker cache = dashboard footer', () => {
  const v = JSON.parse(read('package.json')).version;
  assert.equal(JSON.parse(read('app/package.json')).version, v);
  assert.match(read('sw.js'), new RegExp(`kqe-shell-v${v.replace(/\./g, '\\.')}`));
  assert.match(read('js/app.js'), new RegExp(`const VERSION = '${v.replace(/\./g, '\\.')}'`));
});
test('Android app: native HTTP on, https scheme, pinned Capacitor, build steps and signing key present', () => {
  const cfg = JSON.parse(read('app/capacitor.config.json'));
  assert.equal(cfg.plugins.CapacitorHttp.enabled, true, 'native HTTP is what removes the browser block');
  assert.equal(cfg.server.androidScheme, 'https', 'WebCrypto (request signing) needs a secure origin');
  const pkg = JSON.parse(read('app/package.json'));
  for (const d of ['@capacitor/core', '@capacitor/cli', '@capacitor/android']) assert.match(pkg.devDependencies[d], /^\d+\.\d+\.\d+$/, `${d} pinned`);
  assert.ok(existsSync(new URL('app/package-lock.json', root)), 'lock file for npm ci');
  assert.ok(existsSync(new URL('app/kqe-release.keystore', root)), 'stable signing key so updates install over the old app');
  const wf = read('.github/workflows/android.yml');
  for (const step of ['npm ci', 'node build-web.mjs', 'npx cap add android', 'node customize-android.mjs', 'npx cap sync android', 'assembleRelease', 'npm test']) assert.ok(wf.includes(step), step);
  for (const d of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) for (const f of ['ic_launcher', 'ic_launcher_round', 'ic_launcher_foreground']) assert.ok(existsSync(new URL(`app/res/mipmap-${d}/${f}.png`, root)), `${d}/${f}`);
  const bw = read('app/build-web.mjs');
  for (const p of ['index.html', 'manifest.webmanifest', 'css', 'js', 'icons']) assert.ok(bw.includes(`'${p}'`), p);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
