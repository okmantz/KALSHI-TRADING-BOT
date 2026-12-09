// tests/engine13.mjs — v5.1: the desktop app must OPEN, on every computer, from a double-click.
//   • no browser command on the computer (bare Linux, Chromebook Linux) → the app keeps running instead of crashing
//   • every way to open a page is tried in turn; Chromebook uses ChromeOS's own Chrome and a port it forwards to localhost
//   • ChromeOS's bridge address counts as "this computer", never as a phone and never as a Tailscale address
//   • a start problem is shown as a page with the fix (a double-clicked program has no terminal) and written to a log
//   • the packaged Linux starter works even when the unzip lost the "executable" mark
// Offline, no real browser is started.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { trySpawn, openers, openAppWindow, localUrl, isChromebookLinux, makeShortcuts } from '../desktop/lib/os.mjs';
import { isTailscaleIp, isChromeOsBridgeIp, addresses } from '../desktop/lib/net.mjs';
import { createDesktopServer, fromThisComputer, showFatal, CHROMEBOOK_PORTS, logPath } from '../desktop/server.mjs';
import { diagnose, fixContext } from '../js/fixit.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kqe-open-'));
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');

/** a fake child_process.spawn: `plan[cmd]` = 'enoent' | 'fail' | 'ok' | 'running' */
const fakeSpawn = (plan, calls = []) => (cmd, args) => {
  calls.push([path.basename(cmd), args]);
  const cp = new EventEmitter(); cp.unref = () => {};
  const what = plan[path.basename(cmd)] || 'enoent';
  setTimeout(() => {
    if (what === 'enoent') cp.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }));
    else if (what === 'fail') cp.emit('exit', 3);
    else if (what === 'ok') cp.emit('exit', 0);
  }, 5);
  return cp;
};

test('a missing program is reported, not thrown — the app survives (the "double-click and nothing happens" bug)', async () => {
  const r = await trySpawn('kqe-definitely-not-a-program-xyz', ['http://localhost:1/'], { waitMs: 3000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /ENOENT/);
  // and the real Node behaviour this guards against: an unhandled 'error' event would have killed the process
  const child = spawn(process.execPath, ['-e', "require('child_process').spawn('kqe-nope-xyz',[]); setTimeout(()=>{},300)"], { stdio: 'ignore' });
  const code = await new Promise((r) => child.on('exit', r));
  assert.notEqual(code, 0, 'without a handler Node crashes — which is why every spawn goes through trySpawn');
});

test('no browser at all: every opener is tried, the result says what to do, nothing crashes', async () => {
  const calls = [];
  const r = await openAppWindow('http://localhost:8787/', { spawnImpl: fakeSpawn({}, calls), chromebook: false, fsExists: () => false, env: {} });
  assert.equal(r.how, 'none');
  assert.ok(calls.length >= 4, 'tried several ways');
  if (os.platform() === 'linux') for (const c of ['xdg-open', 'gio', 'sensible-browser', 'firefox']) assert.ok(calls.some(([b]) => b === c), c);
});

test('KQE_APP_BROWSER=none leaves out the installed Chrome / Edge, so the no-browser test does not depend on the computer', () => {
  const found = { chromebook: false, fsExists: () => true };
  const isChrome = ([b]) => /chrome|edge|chromium/i.test(String(b)) && String(b).includes(path.sep === '\\' ? '\\' : '/');
  assert.ok(openers('http://localhost:8787/', { ...found, env: {} }).some(isChrome));
  assert.ok(!openers('http://localhost:8787/', { ...found, env: { KQE_APP_BROWSER: 'none' } }).some(isChrome));
});

test('v6.7: the dashboard opens like a website (a normal tab, no --app) unless KQE_APP_WINDOW=1 asks for its own window', () => {
  const found = { chromebook: false, fsExists: () => true };
  const url = 'http://localhost:8787/';
  const first = openers(url, { ...found, env: {} })[0];
  assert.deepEqual(first[1], [url], 'a plain tab: just the address');
  assert.ok(!openers(url, { ...found, env: {} }).some(([, a]) => String(a[0]).startsWith('--app=')));
  assert.ok(String(openers(url, { ...found, env: { KQE_APP_WINDOW: '1' } })[0][1][0]).startsWith('--app='), 'opt-in app window');
});

test('falls through to the first opener that works (a launcher that fails is skipped)', async () => {
  if (os.platform() !== 'linux') return;
  const calls = [];
  const r = await openAppWindow('http://localhost:8787/', { spawnImpl: fakeSpawn({ 'xdg-open': 'fail', gio: 'ok' }, calls), chromebook: false, fsExists: () => false, env: {} });
  assert.equal(r.how, 'default-browser');
  assert.equal(r.browser, 'gio');
  assert.deepEqual(calls.slice(0, 2).map(([b]) => b), ['xdg-open', 'gio']);
  assert.match(r.tried[0], /xdg-open: exit 3/);
});

test('Chrome / Edge present: the dashboard opens as a normal tab there (same browser = same saved account); a browser that stays open counts as success', async () => {
  const chrome = os.platform() === 'win32' ? 'chrome.exe' : os.platform() === 'darwin' ? 'Google Chrome' : 'google-chrome';
  const r = await openAppWindow('http://localhost:8787/', { spawnImpl: fakeSpawn({ [chrome]: 'running' }), chromebook: false, fsExists: (p) => path.basename(p) === chrome, env: {} });
  assert.equal(r.how, 'browser-tab');
  const w = await openAppWindow('http://localhost:8787/', { spawnImpl: fakeSpawn({ [chrome]: 'running' }), chromebook: false, fsExists: (p) => path.basename(p) === chrome, env: { KQE_APP_WINDOW: '1' } });
  assert.equal(w.how, 'app-window');
});

test('Chromebook: ChromeOS\'s Chrome is used (garcon), a Chrome inside the Linux container is skipped, the address is localhost', () => {
  if (os.platform() !== 'linux') return;
  const list = openers('http://localhost:8080/', { chromebook: true, fsExists: (p) => p === '/usr/bin/garcon-url-handler' || p === '/usr/bin/google-chrome', env: {} });
  assert.equal(list[0][0], '/usr/bin/garcon-url-handler');
  assert.ok(!list.some(([c, a]) => a[0]?.startsWith('--app=')), 'not the container\'s Chrome');
  assert.equal(localUrl(8080), 'http://localhost:8080/');
  assert.equal(CHROMEBOOK_PORTS[0], 8080);
  assert.ok(!CHROMEBOOK_PORTS.includes(8787), '8787 is not forwarded by ChromeOS');
  assert.equal(typeof isChromebookLinux(() => false), 'boolean');
  assert.equal(isChromebookLinux(() => false), false);
});

test('ChromeOS bridge 100.115.92.x: "this computer" on a Chromebook, never a Tailscale or Wi-Fi address', () => {
  assert.equal(isChromeOsBridgeIp('100.115.92.25'), true);
  assert.equal(isChromeOsBridgeIp('::ffff:100.115.93.1'), true);
  assert.equal(isTailscaleIp('100.115.92.25'), false);
  assert.equal(isTailscaleIp('100.101.5.9'), true);
  assert.equal(fromThisComputer('100.115.92.1', true), true);
  assert.equal(fromThisComputer('100.115.92.1', false), false, 'elsewhere it is just another address');
  assert.equal(fromThisComputer('192.168.1.9', true), false, 'a phone on Wi-Fi is never local');
  const a = addresses({ eth0: [{ address: '100.115.92.198', family: 'IPv4', internal: false }], tailscale0: [{ address: '100.90.1.2', family: 'IPv4', internal: false }] });
  assert.deepEqual(a.tailscale.map((x) => x.ip), ['100.90.1.2']);
  assert.deepEqual(a.lan, []);
});

test('Chromebook server: penguin.linux.test is accepted as this computer\'s name; the page knows its port', async () => {
  const s = createDesktopServer({ data: tmp(), port: 0, httpsPort: 0, chromebook: true, tailscale: { installed: false, running: false } });
  const { port } = await s.listen({ host: '127.0.0.1' });
  try {
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /"chromebook":true/);
    assert.match(html, new RegExp(`"port":${port}`));
    const r = await fetch(`http://127.0.0.1:${port}/desktop/api/lease`, { headers: { host: `penguin.linux.test:${port}`, 'x-kqe-desktop': '1' } });
    assert.equal(r.status, 200);
    assert.equal(s.info().chromebook, true);
  } finally { await s.close(); }
});

test('Chromebook opened as penguin.linux.test (no encryption there) → one-click fix to localhost + port-forwarding steps', () => {
  const ctx = fixContext({}, { location: { hostname: 'penguin.linux.test', protocol: 'http:', port: '8080' }, navigator: { userAgent: 'CrOS' }, KQE_DESKTOP: { chromebook: true, port: 8080, local: true, os: 'linux' } });
  const f = diagnose(Object.assign(new Error('Secure storage needs HTTPS (GitHub Pages is) or localhost.'), { code: 'nocrypto' }), ctx);
  assert.equal(f.id, 'chromebook-localhost');
  assert.equal(f.actions[0].go, 'url:http://localhost:8080/');
  assert.ok(f.steps.some((x) => /Port forwarding/.test(x)));
  assert.match(read('js/app.js'), /KQE_DESKTOP\?\.chromebook && window\.isSecureContext === false/);
});

test('start problem: shown as a page with numbered fixes (and logged), because a double-clicked app has no terminal', async () => {
  const data = tmp(); let opened = '';
  const errs = console.error; console.error = () => {};
  try { await showFatal({ data, title: 'Kalshi Quant could not start', why: 'Ports busy.', steps: ['Close other copies.', 'Start with `KalshiQuant --port 9100`.'], detail: 'EADDRINUSE' }, { open: async (u) => { opened = u; } }); } finally { console.error = errs; }
  const page = fs.readFileSync(path.join(data, 'START-PROBLEM.html'), 'utf8');
  assert.match(page, /could not start/);
  assert.match(page, /<li>Close other copies\.<\/li>/);
  assert.match(page, /<code>KalshiQuant --port 9100<\/code>/);
  assert.match(page, /kalshi-quant\.log/);
  assert.match(opened, /^file:\/\/.*START-PROBLEM\.html$/);
  assert.equal(logPath('/x'), path.join('/x', 'kalshi-quant.log'));
});

test('the program from source: starts with NO browser command available, stays up, logs, serves the app', async () => {
  if (os.platform() === 'win32') return;
  const data = tmp(); const port = 19000 + Math.floor(Math.random() * 400) * 2;
  const p = spawn(process.execPath, [new URL('../desktop/server.mjs', import.meta.url).pathname, '--data', data, '--port', String(port)], { env: { HOME: data, PATH: '/kqe-nonexistent', XDG_CONFIG_HOME: data, KQE_APP_BROWSER: 'none' }, stdio: 'ignore' });
  try {
    let ok = false;
    for (let i = 0; i < 40 && !ok && p.exitCode === null; i++) { await new Promise((r) => setTimeout(r, 250)); try { ok = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).ok; } catch { /* not yet */ } }
    assert.ok(ok, 'answers /health');
    const readLog = () => { try { return fs.readFileSync(path.join(data, 'kalshi-quant.log'), 'utf8'); } catch { return ''; } };
    for (const end = Date.now() + 20_000; Date.now() < end && p.exitCode === null && !/Could not open a browser|Opened http/.test(readLog()); ) await new Promise((r) => setTimeout(r, 50)); // until every opener has had its turn
    assert.equal(p.exitCode, null, 'still running after every way to open a browser failed');
    const log = readLog();
    assert.match(log, /--- start:/);
    assert.match(log, /is running on/);
    assert.match(log, /Could not open a browser by itself .*Open http:\/\/localhost:\d+\//);
  } finally { p.kill(); }
});

test('Linux starter script: makes the program runnable (unzip may drop the mark), checks the CPU, explains failures', () => {
  const sh = read('desktop/assets/start-kalshi-quant.sh');
  for (const x of ['chmod +x ./KalshiQuant', 'uname -m', 'Exec format error', 'kalshi-quant.log', 'read -r']) assert.ok(sh.includes(x), x);
  assert.match(read('desktop/build.mjs'), /assets', 'start-kalshi-quant\.sh'/);
  if (os.platform() !== 'win32') {
    const d = tmp(); fs.copyFileSync(new URL('../desktop/assets/start-kalshi-quant.sh', import.meta.url), path.join(d, 'start-kalshi-quant.sh'));
    fs.writeFileSync(path.join(d, 'KalshiQuant'), '#!/bin/sh\necho started "$@"\n', { mode: 0o644 }); // NOT executable, like after a lossy unzip
    const out = require_('child_process').execFileSync('sh', [path.join(d, 'start-kalshi-quant.sh'), '--x'], { encoding: 'utf8' });
    assert.match(out, /started --x/);
    assert.ok(fs.statSync(path.join(d, 'KalshiQuant')).mode & 0o100, 'now executable');
  }
});

test('Linux shortcut: opens from the app menu without a terminal, in the right folder', () => {
  if (os.platform() !== 'linux') return;
  const home = tmp(); const old = { ...process.env };
  process.env.XDG_DATA_HOME = path.join(home, 'share'); process.env.HOME = home;
  try {
    const made = makeShortcuts('/opt/kq/KalshiQuant', '/opt/kq/www/icons/icon-512.png');
    const entry = fs.readFileSync(made[0], 'utf8');
    for (const x of ['Exec="/opt/kq/KalshiQuant"', 'Path=/opt/kq', 'Terminal=false', 'Name=Kalshi Quant']) assert.ok(entry.includes(x), x);
  } finally { process.env.XDG_DATA_HOME = old.XDG_DATA_HOME; process.env.HOME = old.HOME; if (old.XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME; }
});

test('desktop workflow: Linux builds are started on a bare Debian 12 (Chromebook) with no browser before release', () => {
  const wf = read('.github/workflows/desktop.yml');
  for (const x of ['debian:bookworm-slim', 'Installed to', 'is running on', 'actions/checkout@v5', 'actions/setup-node@v5']) assert.ok(wf.includes(x), x);
  assert.ok(!/@v4\b/.test(wf), 'no deprecated Node-20 action versions');
});

import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
