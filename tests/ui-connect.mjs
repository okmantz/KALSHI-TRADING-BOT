// tests/ui-connect.mjs — the Connect Kalshi wizard against a simulated Kalshi, in headless Chrome at phone size:
//   1. website: public data answers, signed requests are blocked (what a real browser does) → clear "your key is fine" panel,
//      Android-app download first, paper trading still allowed, the sheet fits the screen.
//   2. Android app (window.Capacitor present, native HTTP): signed requests go through → "Connected" with the balance.
//   3. Android app with a key Kalshi rejects (401) → tells you the key is wrong, not that the network is.
// usage: node tests/ui-connect.mjs  (needs playwright; skips cleanly without it)
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';

let chromium;
try { chromium = createRequire(process.env.PLAYWRIGHT_DIR ? process.env.PLAYWRIGHT_DIR.replace(/\/?$/, '/') : import.meta.url)('playwright').chromium; }
catch { try { chromium = (await import('playwright')).chromium; } catch { console.log('ui-connect: playwright not installed — skipped'); process.exit(0); } }
const chromePath = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
const PORT = 8097, shots = process.env.SHOTS || '/tmp/shots';
mkdirSync(shots, { recursive: true });
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' });
process.on('exit', () => { try { srv.kill(); } catch { /* already gone */ } }); // a failed run must not leave a server holding the port (the next run would test stale files)
await new Promise((r) => setTimeout(r, 800));
let ok = true; const errors = [];
const check = (c, m) => { console.log(c ? '  ✓' : '  ✗', m); if (!c) ok = false; };
let browser;
try { browser = await chromium.launch({ ...(chromePath ? { executablePath: chromePath } : {}), args: ['--no-sandbox'] }); }
catch (e) { console.log('ui-connect: no browser available — skipped (' + String(e.message).split('\n')[0] + ')'); srv.kill(); process.exit(0); }
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'content-type': 'application/json' };

async function scenario(name, { native = false, signed = 'blocked' }) {
  console.log(`\n[${name}]`);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S918U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' });
  if (native) await ctx.addInitScript(() => { window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }; });
  const page = await ctx.newPage();
  await page.addInitScript(() => { try { localStorage.setItem('kqe.tour.off', '1'); } catch { /* no storage */ } }); // the guided tour is exercised in ui-smoke
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.route('**/*', async (route) => {
    const req = route.request(), url = req.url();
    if (url.startsWith(`http://127.0.0.1:${PORT}`)) return route.continue();
    if (/kalshi\.co(m)?\//.test(url)) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      const isSigned = !!req.headers()['kalshi-access-key'];
      if (isSigned && signed === 'blocked') return route.abort('failed'); // what the browser's CORS check does to a signed request
      if (isSigned && signed === 'reject') return route.fulfill({ status: 401, headers: CORS, body: JSON.stringify({ error: { code: 'authentication_error', message: 'INCORRECT_API_KEY_SIGNATURE' } }) });
      const p = new URL(url).pathname;
      const body = p.endsWith('/markets') ? { markets: [{ ticker: 'X', status: 'active' }], cursor: '' }
        : p.endsWith('/historical/cutoff') ? { market_settled_ts: '2026-10-04T00:00:00Z' }
          : p.endsWith('/exchange/status') ? { exchange_active: true, trading_active: true }
            : p.endsWith('/portfolio/balance') ? { balance: 2500, balance_dollars: '25.0000' }
              : p.endsWith('/portfolio/positions') ? { market_positions: [], event_positions: [], cursor: '' } : {};
      return route.fulfill({ status: 200, headers: { ...CORS, date: new Date().toUTCString() }, body: JSON.stringify(body) });
    }
    return route.abort(); // weather / exchanges etc. are not part of this test
  });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.auth', { timeout: 20000 });
  await page.click('.authseg button:has-text("Create account")').catch(() => {});
  await page.fill('.authform input[type=email]', 'owen@example.com');
  await page.fill('.authform input[autocomplete=new-password] >> nth=0', 'Corr3ct-horse-battery!');
  await page.fill('.authform input[autocomplete=new-password] >> nth=1', 'Corr3ct-horse-battery!');
  await page.click('.authform button[type=submit]');
  await page.waitForSelector('.welcome', { timeout: 60000 }); // the password is stretched 600k times — slow on a busy CI box
  await page.click('.choice:has-text("Connect my Kalshi account")');
  await page.waitForSelector('.wiz', { timeout: 20000 }); await page.waitForTimeout(500); // let the sheet finish sliding up
  const box = await page.$eval('.modal', (m) => { const r = m.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; });
  check(box.l >= 0 && box.r <= 390 + 0.5 && box.b <= 844 + 0.5, `the Connect sheet fits the phone screen (${Math.round(box.l)}–${Math.round(box.r)}px wide, bottom ${Math.round(box.b)})`);
  check(await page.isVisible('.stepcount') && /Step 1 of 5/.test(await page.textContent('.stepcount')), 'compact "Step 1 of 5" header on phones');
  await page.click('.optcard:has-text("Real-money account")');
  await page.click('.wizfoot button:has-text("Continue")');
  await page.click('.wizfoot button:has-text("Continue")');
  await page.fill('.wiz input[placeholder^="Key ID"]', 'abcd1234-ef56-7890-abcd-1234567890ab');
  await page.fill('.wiz textarea', PEM);
  await page.click('.wizfoot button:has-text("Save key")');
  await page.waitForSelector('.testlist', { state: 'attached', timeout: 30000 }); // hidden under "Test details" when the fix panel leads
  await page.waitForTimeout(300);
  const txt = await page.textContent('.wiz');
  const fits = await page.evaluate(() => { const m = document.querySelector('.modal'); return m.scrollWidth <= m.clientWidth + 1 && [...m.querySelectorAll('.btn')].every((b) => { const r = b.getBoundingClientRect(); return r.right <= innerWidth + 1 && r.left >= -1; }); });
  check(fits, 'nothing in the sheet is cut off on the right (buttons included)');
  await page.screenshot({ path: `${shots}/connect-${name}.png` });
  return { page, ctx, txt };
}

{ // 1 — website, signed requests blocked by the browser
  const { page, ctx, txt } = await scenario('website-blocked', { native: false, signed: 'blocked' });
  check(/key is fine/i.test(txt), 'tells you the key is fine and the browser is the blocker');
  check(await page.isVisible('.fixopt.rec a:has-text("Download the app")'), 'offers the Android app first');
  check(/releases\/latest\/download\/KalshiQuant\.apk/.test(await page.getAttribute('.fixopt.rec a:has-text("Download the app")', 'href')), 'download link points at the APK the workflow publishes');
  check(!/CORS/i.test(txt), 'no developer jargon ("CORS") in what you read');
  check(!(await page.isDisabled('.wizfoot button:has-text("Continue with paper")')), 'paper trading can still be set up on the website');
  await page.click('.wizfoot button:has-text("Continue with paper")');
  check(/Needs the Android app/.test(await page.textContent('.wiz')), 'live option explains it needs the app instead of failing later');
  await page.screenshot({ path: `${shots}/connect-website-style.png` });
  await ctx.close();
}
{ // 2 — Android app: native HTTP, signed requests reach Kalshi
  const { page, ctx, txt } = await scenario('app-connected', { native: true, signed: 'ok' });
  check(/Connected/.test(txt) && /\$25/.test(txt), 'app: connected, shows the real balance');
  check(!(await page.$('.fixpanel')), 'app: no relay / download panel');
  check(!(await page.isDisabled('.wizfoot button:has-text("Continue")')), 'app: can continue to live setup');
  await page.click('.wizfoot button:has-text("Continue")');
  check(/Live with real money/.test(await page.textContent('.wiz')), 'app: live trading is offered');
  const proxyIgnored = await page.evaluate(() => { window.KQE.real.s.proxy = 'https://relay.example.workers.dev'; window.KQE.real.applySettings(); return window.KQE.real.client.root; });
  check(/^https:\/\/external-api\.kalshi\.com/.test(proxyIgnored), 'app: a leftover relay address is ignored — the app always calls Kalshi directly');
  await ctx.close();
}
{ // 3 — Android app, key rejected by Kalshi
  const { ctx, txt } = await scenario('app-bad-key', { native: true, signed: 'reject' });
  check(/rejected the key/i.test(txt) && !/key is fine/i.test(txt), 'app: a wrong key is reported as a wrong key');
  await ctx.close();
}
await browser.close(); srv.kill();
if (errors.length) { console.log('\nerrors:'); [...new Set(errors)].forEach((e) => console.log('  ✗', e)); ok = false; }
console.log(ok ? '\nui-connect: PASS' : '\nui-connect: FAIL');
process.exit(ok ? 0 : 1);
