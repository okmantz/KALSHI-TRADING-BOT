// tests/ui-golive.mjs — the whole "make it work" path on a phone-size screen, in the Android app (native HTTP), against a simulated Kalshi
// holding $15.01:  create account → connect key → choose Live → one guided sheet → Start live trading → armed, auto-trade on, running.
// Then: reload (stays signed in, key reloaded, re-armed by itself), click through every page (still connected and armed), app goes to the
// background and comes back (reconnects), "Test connection" works, "Reset to default" restores the sliders without touching the connection,
// and switching to Paper forgets the arming.
// usage: node tests/ui-golive.mjs  (needs playwright; skips cleanly without it)
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';

let chromium;
try { chromium = createRequire(process.env.PLAYWRIGHT_DIR ? process.env.PLAYWRIGHT_DIR.replace(/\/?$/, '/') : import.meta.url)('playwright').chromium; }
catch { try { chromium = (await import('playwright')).chromium; } catch { console.log('ui-golive: playwright not installed — skipped'); process.exit(0); } }
const chromePath = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
const PORT = 8098, shots = process.env.SHOTS || '/tmp/shots';
mkdirSync(shots, { recursive: true });
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' });
process.on('exit', () => { try { srv.kill(); } catch { /* already gone */ } });
await new Promise((r) => setTimeout(r, 800));
let ok = true; const errors = [];
const check = (c, m) => { console.log(c ? '  ✓' : '  ✗', m); if (!c) ok = false; };
let browser;
try { browser = await chromium.launch({ ...(chromePath ? { executablePath: chromePath } : {}), args: ['--no-sandbox'] }); }
catch (e) { console.log('ui-golive: no browser available — skipped (' + String(e.message).split('\n')[0] + ')'); srv.kill(); process.exit(0); }
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'content-type': 'application/json' };
let kalshiUp = true, signedCalls = 0;

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S918U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' });
await ctx.addInitScript(() => { window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }; });
await ctx.route('**/*', async (route) => {
  const req = route.request(), url = req.url();
  if (url.startsWith(`http://127.0.0.1:${PORT}`)) return route.continue();
  if (/kalshi\.co(m)?\//.test(url)) {
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (!kalshiUp) return route.abort('failed');
    if (req.headers()['kalshi-access-key']) signedCalls++;
    const p = new URL(url).pathname;
    const body = p.endsWith('/markets') ? { markets: [{ ticker: 'X', status: 'active' }], cursor: '' }
      : p.endsWith('/historical/cutoff') ? { market_settled_ts: '2026-10-05T00:00:00Z' }
        : p.endsWith('/exchange/status') ? { exchange_active: true, trading_active: true }
          : p.endsWith('/portfolio/balance') ? { balance: 1501, balance_dollars: '15.0100' }
            : p.endsWith('/portfolio/positions') ? { market_positions: [], event_positions: [], cursor: '' }
              : p.endsWith('/portfolio/fills') ? { fills: [], cursor: '' }
                : p.endsWith('/portfolio/orders') ? { orders: [], cursor: '' }
                  : p.endsWith('/portfolio/deposits') ? { deposits: [], cursor: '' }
                    : p.endsWith('/portfolio/withdrawals') ? { withdrawals: [], cursor: '' }
                      : p.endsWith('/portfolio/settlements') ? { settlements: [], cursor: '' } : {};
    return route.fulfill({ status: 200, headers: { ...CORS, date: new Date().toUTCString() }, body: JSON.stringify(body) });
  }
  return route.abort(); // weather / exchanges are not part of this test
});
const page = await ctx.newPage();
await page.addInitScript(() => { try { localStorage.setItem('kqe.tour.off', '1'); } catch { /* no storage */ } }); // the guided tour is exercised in ui-smoke
page.on('pageerror', (e) => errors.push(e.message));
page.on('dialog', (d) => d.accept()); // "Reset every slider…?" confirm
const state = () => page.evaluate(() => { const A = window.KQE; return { mode: A.mode, armed: !!A.real.s.liveArmed, signer: !!A.real.signer, auto: !!A.real.s.autoTrade, running: !!A.engine.running, gate: A.real.s.edge.requireGate, conn: A.conn?.state, bal: A.conn?.balance }; });
const waitArmed = () => page.waitForFunction(() => window.KQE?.real?.s?.liveArmed === true, null, { timeout: 30000 }).then(() => true).catch(() => false);

try {
  // ---- account + key
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.auth', { timeout: 20000 });
  await page.click('.authseg button:has-text("Create account")').catch(() => {});
  await page.fill('.authform input[type=email]', 'owen@example.com');
  await page.fill('.authform input[autocomplete=new-password] >> nth=0', 'Corr3ct-horse-battery!');
  await page.fill('.authform input[autocomplete=new-password] >> nth=1', 'Corr3ct-horse-battery!');
  await page.click('.authform button[type=submit]');
  await page.waitForSelector('.welcome', { timeout: 60000 });
  check(await page.evaluate(() => !!localStorage.getItem('kqe.session.v1')), 'app: stays signed in on this phone (session kept in device storage)');
  await page.click('.choice:has-text("Connect my Kalshi account")');
  await page.waitForSelector('.wiz', { timeout: 20000 }); await page.waitForTimeout(400);
  await page.click('.optcard:has-text("Real-money account")');
  await page.click('.wizfoot button:has-text("Continue")');
  await page.click('.wizfoot button:has-text("Continue")');
  await page.fill('.wiz input[placeholder^="Key ID"]', 'abcd1234-ef56-7890-abcd-1234567890ab');
  await page.fill('.wiz textarea', PEM);
  await page.click('.wizfoot button:has-text("Save key")');
  await page.waitForSelector('.wiz .note.good', { timeout: 30000 });
  check(/\$15\.01/.test(await page.textContent('.wiz')), 'wizard shows the real $15.01 balance');
  await page.click('.wizfoot button:has-text("Continue")');
  await page.click('.optcard:has-text("Live with real money")');
  await page.click('.wizfoot button:has-text("Finish setup")');

  // ---- the guided sheet
  await page.waitForSelector('.golive', { timeout: 20000 }); await page.waitForTimeout(1500);
  const sheet = await page.textContent('.golive');
  check(/Signed in as owen@example\.com/.test(sheet), 'checklist: account ✓');
  check(/Kalshi key connected/.test(sheet), 'checklist: key ✓');
  check(/balance \$15\.01/.test(sheet), 'checklist: connection tested, balance shown');
  check(await page.isDisabled('.golive button:has-text("Start live trading")'), 'cannot start before ticking the risk box');
  const fits = await page.evaluate(() => { const m = document.querySelector('.modal'); return m.scrollWidth <= m.clientWidth + 1; });
  check(fits, 'the go-live sheet fits the phone screen');
  await page.screenshot({ path: `${shots}/golive-sheet.png` });
  await page.check('.armbox input[type=checkbox]');
  await page.click('.golive button:has-text("Start live trading")');
  check(await waitArmed(), 'one tap: armed');
  let s = await state();
  check(s.mode === 'live' && s.auto && s.running && s.gate === false, `live mode, auto-trade on, bot running, trade-now (${JSON.stringify(s)})`);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${shots}/golive-armed-sheet.png` });
  await page.click('.modal .x');
  await page.waitForTimeout(400);
  check(/LIVE · real money/.test(await page.textContent('.banner')), 'top banner: LIVE · real money');
  await page.screenshot({ path: `${shots}/golive-home.png`, fullPage: true });

  // ---- reload: everything comes back by itself
  await page.reload();
  await page.waitForSelector('.shell', { timeout: 60000 });
  check(await waitArmed(), 'after a reload: re-armed automatically');
  s = await state();
  check(s.signer && s.mode === 'live' && s.auto && s.running && s.conn === 'ok', `after a reload: key, live mode, auto-trade, running, connected (${JSON.stringify(s)})`);
  check(!(await page.$('.auth')), 'after a reload: no sign-in screen');

  // ---- click around
  for (const id of ['markets', 'trades', 'strategies', 'data', 'settings', 'home']) { await page.evaluate((x) => { location.hash = x; }, id); await page.waitForTimeout(350); }
  s = await state();
  check(s.armed && s.signer && s.conn === 'ok', 'after visiting every page: still connected and armed');

  // ---- background → Kalshi unreachable → comes back
  kalshiUp = false;
  await page.evaluate(() => window.KQE.reconnect({ quiet: true }));
  check(/not reachable/.test(await page.textContent('.banner')) && await page.isVisible('.banner button:has-text("Test connection")'), 'connection lost: banner says so with a Test connection button');
  await page.screenshot({ path: `${shots}/golive-lost.png` });
  kalshiUp = true;
  await page.click('.banner button:has-text("Test connection")');
  await page.waitForFunction(() => window.KQE.conn.state === 'ok', null, { timeout: 20000 });
  check((await state()).armed, 'Test connection: reconnected, still armed');

  // ---- settings: reset to default + test connection
  await page.evaluate(() => { location.hash = 'settings'; }); await page.waitForTimeout(400);
  check(await page.isVisible('.settop button:has-text("Reset to default")'), 'settings: Reset to default button at the top');
  check(await page.isVisible('main button:has-text("Test connection")'), 'settings: Test connection button');
  await page.evaluate(() => { const s = window.KQE.real.s; s.edge.minWinProb = 0.41; s.risk.kellyFraction = 0.5; window.KQE.save(); });
  await page.click('.settop button:has-text("Reset to default")');
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => ({ w: window.KQE.real.s.edge.minWinProb, k: window.KQE.real.s.risk.kellyFraction, armed: window.KQE.real.s.liveArmed, signer: !!window.KQE.real.signer, mode: window.KQE.real.s.mode }));
  check(after.w === 0.6 && after.k === 0.25, 'reset: sliders back to default');
  check(after.armed && after.signer && after.mode === 'live', 'reset: connection, mode and arming untouched');
  await page.screenshot({ path: `${shots}/golive-settings.png` });

  // ---- disarm by leaving live
  await page.evaluate(() => window.KQE.setMode('paper'));
  await page.reload(); await page.waitForSelector('.shell', { timeout: 60000 }); await page.waitForTimeout(2500);
  s = await state();
  check(!s.armed && s.mode === 'paper' && s.signer, 'switching to Paper disarms for good (a reload does not re-arm), key kept');
  check(signedCalls > 0, 'signed requests reached the (simulated) exchange');
} catch (e) { check(false, 'flow crashed: ' + String(e.message || e).split('\n')[0]); await page.screenshot({ path: `${shots}/golive-FAIL.png` }).catch(() => {}); }

await browser.close(); srv.kill();
if (errors.length) { console.log('\nerrors:'); [...new Set(errors)].forEach((e) => console.log('  ✗', e)); ok = false; }
console.log(ok ? '\nui-golive: PASS' : '\nui-golive: FAIL');
process.exit(ok ? 0 : 1);
