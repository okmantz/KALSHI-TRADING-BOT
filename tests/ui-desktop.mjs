// tests/ui-desktop.mjs — the desktop app end to end in headless Chrome, with a fake Kalshi behind the program's relay:
//   computer (http://localhost): create account → save key → Kalshi answers through the relay (real browser, signed requests)
//   phone (https://<address>, phone size): sign in with the SAME email + password → the key is already there → connected
//   live: computer arms → phone's arm is refused with a "How to fix" sheet → Take over → computer is told and disarms
//   Settings → Desktop app & phone shows QR codes; a red notice has "How to fix"
// usage: node tests/ui-desktop.mjs  (needs playwright + Chrome, like the other ui-* tests; skips cleanly without them)
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createDesktopServer } from '../desktop/server.mjs';

let chromium;
try { chromium = createRequire(process.env.PLAYWRIGHT_DIR ? process.env.PLAYWRIGHT_DIR.replace(/\/?$/, '/') : import.meta.url)('playwright').chromium; }
catch { try { chromium = (await import('playwright')).chromium; } catch { console.log('ui-desktop: playwright not installed — skipped'); process.exit(0); } }
const chromePath = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);

let ok = true; const errors = [];
const check = (c, m) => { console.log(c ? '  ✓' : '  ✗', m); if (!c) ok = false; };
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const signedSeen = [];
const fakeKalshi = async (url, init = {}) => {
  const h = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
  const p = new URL(String(url)).pathname, signed = !!h.get('kalshi-access-signature');
  if (signed) signedSeen.push(p);
  const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', date: new Date().toUTCString() } });
  if (p.endsWith('/portfolio/balance')) return signed ? j({ balance: 1501, balance_dollars: '15.0100' }) : j({ error: { message: 'unauthorized' } }, 401);
  if (p.endsWith('/exchange/status')) return j({ exchange_active: true, trading_active: true });
  if (p.endsWith('/historical/cutoff')) return j({ market_settled_ts: '2026-10-04T00:00:00Z' });
  return j({ markets: [], market_positions: [], event_positions: [], orders: [], fills: [], deposits: [], withdrawals: [], settlements: [], cursor: '' });
};

const srv = createDesktopServer({ data: mkdtempSync(join(tmpdir(), 'kqe-uidesk-')), port: 0, httpsPort: 0, fetchImpl: fakeKalshi, tailscale: { installed: true, running: true, ip: '100.88.1.2', dnsName: 'box.tail1.ts.net', serveUrl: '' } });
const { port, httpsPort } = await srv.listen({ host: '127.0.0.1' });
let browser;
try { browser = await chromium.launch({ ...(chromePath ? { executablePath: chromePath } : {}), args: ['--no-sandbox'] }); }
catch (e) { console.log('ui-desktop: no browser available — skipped (' + String(e.message).split('\n')[0] + ')'); await srv.close(); process.exit(0); }

const EMAIL = 'owen@example.com', PW = 'Corr3ct-horse-battery!';
async function device(label, url, ctxOpts) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...ctxOpts });
  const page = await ctx.newPage();
  await page.addInitScript(() => { try { localStorage.setItem('kqe.tour.off', '1'); } catch { /* no storage */ } }); // the guided tour is exercised in ui-smoke
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  // only this computer's program may be reached (weather / exchanges / GitHub are not part of this test)
  await page.route('**/*', (r) => (r.request().url().startsWith(url) ? r.continue() : r.abort()));
  await page.goto(url);
  return { ctx, page };
}

try {
  console.log('\n[computer]');
  const pc = await device('computer', `http://localhost:${port}/`, { viewport: { width: 1360, height: 860 } });
  await pc.page.waitForSelector('.auth', { timeout: 30000 });
  check(await pc.page.evaluate(() => window.KQE_DESKTOP?.local === true), 'the page knows it runs in the desktop app, on the computer');
  await pc.page.click('.authseg button:has-text("Create account")').catch(() => {});
  await pc.page.fill('.authform input[type=email]', EMAIL);
  await pc.page.fill('.authform input[autocomplete=new-password] >> nth=0', PW);
  await pc.page.fill('.authform input[autocomplete=new-password] >> nth=1', PW);
  await pc.page.click('.authform button[type=submit]');
  await pc.page.waitForSelector('.welcome', { timeout: 120000 });
  await pc.page.click('.choice:has-text("Paper trade")');
  await pc.page.waitForFunction(() => window.KQE?.ready, null, { timeout: 30000 });
  // save a key exactly like the wizard does (encrypted vault), then test the connection
  const conn = await pc.page.evaluate(async (pem) => { const A = window.KQE; await A.accounts.writeVault(A.account, { keyId: 'abcd1234-ef56-7890-abcd-1234567890ab', pem }); return A.reconnect({ quiet: true }); }, PEM);
  check(conn.state === 'ok' && Math.abs(conn.balance - 15.01) < 1e-9, `computer: Kalshi answered through the desktop relay — balance $${conn.balance}`);
  check(signedSeen.includes('/trade-api/v2/portfolio/balance'), 'the signed request reached "Kalshi" with its signature');
  check(await pc.page.evaluate(() => window.KQE.readiness().find((x) => x.id === 'app').ok), 'go-live checklist: "Desktop app — direct connection" is ticked (no Android app / relay needed)');
  await pc.page.waitForTimeout(800); // account mirror is debounced
  // Settings → Desktop app & phone
  await pc.page.evaluate(() => { window.KQE.focus = { section: 'desktop' }; window.KQE.nav('settings'); });
  await pc.page.waitForSelector('.qrtile img', { timeout: 20000 });
  const qrs = await pc.page.$$eval('.qrtile', (els) => els.map((e) => e.textContent));
  check(qrs.some((t) => /Tailscale/.test(t) && /100\.88\.1\.2/.test(t)), 'QR code for Tailscale with the Tailscale address');
  check(await pc.page.$eval('.qrtile img', (i) => i.complete && i.naturalWidth > 0), 'QR images load');
  await pc.page.screenshot({ path: '/tmp/shots/desktop-settings.png' }).catch(() => {});
  // a red notice carries "How to fix" and opens the fix sheet
  await pc.page.evaluate(() => { window.KQE.real.logMsg('error', "this computer's clock is 41s off — fix the clock"); });
  await pc.page.waitForSelector('.toast.fixable .fixlink', { timeout: 5000 });
  check(true, 'red notice shows "How to fix"');
  await pc.page.click('.toast.fixable');
  await pc.page.waitForSelector('.fixsheet', { timeout: 5000 });
  check(/Date & time|Date & Time|automatic time/i.test(await pc.page.textContent('.modal')), 'fix sheet: clock steps for this computer');
  await pc.page.click('.modal footer button:has-text("Close")');
  // arm live on the computer
  const armed = await pc.page.evaluate(async () => { const A = window.KQE; await A.setMode('live', true); try { await A.armNow({ tradeNow: true }); return A.real.s.liveArmed; } catch (e) { return 'ERR ' + e.message; } });
  check(armed === true, 'computer: live trading armed (lease taken)');

  console.log('\n[phone]');
  const ph = await device('phone', `https://127.0.0.1:${httpsPort}/`, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' });
  await ph.page.waitForSelector('.auth', { timeout: 30000 });
  check(await ph.page.evaluate(() => window.isSecureContext && !!crypto.subtle && window.KQE_DESKTOP?.https === true), 'phone page over https is a secure context (account encryption + key signing work)');
  await ph.page.click('.authseg button:has-text("Sign in")').catch(() => {});
  await ph.page.fill('.authform input[type=email]', EMAIL);
  await ph.page.fill('.authform input[type=password]', PW);
  await ph.page.click('.authform button[type=submit]');
  await ph.page.waitForSelector('.welcome', { timeout: 120000 });
  check(true, 'phone: signed in with the same email + password (account came from the computer)');
  await ph.page.click('.choice:has-text("Paper trade")');
  await ph.page.waitForFunction(() => window.KQE?.ready && window.KQE.real.signer, null, { timeout: 30000 });
  const pconn = await ph.page.evaluate(() => window.KQE.reconnect({ quiet: true }));
  check(pconn.state === 'ok' && Math.abs(pconn.balance - 15.01) < 1e-9, 'phone: Kalshi key came over and works through the computer');
  // phone tries to arm while the computer trades live → refused, fix sheet offers Take over
  await ph.page.evaluate(() => window.KQE.setMode('live', true));
  await ph.page.evaluate(() => window.KQE.armNow({ tradeNow: true }).catch((e) => window.KQE.fix(e)));
  await ph.page.waitForSelector('.fixsheet', { timeout: 10000 });
  const fixText = await ph.page.textContent('.modal');
  check(/another device/i.test(fixText) && /the computer/.test(fixText), 'phone: "Live trading is on another device (the computer)"');
  await ph.page.screenshot({ path: '/tmp/shots/desktop-phone-lease.png' }).catch(() => {});
  await ph.page.click('.modal footer button:has-text("Take over live trading")');
  await ph.page.waitForFunction(() => window.KQE.real.s.liveArmed === true, null, { timeout: 15000 });
  check(true, 'phone: took over live trading');
  await pc.page.waitForFunction(() => window.KQE.real.s.liveArmed === false, null, { timeout: 25000 });
  check(true, 'computer: noticed within one heartbeat and stopped sending live orders');
  await pc.page.waitForSelector('.fixsheet', { timeout: 5000 });
  check(/moved to an iPhone|another device/i.test(await pc.page.textContent('.modal')), 'computer: told why, with the take-back button');
  const fit = await ph.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  check(fit, 'phone layout: nothing wider than the screen');

  // the phone page on the computer
  await pc.page.goto(`http://localhost:${port}/phone`);
  check(/Connect your phone/.test(await pc.page.textContent('h1')) && await pc.page.$$eval('.qr svg', (x) => x.length) >= 1, 'phone setup page shows QR codes and steps');
  await pc.ctx.close(); await ph.ctx.close();
} catch (e) {
  ok = false; console.log('  ✗', e.message.split('\n')[0]);
} finally {
  await browser.close(); await srv.close();
}
const real = errors.filter((e) => !/Failed to fetch|NetworkError|ERR_FAILED|net::/i.test(e));
check(!real.length, `no uncaught page errors${real.length ? ': ' + real.join(' | ') : ''}`);
console.log(ok ? '\nui-desktop: PASS' : '\nui-desktop: FAIL');
process.exit(ok ? 0 : 1);
