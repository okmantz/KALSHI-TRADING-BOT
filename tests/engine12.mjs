// tests/engine12.mjs — v5.0: the desktop app (desktop/server.mjs) and the "How to fix" layer.
//   • the program serves the dashboard and tells it it runs in the desktop app; relays signed Kalshi requests unchanged;
//     keeps an encrypted account copy so a second device (phone) signs in with the same email + password; lets ONE device trade live
//   • HTTPS certificate covers this computer's addresses; guarded endpoints refuse other websites; no file outside the app is served
//   • the engine sends signed requests through the desktop relay when it runs inside the desktop app
//   • every error maps to a plain-words fix with a button to the right place
// Everything runs offline: "Kalshi" is a fake answering on the relay.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { generateKeyPairSync } from 'node:crypto';
import { createDesktopServer, findWww } from '../desktop/server.mjs';
import { makeSelfSigned, certInfo, ensureCert } from '../desktop/lib/cert.mjs';
import { fileKV } from '../desktop/lib/kvfile.mjs';
import { qrSvg, qrText } from '../desktop/lib/qr.mjs';
import { addresses, isTailscaleIp, tailscaleStatus } from '../desktop/lib/net.mjs';
import { phonePage } from '../desktop/lib/phonepage.mjs';
import { createAccounts } from '../js/accounts.js';
import { linkAccountsToDesktop } from '../js/desktoplink.js';
import { diagnose, isNoise, osClockSteps } from '../js/fixit.js';
import { desktopUrl, deviceLabel, LeaseError } from '../js/desktop.js';
import { KalshiError } from '../js/kalshi.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m }; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kqe-desk-'));
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** a desktop server on random ports with a fake Kalshi behind the relay */
async function server(extra = {}) {
  const seen = [];
  const fakeKalshi = async (url, init = {}) => {
    const h = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
    seen.push({ url: String(url), method: init.method, sig: h.get('kalshi-access-signature'), key: h.get('kalshi-access-key'), body: init.body ? String(init.body) : '' });
    if (/\/portfolio\/balance/.test(String(url))) return h.get('kalshi-access-signature') ? new Response(JSON.stringify({ balance: 1501, balance_dollars: '15.01' }), { status: 200, headers: { 'content-type': 'application/json', date: new Date().toUTCString() } }) : new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
    return new Response(JSON.stringify({ markets: [], cursor: '' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const s = createDesktopServer({ data: tmp(), port: 0, httpsPort: 0, fetchImpl: fakeKalshi, tailscale: { installed: true, running: true, ip: '100.88.1.2', dnsName: 'box.tail1.ts.net', serveUrl: '' }, ...extra });
  const { port, httpsPort } = await s.listen({ host: '127.0.0.1' });
  return { s, port, httpsPort, base: `http://127.0.0.1:${port}`, seen };
}
const get = async (url, o) => { const r = await fetch(url, o); return { status: r.status, text: await r.text(), headers: r.headers }; };

// ---------------------------------------------------------------------------------------------------- the program itself
test('serves the dashboard and marks it as the desktop app; health + relay health answer', async () => {
  const { s, base } = await server();
  try {
    const idx = await get(base + '/');
    assert.equal(idx.status, 200);
    const m = idx.text.match(/window\.KQE_DESKTOP=(\{[^<]*\});/);
    assert.ok(m, 'KQE_DESKTOP injected');
    const cfg = JSON.parse(m[1]);
    assert.equal(cfg.relay, 'kalshi'); assert.equal(cfg.sync, 'sync'); assert.equal(cfg.local, true);
    assert.ok(idx.text.indexOf('KQE_DESKTOP') < idx.text.indexOf('js/app.js'), 'injected before the app script runs');
    assert.equal(JSON.parse((await get(base + '/health')).text).app, 'kalshi-quant');
    assert.equal(JSON.parse((await get(base + '/kalshi/health')).text).relay, 'kalshi');
    assert.equal((await get(base + '/js/app.js')).status, 200);
    assert.match((await get(base + '/css/app.css')).headers.get('content-type'), /text\/css/);
  } finally { await s.close(); }
});

test('never serves files outside the app or hidden / internal files', async () => {
  const { s, base } = await server();
  try {
    const raw = (p) => new Promise((ok) => http.request({ host: '127.0.0.1', port: new URL(base).port, path: p }, (res) => { res.resume(); ok(res.statusCode); }).end());
    for (const p of ['/../../etc/passwd', '/..%2f..%2fetc%2fpasswd', '/js/..%2f..%2f..%2fetc/hosts', '/%2egit/config']) assert.equal(await raw(p), 404, p);
    for (const p of ['/.git/config', '/.env', '/desktop/server.mjs', '/app/kqe-release.keystore', '/tests/run.mjs', '/scripts/setup.mjs', '/nope.html']) {
      assert.equal((await get(base + p)).status, 404, p);
    }
  } finally { await s.close(); }
});

test('relay: signed requests reach Kalshi unchanged (prod and practice hosts), nothing else is forwarded', async () => {
  const { s, base, seen } = await server();
  try {
    const r = await get(base + '/kalshi/trade-api/v2/portfolio/balance', { headers: { 'kalshi-access-key': 'k1', 'kalshi-access-signature': 'sig', 'kalshi-access-timestamp': '1', cookie: 'secret=1' } });
    assert.equal(r.status, 200); assert.equal(JSON.parse(r.text).balance, 1501);
    assert.equal(seen[0].url, 'https://external-api.kalshi.com/trade-api/v2/portfolio/balance');
    assert.equal(seen[0].sig, 'sig'); assert.equal(seen[0].key, 'k1');
    await get(base + '/kalshi/demo/trade-api/v2/markets?limit=1');
    assert.equal(seen[1].url, 'https://external-api.demo.kalshi.co/trade-api/v2/markets?limit=1');
    const post = await get(base + '/kalshi/trade-api/v2/portfolio/orders', { method: 'POST', headers: { 'content-type': 'application/json', 'kalshi-access-signature': 's' }, body: '{"ticker":"X"}' });
    assert.equal(post.status, 200); assert.equal(seen[2].method, 'POST'); assert.equal(seen[2].body, '{"ticker":"X"}');
    assert.equal((await get(base + '/kalshi/etc/passwd')).status, 404, 'only Kalshi API paths');
    assert.equal(r.headers.get('access-control-allow-origin'), null, 'no CORS: other websites cannot use the relay');
  } finally { await s.close(); }
});

test('engine inside the desktop app: signed balance request goes through the desktop relay (practice + real)', async () => {
  const { s, base, seen } = await server();
  const saved = { window: globalThis.window, location: globalThis.location, KQE_DESKTOP: globalThis.KQE_DESKTOP };
  try {
    globalThis.window = globalThis; globalThis.location = { href: base + '/', hostname: '127.0.0.1', protocol: 'http:' };
    globalThis.KQE_DESKTOP = { relay: 'kalshi', sync: 'sync', api: 'desktop/api', local: true };
    const { Engine } = await import('../js/engine.js');
    const { MemStore } = await import('../js/store.js');
    const { DEFAULTS } = await import('../js/config.js');
    for (const env of ['prod', 'demo']) {
      const st = structuredClone(DEFAULTS); st.env = env; st.mode = 'live';
      const eng = new Engine({ settings: st, store: new MemStore() });
      await eng.init();
      await eng.setSigner('key-123', PEM);
      assert.equal(eng.client.proxy, base + '/kalshi', 'relay address from the page');
      const b = await eng.client.balance();
      assert.equal(Number(b.balance_dollars), 15.01);
    }
    assert.ok(seen.some((x) => x.url.startsWith('https://external-api.kalshi.com/trade-api/v2/portfolio/balance') && x.sig && x.key === 'key-123'));
    assert.ok(seen.some((x) => x.url.startsWith('https://external-api.demo.kalshi.co/trade-api/v2/portfolio/balance') && x.sig));
  } finally {
    await s.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  }
});

test('desktop relay unreachable → message names the desktop program, fix sheet says how to restart it', async () => {
  const { KalshiClient } = await import('../js/kalshi.js');
  const saved = { window: globalThis.window, KQE_DESKTOP: globalThis.KQE_DESKTOP };
  try {
    globalThis.window = globalThis; globalThis.KQE_DESKTOP = { local: true };
    const c = new KalshiClient({ proxy: 'http://127.0.0.1:1/kalshi', fetchImpl: async () => { throw new TypeError('Failed to fetch'); }, rps: 1000 });
    let err; try { await c.get('/markets'); } catch (e) { err = e; }
    assert.match(err.message, /desktop program/);
    const f = diagnose(err, { desktop: true, desktopLocal: true });
    assert.equal(f.id, 'desktop-unreachable');
    assert.match(f.steps.join(' '), /Start Kalshi Quant again/);
    const ph = diagnose(err, { desktop: true, desktopLocal: false });
    assert.match(ph.steps.join(' '), /same Wi-Fi/); assert.match(ph.steps.join(' '), /Tailscale/);
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
});

test('live lease: one device at a time, take-over with force, the other device notices on its next heartbeat', async () => {
  const { s, base } = await server();
  const saved = { location: globalThis.location, window: globalThis.window, KQE_DESKTOP: globalThis.KQE_DESKTOP };
  try {
    globalThis.window = globalThis; globalThis.location = { href: base + '/' }; globalThis.KQE_DESKTOP = { api: 'desktop/api' };
    const { createLease } = await import('../js/desktop.js');
    const pc = createLease({ id: 'pc', label: 'the computer' }), phone = createLease({ id: 'ph', label: 'an iPhone' });
    await pc.claim('prod');
    await assert.rejects(phone.claim('prod'), (e) => e instanceof LeaseError && /the computer/.test(e.message) && e.lease.label === 'the computer');
    assert.equal(await pc.beat('prod'), true);
    await phone.claim('prod', { force: true });
    const r = await pc.beat('prod');
    assert.notEqual(r, true); assert.equal(r.label, 'an iPhone');
    assert.equal((await pc.peek()).device, 'ph');
    await phone.release();
    assert.equal(await pc.peek(), null);
    await pc.claim('prod'); // free again
    const f = diagnose(new LeaseError('Live trading is already running on an iPhone. Only one device may trade live at a time', { label: 'an iPhone' }), {});
    assert.equal(f.id, 'lease'); assert.ok(f.actions.some((a) => a.go === 'action:takeover'));
  } finally { await s.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
});

test('guarded endpoints: refuse requests without the app header or from an unknown host name (other websites, DNS rebinding)', async () => {
  const { s, port } = await server();
  try {
    const call = (headers) => new Promise((ok) => { const req = (require_http()).request({ host: '127.0.0.1', port, path: '/desktop/api/lease', method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => { res.resume(); ok(res.statusCode); }); req.end('{"device":"x"}'); });
    assert.equal(await call({}), 403, 'no header');
    assert.equal(await call({ 'x-kqe-desktop': '1', host: 'evil.example.com' }), 403, 'foreign host name');
    assert.equal(await call({ 'x-kqe-desktop': '1', host: `localhost:${port}` }), 200);
    assert.equal(await call({ 'x-kqe-desktop': '1', host: 'box.tail1.ts.net' }), 200, 'Tailscale name is fine');
  } finally { await s.close(); }
});
import http from 'node:http';
const require_http = () => http;

test('phone over plain http is sent to https (WebCrypto needs it); https serves the same app with the certificate', async () => {
  const { s, port, httpsPort } = await server();
  try {
    // simulate a phone: connect from a non-loopback address is not possible in a test, so check the https side and the redirect rule's input
    const body = await new Promise((ok, bad) => https.get({ host: '127.0.0.1', port: httpsPort, path: '/', rejectUnauthorized: false }, (res) => { const cert = res.socket.getPeerCertificate(); let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => ok({ d, cert })); }).on('error', bad));
    assert.match(body.d, /KQE_DESKTOP/);
    assert.match(body.d, /"https":true/);
    assert.match(String(body.cert.subjectaltname), /IP Address:127\.0\.0\.1/);
    assert.match(String(body.cert.subjectaltname), /100\.88\.1\.2/, 'Tailscale address covered');
    assert.match(read('desktop/server.mjs'), /res\.writeHead\(302, \{ location: `https:\/\/\$\{host\}:\$\{httpsPort\}/);
    assert.ok(port > 0);
  } finally { await s.close(); }
});

test('info + phone page: Wi-Fi and Tailscale addresses, QR codes, fixes for firewall / guest Wi-Fi / no Tailscale', async () => {
  const { s, base, httpsPort } = await server();
  try {
    const inf = JSON.parse((await get(base + '/desktop/api/info')).text);
    assert.equal(inf.app, 'kalshi-quant');
    assert.deepEqual(inf.urls.tailscale, [`https://100.88.1.2:${httpsPort}/`]);
    assert.ok(inf.urls.wifi.every((u) => u.startsWith('https://')));
    const page = (await get(base + '/phone')).text;
    assert.match(page, /<svg[^>]*viewBox/); assert.match(page, /Tailscale/); assert.match(page, /Sign in with the same email and password/);
    assert.match(page, /Get a trusted Tailscale address/);
    const fake = { ...inf, os: 'win32', urls: { ...inf.urls, wifi: ['https://192.168.1.5:8788/'] } };
    const w = phonePage(fake);
    assert.match(w, /Allow an app through Windows Firewall/); assert.match(w, /guest/); assert.match(w, /Proceed to 192\.168\.1\.5:8788/);
    const none = phonePage({ ...inf, tailscale: { installed: false }, urls: { ...inf.urls, wifi: [] } });
    assert.match(none, /tailscale\.com\/download/); assert.match(none, /not on a Wi-Fi/);
    const svg = await get(base + '/desktop/api/qr.svg?u=' + encodeURIComponent('https://192.168.1.5:8788/'));
    assert.equal(svg.status, 200); assert.match(svg.text, /^<svg/);
    assert.equal((await get(base + '/desktop/api/qr.svg?u=javascript:alert(1)')).status, 400);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------------------- same account on the phone
/** wait for the debounced (400 ms) copy to the program to actually land, however slow the machine is */
async function mirrored(acc, since) {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const st = acc.desktopSync.status;
    if (st.state === 'synced' && st.at >= since + 300) return;
  }
  assert.fail('the account was not copied to the program: ' + JSON.stringify(acc.desktopSync.status));
}
test('phone signs in with the same email + password: account and Kalshi key come over from the computer, encrypted', async () => {
  const { s, base } = await server();
  try {
    const url = base + '/sync', iter = 1000;
    const pcStore = memStorage(), phoneStore = memStorage();
    const pc = linkAccountsToDesktop(createAccounts({ storage: pcStore, session: memStorage(), iter }), { url, storage: pcStore, iter });
    const phone = linkAccountsToDesktop(createAccounts({ storage: phoneStore, session: memStorage(), iter }), { url, storage: phoneStore, iter });
    const sess = await pc.create('Owen@Example.com', 'Correct-Horse-9', { remember: true });
    const t1 = Date.now();
    await pc.writeVault(sess, { keyId: 'key-abc', pem: PEM });
    await mirrored(pc, t1); // the mirror is debounced
    // the program holds ciphertext only
    const stored = JSON.stringify(s._kv._dump());
    assert.ok(!stored.includes('key-abc') && !stored.includes('BEGIN PRIVATE KEY') && !stored.includes('Correct-Horse-9'));
    // phone: nothing on this device yet → sign in pulls it
    const ps = await phone.signIn('owen@example.com', 'Correct-Horse-9', { remember: true });
    const v = await phone.readVault(ps);
    assert.equal(v.keyId, 'key-abc'); assert.equal(v.pem, PEM);
    // wrong password on the phone: refused, nothing imported for a new email
    await assert.rejects(phone.signIn('owen@example.com', 'wrong-password-1'), /incorrect/);
    // key changed on the phone → the computer gets it on its next restore
    const t2 = Date.now();
    await phone.writeVault(ps, { keyId: 'key-NEW', pem: PEM });
    await mirrored(phone, t2);
    const again = await pc.restore();
    assert.equal((await pc.readVault(again)).keyId, 'key-NEW');
    // creating the same email on the phone with ANOTHER password is refused with the fix in the message
    const phone2Store = memStorage();
    const phone2 = linkAccountsToDesktop(createAccounts({ storage: phone2Store, session: memStorage(), iter }), { url, storage: phone2Store, iter });
    await assert.rejects(phone2.create('owen@example.com', 'Other-Password-77'), /already has an account on your computer/);
    // ... and with the SAME password, "create" just signs in to the existing account (no second, different account)
    const same = await phone2.create('owen@example.com', 'Correct-Horse-9');
    assert.equal((await phone2.readVault(same)).keyId, 'key-NEW');
  } finally { await s.close(); }
});

test('password change on one device: the program copy follows, the other device signs in with the NEW password', async () => {
  const { s, base } = await server();
  try {
    const url = base + '/sync', iter = 1000;
    const a = memStorage(), b = memStorage();
    const pc = linkAccountsToDesktop(createAccounts({ storage: a, session: memStorage(), iter }), { url, storage: a, iter });
    const ph = linkAccountsToDesktop(createAccounts({ storage: b, session: memStorage(), iter }), { url, storage: b, iter });
    const s1 = await pc.create('a@b.co', 'First-Password-1');
    const t1 = Date.now();
    await pc.writeVault(s1, { keyId: 'k1', pem: 'x' }); await mirrored(pc, t1);
    await pc.changePassword(s1, 'First-Password-1', 'Second-Password-2');
    const p = await ph.signIn('a@b.co', 'Second-Password-2');
    assert.equal((await ph.readVault(p)).keyId, 'k1');
  } finally { await s.close(); }
});

test('program not running: account still works on this device (made locally, mirrored later)', async () => {
  const st = memStorage();
  const acc = linkAccountsToDesktop(createAccounts({ storage: st, session: memStorage(), iter: 1000 }), { url: 'http://127.0.0.1:1/sync', storage: st, iter: 1000 });
  const s1 = await acc.create('x@y.co', 'Good-Password-1');
  assert.ok(s1.id);
  assert.equal(acc.desktopSync.status.state, 'error');
  const s2 = await acc.signIn('x@y.co', 'Good-Password-1');
  assert.equal(s2.id, s1.id);
});

// ---------------------------------------------------------------------------------------------------- building blocks
test('certificate: valid X.509 for the names given, reused until the names change, then remade', async () => {
  const c = makeSelfSigned(['localhost', '127.0.0.1', '192.168.4.20', 'box.tail1.ts.net']);
  const i = certInfo(c.cert);
  assert.deepEqual(i.names, ['localhost', '127.0.0.1', '192.168.4.20', 'box.tail1.ts.net']);
  assert.ok(i.validTo > Date.now() + 800 * 86_400_000);
  const dir = tmp();
  const a = ensureCert(dir, ['localhost', '127.0.0.1']);
  const b = ensureCert(dir, ['localhost', '127.0.0.1']);
  assert.equal(a.fresh, true); assert.equal(b.fresh, false); assert.equal(a.fingerprint, b.fingerprint);
  const c2 = ensureCert(dir, ['localhost', '127.0.0.1', '192.168.9.9']);
  assert.equal(c2.fresh, true); assert.notEqual(c2.fingerprint, a.fingerprint);
  // a TLS client that trusts it can connect (proves the DER is right)
  const srv = https.createServer({ cert: c.cert, key: c.key }, (q, r) => r.end('ok'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const body = await new Promise((ok, bad) => https.get({ host: '127.0.0.1', port: srv.address().port, ca: c.cert }, (res) => { let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => ok(d)); }).on('error', bad));
  srv.close();
  assert.equal(body, 'ok');
});

test('file store: account copies survive a restart; rate-limit counters do not', async () => {
  const p = path.join(tmp(), 'kv.json');
  const kv = fileKV(p);
  await kv.put('acct:1', '{"a":1}'); await kv.put('fail:1', '3', { expirationTtl: 900 });
  const kv2 = fileKV(p);
  assert.deepEqual(await kv2.get('acct:1', 'json'), { a: 1 });
  assert.equal(await kv2.get('fail:1'), null);
  let t = 0; const kv3 = fileKV(path.join(tmp(), 'k.json'), () => t);
  await kv3.put('rate:x', '1', { expirationTtl: 60 }); t = 61_000; assert.equal(await kv3.get('rate:x'), null);
});

test('addresses: picks the real Wi-Fi over virtual adapters; Tailscale range recognised', () => {
  const a = addresses({
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.0.1', internal: false }],
    docker0: [{ family: 'IPv4', address: '172.17.0.1', internal: false }],
    'Wi-Fi': [{ family: 'IPv4', address: '192.168.1.44', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
    Tailscale: [{ family: 'IPv4', address: '100.101.1.2', internal: false }],
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  });
  assert.equal(a.lan[0].ip, '192.168.1.44');
  assert.deepEqual(a.tailscale.map((x) => x.ip), ['100.101.1.2']);
  assert.ok(isTailscaleIp('100.64.0.1') && isTailscaleIp('100.127.255.1') && !isTailscaleIp('100.128.0.1') && !isTailscaleIp('192.168.1.1'));
});

test('tailscale status: installed+running with a serve address / not installed / installed but signed out', async () => {
  const fake = (map) => async (bin, args) => map[args.join(' ')] || { ok: false, stdout: '', stderr: '', err: { code: 'ENOENT' } };
  const run = await tailscaleStatus(8787, fake({
    'status --json': { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail1.ts.net.', TailscaleIPs: ['100.88.1.2', 'fd7a::1'] } }) },
    'serve status --json': { ok: true, stdout: JSON.stringify({ Web: { 'box.tail1.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } } } }) },
  }));
  assert.deepEqual([run.installed, run.running, run.ip, run.dnsName, run.serveUrl], [true, true, '100.88.1.2', 'box.tail1.ts.net', 'https://box.tail1.ts.net']);
  assert.equal((await tailscaleStatus(8787, fake({}))).installed, false);
  const off = await tailscaleStatus(8787, fake({ 'status --json': { ok: false, stdout: '', stderr: 'Logged out.', err: { message: 'exit 1' } } }));
  assert.equal(off.installed, true); assert.equal(off.running, false); assert.match(off.error, /Logged out/);
});

test('QR codes: SVG for the page and text for the console window', () => {
  const svg = qrSvg('https://192.168.1.5:8788/');
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/); assert.match(svg, /<path d="M/);
  const txt = qrText('https://192.168.1.5:8788/').split('\n');
  assert.ok(txt.length > 10 && txt.every((l) => l.length === txt[0].length));
});

test('page-relative addresses work at the root and behind a sub-path', () => {
  assert.equal(desktopUrl('kalshi', { href: 'http://localhost:8787/#home' }), 'http://localhost:8787/kalshi');
  assert.equal(desktopUrl('sync', { href: 'https://box.tail1.ts.net/app/index.html?x=1' }), 'https://box.tail1.ts.net/app/sync');
  assert.equal(deviceLabel({ local: true, computer: 'OWEN-PC' }), 'the computer (OWEN-PC)');
  assert.equal(deviceLabel(null, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)'), 'an iPhone');
  assert.equal(deviceLabel(null, 'Mozilla/5.0 (Linux; Android 15)'), 'an Android phone');
});

test('findWww: the repo root has the app files', () => {
  const w = findWww('/nonexistent/bin/node');
  assert.ok(w && fs.existsSync(path.join(w, 'index.html')));
});

// ---------------------------------------------------------------------------------------------------- "How to fix"
test('every common error gets a specific fix with steps and a button to the right place', () => {
  const cases = [
    [new KalshiError('Kalshi GET /portfolio/balance → 401: INCORRECT_API_KEY_SIGNATURE', 401), 'badkey', 'wizard'],
    [new Error('Not signed in: add an API key ID and private key in Settings'), 'badkey', 'wizard'],
    ['could not read the key: DataError', 'pem', 'wizard'],
    [new Error("this computer's clock is 41s off — Kalshi rejects signatures more than 30s out; fix the clock"), 'clock', 'reconnect'],
    [new KalshiError('Kalshi POST /portfolio/orders → 400: insufficient_balance', 400), 'balance', 'route:settings:risk'],
    ['Kalshi says the exchange is paused', 'paused', null],
    [new KalshiError('Kalshi GET /markets → 429: too many requests', 429), 'ratelimit', 'route:settings:markets'],
    ['kill switch: drawdown 31% ≥ 30%', 'kill', 'route:trades:controls'],
    ['live trading is not armed', 'notarmed', 'golive'],
    [Object.assign(new Error('No account with this email in this browser.'), { code: 'nouser' }), 'nouser', null],
    [Object.assign(new Error('That password is incorrect for this account'), { code: 'bad' }), 'password', null],
    [Object.assign(new Error('Secure storage needs HTTPS (GitHub Pages is) or localhost.'), { code: 'nocrypto' }), 'nocrypto', null],
    ['QuotaExceededError: storage full', 'storage', 'route:settings:data'],
    [new KalshiError('Network failure calling external-api.kalshi.com. Check your internet connection. (TypeError: Failed to fetch)', 0), 'offline', 'reconnect'],
    ['Kalshi GET /markets → 503: upstream', 'kalshi5xx', 'reconnect'],
    ['weird thing nobody expected', 'generic', 'reload'],
  ];
  for (const [err, id, go] of cases) {
    const f = diagnose(err, { browser: true, env: 'prod', os: 'win' });
    assert.equal(f.id, id, `${String(err.message || err)} → ${f.id}`);
    assert.ok(f.title && f.why && f.steps.length >= 1, id + ' has words');
    if (go) assert.ok(f.actions.some((a) => a.go === go), `${id} → ${go} (${JSON.stringify(f.actions)})`);
  }
});

test('the same error gets the fix that fits where the app runs', () => {
  const blocked = new KalshiError('Network failure calling external-api.kalshi.com. Web browsers are not allowed to send signed requests to Kalshi — use the desktop app (TypeError: Failed to fetch)', 0);
  assert.equal(diagnose(blocked, { browser: true }).id, 'blocked');
  assert.ok(diagnose(blocked, { browser: true }).actions.some((a) => a.go === 'url:desktop'));
  const nocrypto = Object.assign(new Error('Secure storage needs HTTPS'), { code: 'nocrypto' });
  assert.match(diagnose(nocrypto, { desktop: true }).steps.join(' '), /https:\/\//);
  assert.ok(diagnose(nocrypto, { desktop: true }).actions.some((a) => a.go === 'action:phone'));
  assert.match(diagnose(new KalshiError('x → 401', 401), { env: 'demo' }).actions.find((a) => a.go.startsWith('url:')).go, /demo\.kalshi\.co/);
  assert.match(osClockSteps('win').join(' '), /Sync now/);
  assert.match(osClockSteps('mac').join(' '), /Date & Time/);
  assert.ok(isNoise('ResizeObserver loop completed with undelivered notifications') && isNoise('') && !isNoise('TypeError: x is undefined'));
});

test('UI wiring: red notices carry "How to fix", crashes show a fix card, diagnostics rows have a fix button', () => {
  assert.match(read('js/ui.js'), /toast\.onFix/);
  assert.match(read('js/app.js'), /installFixIt\(A\)/);
  assert.match(read('js/app.js'), /pageError\(A, er\)/);
  assert.match(read('js/app.js'), /bootError\(e\)/);
  assert.match(read('js/pages2.js'), /fixButton\(A, new Error/);
  assert.match(read('js/pages2.js'), /desktopCard\(A\)/);
  assert.match(read('js/golive.js'), /lease\.claim/);
  assert.match(read('js/app.js'), /linkAccountsToDesktop\(accounts/);
  assert.match(read('sw.js'), /kalshi\|sync\|desktop/, 'service worker never caches live desktop requests');
});

test('desktop build files: workflow builds Windows, macOS, Linux and Chromebook after the tests pass', () => {
  const wf = read('.github/workflows/desktop.yml');
  for (const x of ['windows-latest', 'macos-latest', 'ubuntu-24.04', 'ubuntu-24.04-arm', 'needs: test', 'desktop/build.mjs', 'upload-artifact']) assert.ok(wf.includes(x), x);
  const b = read('desktop/build.mjs');
  for (const x of ['NODE_SEA_BLOB', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', 'Info.plist', 'codesign', 'esbuild']) assert.ok(b.includes(x), x);
  assert.ok(JSON.parse(read('package.json')).scripts.desktop, 'npm run desktop');
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
