// desktop/server.mjs — Kalshi Quant as a desktop app (Windows · macOS · Linux · Chromebook Linux).
//
// One small program on your computer that:
//   • serves the dashboard (the same files as the website) and opens it in its own app window
//   • relays Kalshi requests (/kalshi/…) so live trading works with just your API key: the request is signed in the app, this program
//     only forwards it to Kalshi (the browser never blocks it, nothing to deploy). Same code as worker/cors-proxy.js.
//   • keeps an encrypted copy of your account (/sync/…) so your phone signs in with the same email + password. Same code as
//     worker/account-sync.js: it stores ciphertext only and never sees your password or key.
//   • serves HTTPS on your Wi-Fi and Tailscale addresses so a phone can use the app (phones need https for the encryption to work)
//   • shows QR codes to connect your phone (http://localhost:<port>/phone)
//   • makes sure only ONE device trades live at a time (live lease)
//
// Run from the repo: `npm run desktop`. Packaged builds come from .github/workflows/desktop.yml (desktop/build.mjs).
import http from 'node:http';
import https from 'node:https';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { join, normalize, extname, sep, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import relayWorker from '../worker/cors-proxy.js';
import syncWorker from '../worker/account-sync.js';
import { fileKV } from './lib/kvfile.mjs';
import { ensureCert } from './lib/cert.mjs';
import { addresses, tailscaleStatus, tailscaleServe, computerName } from './lib/net.mjs';
import { qrSvg, qrText } from './lib/qr.mjs';
import { phonePage } from './lib/phonepage.mjs';
import { OS, dataDir, readJson, writeJson, openAppWindow, installApp, installDir, packageRoot } from './lib/os.mjs';

export const APP_ID = 'kalshi-quant';
const HERE = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
const PACKAGED = (() => { try { return !!process.env.KQE_SEA || (typeof require !== 'undefined' && require('node:sea').isSea()); } catch { return false; } })();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** a request from this computer itself — not a phone. `tailscale serve` also connects from 127.0.0.1, but adds forwarding headers. */
const isLocalReq = (req) => LOOPBACK.has(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'] && !req.headers['tailscale-headers-info'];
export const LEASE_TTL_MS = 45_000;

/** find the dashboard files: next to the program (packaged) or the repo root (from source) */
export function findWww(execPath = process.execPath) {
  const cands = [process.env.KQE_WWW, join(packageRoot(execPath), 'Contents', 'Resources', 'www'), join(dirname(execPath), 'www'), resolve(HERE, '..'), resolve(HERE, '..', 'www')].filter(Boolean);
  return cands.find((d) => existsSync(join(d, 'index.html')) && existsSync(join(d, 'js', 'app.js'))) || null;
}

const json = (res, status, obj, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }); res.end(JSON.stringify(obj)); };
const readBody = (req, max = 200 * 1024) => new Promise((ok, bad) => { const parts = []; let n = 0; req.on('data', (c) => { n += c.length; if (n > max) { bad(new Error('too large')); req.destroy(); } else parts.push(c); }); req.on('end', () => ok(Buffer.concat(parts))); req.on('error', bad); });

/** hand a Node request to a Cloudflare-Worker-style fetch handler and write its Response back */
async function viaWorker(worker, env, req, res, path) {
  const url = new URL(path, 'http://desktop.local');
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !/^(host|connection|content-length|origin|referer)$/i.test(k)) headers.set(k, v);
  const body = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : await readBody(req);
  const r = await worker.fetch(new Request(url, { method: req.method, headers, body }), env);
  const out = {};
  r.headers.forEach((v, k) => { if (!/^(content-encoding|content-length|transfer-encoding|connection|access-control-|vary)/i.test(k)) out[k] = v; });
  const buf = Buffer.from(await r.arrayBuffer());
  res.writeHead(r.status, out); res.end(buf);
}

/**
 * Build the server. Returns { info(), listen(), close(), handler } — tests call this directly with a temp data folder.
 * opts: { www, data, port, httpsPort, version, fetchImpl (for the relay, tests only), tailscale (status override, tests) }
 */
export function createDesktopServer(opts = {}) {
  const www = opts.www || findWww();
  if (!www) throw new Error('The app files (www folder) are missing next to the program. Download the app again and unzip the WHOLE folder before starting it.');
  const data = opts.data || dataDir();
  const version = opts.version || readJson(join(www, 'package.json'), null)?.version || readJson(join(www, 'build.json'), {})?.version || 'dev';
  const kv = fileKV(join(data, 'accounts-sync.json'));
  const syncEnv = { KQE_ACCOUNTS: kv };
  const relay = opts.fetchImpl ? { fetch: (req) => withFetch(opts.fetchImpl, () => relayWorker.fetch(req)) } : relayWorker;
  let port = opts.port ?? 8787, httpsPort = opts.httpsPort ?? 8788;
  let lease = null; // { device, label, env, at }
  let ts = { installed: false, running: false }, tsAt = 0;
  let cert = null;
  const started = Date.now();

  const refreshTailscale = async (force = false) => {
    if (opts.tailscale) { ts = opts.tailscale; return ts; }
    if (!force && Date.now() - tsAt < 15_000) return ts;
    tsAt = Date.now();
    try { ts = await tailscaleStatus(port); } catch { ts = { installed: false, running: false }; }
    return ts;
  };

  function certNames() {
    const a = addresses();
    const name = computerName();
    return ['localhost', '127.0.0.1', name, ...(name.includes('.') ? [] : [name + '.local']), ...a.lan.map((x) => x.ip), ...a.tailscale.map((x) => x.ip), ...(ts.ip ? [ts.ip] : []), ...(ts.dnsName ? [ts.dnsName] : [])].filter((v, i, arr) => v && arr.indexOf(v) === i);
  }

  function info() {
    const a = addresses();
    const tsIps = [...new Set([...a.tailscale.map((x) => x.ip), ...(ts.ip ? [ts.ip] : [])])];
    return {
      app: APP_ID, version, os: OS, computer: computerName(), started, packaged: PACKAGED,
      ports: { http: port, https: httpsPort },
      https: { port: httpsPort, fingerprint: cert?.fingerprint || '' },
      urls: {
        local: `http://localhost:${port}/`,
        wifi: a.lan.map((x) => `https://${x.ip}:${httpsPort}/`),
        tailscale: tsIps.map((ip) => `https://${ip}:${httpsPort}/`),
      },
      tailscale: { installed: !!ts.installed, running: !!ts.running, ip: ts.ip || tsIps[0] || '', dnsName: ts.dnsName || '', serveUrl: ts.serveUrl || '', error: ts.error || '' },
      lease: lease && Date.now() - lease.at < LEASE_TTL_MS ? { device: lease.device, label: lease.label, env: lease.env, at: lease.at } : null,
    };
  }

  /** the dashboard's index.html with a note telling the app it runs inside the desktop app */
  function indexHtml(req) {
    const raw = readFileSync(join(www, 'index.html'), 'utf8');
    const cfg = { v: version, relay: 'kalshi', sync: 'sync', api: 'desktop/api', computer: computerName(), local: isLocalReq(req), os: OS, https: !!req.socket.encrypted };
    const tag = `<script>window.KQE_DESKTOP=${JSON.stringify(cfg).replace(/</g, '\\u003c')};</script>`;
    return raw.includes('<script') ? raw.replace('<script', tag + '\n  <script') : raw.replace('</head>', tag + '</head>');
  }

  function serveStatic(req, res, pathname) {
    let p = decodeURIComponent(pathname);
    if (p === '/' || p === '') p = '/index.html';
    if (p.split('/').some((seg) => seg.startsWith('.') && seg !== '.') || /^\/(desktop|app|deploy|node_modules|cli|scripts|tests)\//.test(p)) return json(res, 404, { error: 'not found' });
    const file = normalize(join(www, p));
    if (!file.startsWith(normalize(www + sep)) && file !== normalize(www)) return json(res, 404, { error: 'not found' });
    let st; try { st = statSync(file); } catch { return json(res, 404, { error: 'not found', path: p }); }
    if (st.isDirectory()) return serveStatic(req, res, p.replace(/\/?$/, '/index.html'));
    const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
    if (p === '/index.html') { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' }); return res.end(indexHtml(req)); }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'content-length': st.size });
    createReadStream(file).pipe(res);
  }

  // A web page on some other site could try to call this program on localhost. Two guards for the endpoints that change things:
  // the Host header must be one of this computer's own names (stops DNS rebinding), and a custom header must be present
  // (a page on another site cannot add it without a CORS preflight, which this program never approves).
  const hostOk = (req) => {
    const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return false;
    return host === 'localhost' || LOOPBACK.has(host) || certNames().map((n) => n.toLowerCase()).includes(host) || /\.ts\.net$/.test(host) || /^(10|192\.168|172\.(1[6-9]|2\d|3[01])|100)\./.test(host);
  };
  const guarded = (req) => req.headers['x-kqe-desktop'] === '1' && hostOk(req);

  async function api(req, res, path, url) {
    const isLocal = isLocalReq(req);
    if (path === '/desktop/api/info') { await refreshTailscale(url.searchParams.has('fresh')); return json(res, 200, info()); }
    if (path === '/desktop/api/qr.svg') {
      const u = url.searchParams.get('u') || '';
      if (!/^https?:\/\//.test(u) || u.length > 300) return json(res, 400, { error: 'bad address' });
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' }); return res.end(qrSvg(u, { size: Number(url.searchParams.get('s')) || 220 }));
    }
    if (!guarded(req)) return json(res, 403, { error: 'This request must come from the Kalshi Quant app itself.' });
    if (path === '/desktop/api/lease') {
      const now = Date.now(), fresh = lease && now - lease.at < LEASE_TTL_MS;
      if (req.method === 'GET') return json(res, 200, { lease: fresh ? lease : null });
      let b = {}; try { b = JSON.parse(String(await readBody(req, 4096)) || '{}'); } catch { return json(res, 400, { error: 'bad request' }); }
      const device = String(b.device || '').slice(0, 64), label = String(b.label || 'a device').slice(0, 80);
      if (!device) return json(res, 400, { error: 'device missing' });
      if (req.method === 'DELETE') { if (lease?.device === device) lease = null; return json(res, 200, { ok: true }); }
      if (req.method === 'POST') {
        if (fresh && lease.device !== device && !b.force) return json(res, 409, { error: 'held', lease });
        lease = { device, label, env: String(b.env || ''), at: now };
        return json(res, 200, { ok: true, lease });
      }
    }
    if (path === '/desktop/api/tailscale-serve' && req.method === 'POST') {
      if (!isLocal) return json(res, 403, { ok: false, fix: 'Do this on the computer that runs the app (not from the phone).' });
      const r = await tailscaleServe(port);
      await refreshTailscale(true);
      return json(res, 200, { ...r, info: info() });
    }
    if (path === '/desktop/api/install' && req.method === 'POST') {
      if (!isLocal) return json(res, 403, { ok: false });
      if (!PACKAGED) return json(res, 200, { ok: false, note: 'Running from source (npm run desktop): nothing to install.' });
      const r = installApp({ wwwDir: www });
      return json(res, 200, { ok: r.installed, ...r });
    }
    if (path === '/desktop/api/quit' && req.method === 'POST') {
      if (!isLocal) return json(res, 403, { ok: false });
      json(res, 200, { ok: true });
      setTimeout(() => { api.onQuit?.(); }, 150);
      return undefined;
    }
    return json(res, 404, { error: 'not found' });
  }

  async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    try {
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');
      // a phone on plain http has no WebCrypto → send it to the https address (same page)
      if (!req.socket.encrypted && !LOOPBACK.has(req.socket.remoteAddress) && req.method === 'GET' && !path.startsWith('/desktop/api/')) {
        const host = String(req.headers.host || '').replace(/:\d+$/, '');
        res.writeHead(302, { location: `https://${host}:${httpsPort}${req.url}` }); return res.end();
      }
      if (path === '/health') return json(res, 200, { app: APP_ID, ok: true, version });
      if (path === '/kalshi/health') return json(res, 200, { relay: 'kalshi', ok: true, desktop: true });
      if (path.startsWith('/kalshi/')) return await viaWorker(relay, {}, req, res, path.slice('/kalshi'.length) + url.search);
      if (path.startsWith('/sync/')) { if (!hostOk(req)) return json(res, 403, { error: 'unknown host' }); return await viaWorker(syncWorker, syncEnv, req, res, path.slice('/sync'.length) + url.search); }
      if (path.startsWith('/desktop/api/')) return await api(req, res, path, url);
      if (path === '/phone' || path === '/phone/') { await refreshTailscale(true); res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' }); return res.end(phonePage(info(), { local: isLocalReq(req) })); }
      return serveStatic(req, res, path);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else res.end();
    }
  }

  let servers = [];
  const listenOne = (srv, p, host) => new Promise((ok, bad) => { srv.once('error', bad); srv.listen(p, host, () => { srv.off('error', bad); ok(srv.address().port); }); });
  return {
    handler, info, refreshTailscale, get port() { return port; }, get httpsPort() { return httpsPort; },
    set onQuit(f) { api.onQuit = f; },
    async listen({ host = '0.0.0.0' } = {}) {
      await refreshTailscale(true);
      cert = ensureCert(data, certNames());
      const h1 = http.createServer(handler), h2 = https.createServer({ cert: cert.cert, key: cert.key }, handler);
      port = await listenOne(h1, port, host);
      httpsPort = await listenOne(h2, httpsPort, host);
      servers = [h1, h2];
      // a new Wi-Fi address or Tailscale switched on → a certificate that covers it (checked every minute; takes effect for new connections)
      const t = setInterval(async () => { try { await refreshTailscale(); const c = ensureCert(data, certNames()); if (c.fresh) { cert = c; h2.setSecureContext({ cert: c.cert, key: c.key }); } } catch { /* keep the old one */ } }, 60_000);
      t.unref?.();
      servers.timer = t;
      return { port, httpsPort };
    },
    close: () => { clearInterval(servers.timer); return Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); }))); },
    _kv: kv,
  };
}

// the relay worker calls the global fetch; tests swap it for a fake Kalshi
async function withFetch(f, run) { const old = globalThis.fetch; globalThis.fetch = f; try { return await run(); } finally { globalThis.fetch = old; } }

// ------------------------------------------------------------------------------------------------------------- the program
const arg = (name) => process.argv.includes(name);
const argVal = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

async function probe(port) {
  try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }); const j = await r.json(); return j.app === APP_ID ? j : null; } catch { return null; }
}
const newer = (a, b) => { const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); } return false; };

export async function main() {
  const line = (s = '') => console.log(s);
  const data = argVal('--data') || dataDir();
  const cfgPath = join(data, 'desktop.json');
  const cfg = readJson(cfgPath, {});
  const www = findWww();
  if (!www) {
    line('\n  ✗ Kalshi Quant could not find its files (the "www" folder).');
    line('    How to fix: delete this copy, download the zip again, right-click it → "Extract All…" (Windows) or double-click it (Mac),');
    line('    then start the app from INSIDE the extracted folder. Do not move the program out of that folder.\n');
    if (OS === 'win32') await new Promise((r) => setTimeout(r, 60_000));
    process.exit(1);
  }
  const version = readJson(join(www, 'build.json'), null)?.version || readJson(join(www, 'package.json'), {})?.version || 'dev';
  let port = Number(argVal('--port') || process.env.KQE_PORT || cfg.port || 8787);

  // already running? open it (one copy at a time). If the running copy is OLDER than this one, replace it.
  const running = await probe(port);
  if (running) {
    if (PACKAGED && newer(version, running.version)) {
      line(`  Updating: closing the running version ${running.version} and starting ${version}…`);
      try { await fetch(`http://127.0.0.1:${port}/desktop/api/quit`, { method: 'POST', headers: { 'x-kqe-desktop': '1' } }); } catch { /* it is going away */ }
      for (let i = 0; i < 20 && await probe(port); i++) await new Promise((r) => setTimeout(r, 250));
    } else {
      line(`  Kalshi Quant is already running → opening it (http://localhost:${port}/).`);
      if (!arg('--no-open')) openAppWindow(`http://localhost:${port}/`);
      return;
    }
  }

  // first start of a downloaded copy: install it to a fixed place with Desktop / Start-menu shortcuts, then run the installed copy
  if (PACKAGED && !arg('--no-install') && !process.env.KQE_NO_INSTALL) {
    const root = packageRoot(), dest = installDir();
    const inside = OS === 'darwin' ? root.startsWith(dest + sep) : resolve(root) === resolve(dest);
    if (!inside) {
      line('  Installing Kalshi Quant on this computer…');
      const r = installApp({ wwwDir: www });
      if (r.installed && r.exe !== process.execPath) {
        line(`  ✓ Installed to ${OS === 'darwin' ? dirname(dirname(dirname(r.exe))) : dirname(r.exe)}.`);
        line(`    Next time, open "Kalshi Quant" from ${OS === 'win32' ? 'the Start menu or your Desktop' : OS === 'darwin' ? 'Applications (or the Desktop alias)' : 'your app menu'}. You can delete the downloaded zip.`);
        const { spawn } = await import('node:child_process');
        spawn(r.exe, ['--no-install', ...process.argv.slice(2)], { detached: true, stdio: OS === 'win32' ? 'ignore' : 'ignore' }).unref();
        if (OS === 'win32') await new Promise((res) => setTimeout(res, 4000));
        return;
      }
      if (!r.installed) line(`  (Could not install: ${r.note || 'unknown reason'}. Running from this folder instead. That is fine.)`);
    }
  }

  let srv;
  for (let attempt = 0; ; attempt++) {
    srv = createDesktopServer({ www, data, port, httpsPort: port + 1, version });
    try { await srv.listen(); break; } catch (e) {
      if (e.code === 'EADDRINUSE' && attempt < 10) { port += 2; continue; }
      line(`\n  ✗ Could not start: ${e.message}`);
      line(e.code === 'EADDRINUSE' ? '    Another program is using the ports. Close it, or start with:  --port 9100' : e.code === 'EACCES' ? '    Your computer refused the network port. Start with:  --port 9100' : '    Restart the computer and try again. If it keeps happening, copy this message into a GitHub issue.');
      if (OS === 'win32') await new Promise((r) => setTimeout(r, 60_000));
      process.exit(1);
    }
  }
  if (cfg.port !== srv.port) {
    if (cfg.port) line(`  Note: port ${cfg.port} was busy, so the app now uses ${srv.port}. Your saved account lives at the old address; sign in with "Restore from a backup" or your phone sync if it is missing.`);
    writeJson(cfgPath, { ...cfg, port: srv.port });
  }
  const quit = async () => { line('\n  Stopping Kalshi Quant…'); await srv.close(); process.exit(0); };
  srv.onQuit = quit;
  process.on('SIGINT', quit); process.on('SIGTERM', quit);

  const inf = srv.info();
  line('');
  line(`  Kalshi Quant v${version} is running on ${inf.computer}.`);
  line('  ───────────────────────────────────────────────────────────────');
  line(`  On this computer:   ${inf.urls.local}`);
  line(`  Connect your phone: ${inf.urls.local}phone   (QR codes + steps)`);
  if (inf.urls.wifi[0]) line(`  Phone, same Wi-Fi:  ${inf.urls.wifi[0]}`);
  if (inf.tailscale.serveUrl) line(`  Phone, Tailscale:   ${inf.tailscale.serveUrl}`); else if (inf.urls.tailscale[0]) line(`  Phone, Tailscale:   ${inf.urls.tailscale[0]}`);
  if (inf.urls.wifi[0]) { line('\n  Scan with your phone (same Wi-Fi):'); line(qrText(inf.urls.wifi[0]).split('\n').map((l) => '  ' + l).join('\n')); }
  line('\n  Keep this program running while you use the app (on the computer or the phone).');
  line(OS === 'win32' ? '  Close this window to stop it. If Windows Firewall asks, tick "Private networks" and click Allow.' : '  Stop it with Ctrl+C here, or Settings → Desktop app → Quit in the app.');
  line('');
  if (!arg('--no-open')) {
    const o = openAppWindow(inf.urls.local);
    if (o.how === 'none') line(`  Could not open a browser by itself. Open ${inf.urls.local} in Chrome, Edge or Safari.`);
  }
}

const isMain = (() => { try { if (process.env.KQE_SEA) return true; if (typeof require !== 'undefined' && typeof module !== 'undefined') return require.main === module; return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) main().catch((e) => { console.error('\n  ✗ Kalshi Quant stopped:', e.message || e, '\n'); if (OS === 'win32') setTimeout(() => process.exit(1), 60_000); else process.exit(1); });
