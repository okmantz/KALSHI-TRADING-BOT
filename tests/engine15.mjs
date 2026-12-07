// tests/engine15.mjs — v6: watch & steer from the phone; complete trade records.
//   • the snapshot is sealed with the account key: the relay sees ciphertext, another key cannot read it or send commands
//   • commands are fresh-only and never applied twice
//   • the desktop program relays the snapshot and commands, and a watching phone cannot overwrite the live device's view
//   • every finished trade records the market's result, how it ended and whether it was a learning bet
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seal, unseal, createMirror, buildSnapshot, CMD_MAX_AGE_MS } from '../js/mirror.js';
import { createDesktopServer } from '../desktop/server.mjs';
import { Ledger } from '../js/portfolio.js';
import { tradeRows, flattenTrade } from '../js/trades.js';

const tests = []; let passed = 0, failed = 0;
const test = (n, f) => tests.push([n, f]);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kqe-mirror-'));
const newKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

test('mirror crypto: round trip with the account key; a different key cannot open it; tampering is detected', async () => {
  const k1 = await newKey(), k2 = await newKey();
  const box = await seal(k1, { equity: 61.5, open: [{ t: 'NYC high 70-71°F' }] });
  // compare the DECODED bytes: the text form is base64 + a '.' separator, where a short plaintext like "NYC" or "61.5" can appear by chance (about 1 run in thousands)
  const raw = box.split('.').map((x) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1')).join('');
  assert.ok(!raw.includes('61.5') && !raw.includes('NYC') && !raw.includes('equity'), 'ciphertext only');
  assert.deepEqual(await unseal(k1, box), { equity: 61.5, open: [{ t: 'NYC high 70-71°F' }] });
  await assert.rejects(unseal(k2, box));
  const [iv, ct] = box.split('.');
  const bad = iv + '.' + (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
  await assert.rejects(unseal(k1, bad));
});

test('mirror: phone reads the trading device; commands are sealed, fresh-only and applied once', async () => {
  const k = await newKey(), other = await newKey();
  let t = 1_000_000;
  let store = null, cmds = [];
  const fetchImpl = async (url, o = {}) => {
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (url.endsWith('/cmd')) { cmds.push(JSON.parse(o.body).box); return ok({ ok: true }); }
    if (o.method === 'POST') { store = JSON.parse(o.body); const out = cmds; cmds = []; return ok({ ok: true, cmds: out }); }
    return ok(store ? { ...store, at: t } : { box: null });
  };
  const pc = createMirror({ key: k, url: 'x/mirror', device: 'pc', fetchImpl, now: () => t });
  const phone = createMirror({ key: k, url: 'x/mirror', device: 'phone', fetchImpl, now: () => t });
  const intruder = createMirror({ key: other, url: 'x/mirror', device: 'lan', fetchImpl, now: () => t });
  assert.equal(await phone.read(), null);
  await pc.publish({ equity: 60.01, mode: 'live' });
  const seen = await phone.read();
  assert.equal(seen.equity, 60.01); assert.equal(seen.from, 'pc');
  assert.deepEqual(await intruder.read(), { foreign: true }, 'another account cannot read it');
  await phone.send('pause'); await intruder.send('stop');
  const got = await pc.publish({ equity: 60.01 });
  assert.deepEqual(got.map((c) => c.cmd), ['pause'], 'only the account\'s own command is accepted');
  // replay: the same sealed command again is ignored; an old one too
  await phone.send('resume'); const box = cmds[0];
  assert.deepEqual((await pc.publish({})).map((c) => c.cmd), ['resume']);
  cmds.push(box); assert.deepEqual(await pc.publish({}), [], 'a replayed command is ignored');
  await phone.send('stop'); t += CMD_MAX_AGE_MS + 1;
  assert.deepEqual(await pc.publish({}), [], 'a stale command is ignored');
  await assert.rejects(phone.send('sell-everything'), /unknown command/);
});

test('desktop program relays the snapshot; while live is armed elsewhere a watching phone cannot overwrite it', async () => {
  const s = createDesktopServer({ data: tmp(), port: 0, httpsPort: 0, tailscale: { installed: false, running: false } });
  const { port } = await s.listen({ host: '127.0.0.1' });
  const H = { 'content-type': 'application/json', 'x-kqe-desktop': '1', host: `localhost:${port}` };
  const call = (p, method = 'GET', body) => fetch(`http://127.0.0.1:${port}/desktop/api/${p}`, { method, headers: H, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
  try {
    assert.equal((await call('mirror')).j.box, null);
    assert.equal((await fetch(`http://127.0.0.1:${port}/desktop/api/mirror`)).status, 403, 'the app header is required');
    assert.equal((await call('mirror', 'POST', { device: 'pc', box: 'AAA.BBB' })).status, 200);
    assert.equal((await call('mirror')).j.box, 'AAA.BBB');
    assert.equal((await call('mirror/cmd', 'POST', { device: 'phone', box: 'CMD.1' })).status, 200);
    assert.deepEqual((await call('mirror', 'POST', { device: 'pc', box: 'AAA.CCC' })).j.cmds, ['CMD.1']);
    assert.deepEqual((await call('mirror', 'POST', { device: 'pc', box: 'AAA.CCC' })).j.cmds, [], 'delivered once');
    // the computer arms live → only it may publish
    assert.equal((await call('lease', 'POST', { device: 'pc', label: 'the computer' })).status, 200);
    assert.equal((await call('mirror', 'POST', { device: 'phone', box: 'X.Y' })).status, 409);
    assert.equal((await call('mirror')).j.box, 'AAA.CCC');
    assert.equal((await call('mirror', 'POST', { device: 'pc' })).status, 400);
  } finally { await s.close(); }
});

test('snapshot carries what the phone needs — balance, open bets, finished trades with result — and no secrets', () => {
  const L = new Ledger({ bankroll: 60, mode: 'live' });
  L.buy({ ticker: 'KXHIGHNY-26DEC05-B70', side: 'yes', count: 3, price: 0.4, fee: 0.05, ts: 1, meta: { family: 'weather', category: 'Weather', event: 'KXHIGHNY-26DEC05', title: 'NYC high 70–71°F', closeMs: 2, tag: 'learning' } });
  L.buy({ ticker: 'KXBTCD-X', side: 'no', count: 2, price: 0.3, fee: 0.03, ts: 1, meta: { family: 'crypto', category: 'Crypto', event: 'KXBTCD', title: 'BTC above 100k', closeMs: 2 } });
  L.settle('KXHIGHNY-26DEC05-B70', 'yes', 10);
  const engine = { ledger: L, markets: new Map(), predByTicker: new Map(), s: { autoTrade: true, keyId: 'SECRET-KEY-ID' }, running: true, logs: [{ ts: 1, level: 'info', text: 'hello' }], now: () => 20, getState: () => ({ snap: L.snapshot(new Map(), 20) }) };
  const sn = buildSnapshot(engine, { mode: 'live', label: 'the computer', env: 'prod', armed: true });
  assert.equal(sn.open.length, 1); assert.equal(sn.recent.length, 1);
  assert.equal(sn.recent[0].st, 'won'); assert.equal(sn.recent[0].tag, 'learning'); assert.ok(sn.recent[0].p > 0);
  assert.equal(sn.wins, 1); assert.ok(Number.isFinite(sn.equity) && Number.isFinite(sn.cash));
  assert.ok(!JSON.stringify(sn).includes('SECRET'), 'no keys in the snapshot');
  const flat = flattenTrade(tradeRows(engine).find((r) => r.status === 'won'));
  assert.equal(flat.market_result, 'YES');
  assert.equal(flat.how_it_ended, 'settled');
  assert.match(flat.bet_type, /learning bet/);
  for (const k of ['contracts', 'entry_price', 'cost_usd', 'fees_usd', 'pnl_usd', 'roi_pct', 'opened', 'closed', 'model']) assert.ok(k in flat, k);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n     ', (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n      ')); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
