// tests/ui-smoke.mjs — loads the app in headless Chrome (no network needed: demo mode is fully simulated),
// walks every page at phone and desktop sizes, runs the demo + the self-test button, fails on any uncaught error
// or horizontal overflow. usage: node tests/ui-smoke.mjs   (needs playwright; set PLAYWRIGHT_DIR / CHROME_PATH if not on defaults.
// Skips cleanly with exit 0 when playwright or Chrome is unavailable.)
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';

let chromium;
try { chromium = createRequire(process.env.PLAYWRIGHT_DIR ? process.env.PLAYWRIGHT_DIR.replace(/\/?$/, '/') : import.meta.url)('playwright').chromium; }
catch { try { chromium = (await import('playwright')).chromium; } catch { console.log('ui-smoke: playwright not installed — skipped'); process.exit(0); } }
const chromePath = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);

const PORT = 8099, shots = process.env.SHOTS || '/tmp/shots';
mkdirSync(shots, { recursive: true });
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' });
process.on('exit', () => { try { srv.kill(); } catch { /* already gone */ } }); // a failed run must not leave a server holding the port (the next run would test stale files)
await new Promise((r) => setTimeout(r, 800));
const errors = []; let ok = true;
const check = (c, m) => { console.log(c ? '  ✓' : '  ✗', m); if (!c) ok = false; };
let browser;
try { browser = await chromium.launch({ ...(chromePath ? { executablePath: chromePath } : {}), args: ['--no-sandbox'] }); }
catch (e) { console.log('ui-smoke: no browser available — skipped (' + String(e.message).split('\n')[0] + ')'); srv.kill(); process.exit(0); }

const PAGES = ['home', 'markets', 'trades', 'strategies', 'data', 'settings', 'guide'];
import { generateKeyPairSync } from 'node:crypto';
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
for (const [label, vp] of [['mobile', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }]]) {
  console.log(`\n[${label} ${vp.width}px]`);
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
  // requests to the outside world are blocked on purpose here, so their ERR_FAILED console lines are expected
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|404/.test(m.text() + (m.location().url || '')) && !(/ERR_FAILED/.test(m.text()) && !(m.location().url || '').startsWith(`http://127.0.0.1:${PORT}`))) errors.push(`${label} console: ${m.text()}`); });
  await page.route('**/*', (route) => (route.request().url().startsWith(`http://127.0.0.1:${PORT}`) ? route.continue() : route.abort()));
  await page.goto(`http://127.0.0.1:${PORT}/`);
  // ---- accounts: sign-up screen, validation, create, welcome
  await page.waitForSelector('.auth', { timeout: 20000 });
  check(true, 'sign-in / create-account screen shown');
  await page.screenshot({ path: `${shots}/${label}-00-auth.png` });
  await page.fill('.authform input[type=email]', 'owen@example.com');
  await page.fill('.authform input[autocomplete=new-password] >> nth=0', 'weak');
  await page.fill('.authform input[autocomplete=new-password] >> nth=1', 'weak');
  await page.click('.authform button[type=submit]');
  await page.waitForFunction(() => /stronger/.test(document.querySelector('.autherr')?.textContent || ''), null, { timeout: 20000 });
  check(true, 'weak password is rejected with a clear message');
  await page.fill('.authform input[autocomplete=new-password] >> nth=0', 'Corr3ct-horse-battery!');
  await page.fill('.authform input[autocomplete=new-password] >> nth=1', 'Corr3ct-horse-battery!');
  await page.screenshot({ path: `${shots}/${label}-00b-auth-filled.png` });
  await page.click('.authform button[type=submit]');
  await page.waitForSelector('.welcome', { timeout: 15000 });
  check(true, 'account created, onboarding shown');
  await page.screenshot({ path: `${shots}/${label}-0-welcome.png` });
  await page.click('.choice.rec'); // Try the demo
  // ---- the guided tour appears once, walks 8 steps with Next, and stays gone
  await page.waitForSelector('.tour .tourbox', { timeout: 20000 });
  let steps = 0;
  while (await page.isVisible('.tour .tournext')) {
    await page.waitForTimeout(450);
    if (steps === 0 || steps === 3) await page.screenshot({ path: `${shots}/${label}-tour-${steps + 1}.png` });
    await page.click('.tour .tournext'); steps++;
    if (steps > 20) break;
  }
  check(steps === 8 && !(await page.isVisible('.tour')), `guided tour: ${steps} steps, then it closes`);
  await page.waitForSelector('.shell', { timeout: 20000 });
  await page.waitForFunction(() => window.KQE.engine.scan.lastFull > 0, null, { timeout: 20000 });
  check(await page.evaluate(() => window.KQE.mode === 'demo' && window.KQE.engine.running), 'demo started from onboarding');
  await page.waitForTimeout(1200);
  let i = 1;
  for (const p of PAGES) {
    await page.evaluate((h) => { location.hash = h; }, p);
    await page.waitForTimeout(500);
    const txt = (await page.textContent('main')) || '';
    check(txt.length > 30 && !/failed to render/.test(txt), `page "${p}" renders (${txt.length} chars)`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 2, `page "${p}" has no horizontal overflow (${overflow}px)`);
    await page.screenshot({ path: `${shots}/${label}-${i++}-${p}.png` });
  }
  // ---- guided status + order journal (v6.1)
  await page.evaluate(() => { location.hash = 'home'; }); await page.waitForTimeout(400);
  check((await page.textContent('main')).includes('What the bot is doing'), 'Home shows the "What the bot is doing" card');
  await page.evaluate(() => { location.hash = 'trades'; }); await page.waitForTimeout(300);
  await page.click('.tabs button:has-text("Order journal")');
  check((await page.textContent('main')).includes('Order journal') && (await page.textContent('main')).includes('Export CSV'), 'Trades has an Order journal tab with CSV export');
  await page.evaluate(() => { location.hash = 'research'; }); await page.waitForTimeout(300);
  await page.click('.tabs button:has-text("Learning")'); await page.waitForTimeout(300);
  check((await page.textContent('main')).includes('What the bot is doing'), 'Research → Learning leads with the status card');
  // ---- no two boxes may touch, on any strategies / trades tab
  const touching = () => page.evaluate(() => {
    const boxes = [...document.querySelectorAll('main .card, main .fold, main .kpi, main .verdict, main .tradecard, main .strat')].filter((x) => x.getClientRects().length && !x.closest('details:not([open]) > .fbody'));
    const bad = [];
    for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
      const A = boxes[a], B = boxes[b];
      if (A.contains(B) || B.contains(A)) continue;
      const r = A.getBoundingClientRect(), q = B.getBoundingClientRect();
      const gx = Math.max(q.left - r.right, r.left - q.right), gy = Math.max(q.top - r.bottom, r.top - q.bottom);
      if (gx < 6 && gy < 6) bad.push(`${A.className} ~ ${B.className}`);
    }
    return bad.slice(0, 3);
  });
  for (const [hash, tabs] of [['home', ['']], ['strategies', ['My strategies', 'Edge Map', 'Performance', 'Model accuracy', 'Strategy Lab', 'Backtest', 'Self-test']], ['trades', ['All trades', 'Order journal', 'Live & risk controls']], ['research', ['Learning', 'Scorecard', 'Data sources']]]) {
    await page.evaluate((x) => { location.hash = x; }, hash); await page.waitForTimeout(350);
    for (const t of tabs) {
      if (t) { await page.click(`.tabs button:has-text("${t}")`); await page.waitForTimeout(350); }
      const bad = await touching();
      check(!bad.length, `${hash}${t ? ' / ' + t : ''}: boxes are spaced apart ${bad.length ? JSON.stringify(bad) : ''}`);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(over <= 2, `${hash}${t ? ' / ' + t : ''}: no horizontal overflow (${over}px)`);
      const main = await page.textContent('main');
      check(!/\[object Object\]|undefined|NaN/.test(main), `${hash}${t ? ' / ' + t : ''}: no broken values on screen ${(main.match(/.{20}(\[object Object\]|undefined|NaN).{10}/) || [''])[0]}`);
      await page.screenshot({ path: `${shots}/${label}-tab-${hash}-${(t || 'main').replace(/\W+/g, '')}.png`, fullPage: true });
    }
  }
  // ---- a trade opens and says what it was
  await page.waitForFunction(() => window.KQE.engine.trades().length > 0, null, { timeout: 60000 }).catch(() => {});
  if (await page.evaluate(() => window.KQE.engine.trades().length > 0)) {
    await page.evaluate(() => { location.hash = 'trades'; }); await page.waitForTimeout(300);
    await page.click('.tabs button:has-text("All trades")'); await page.waitForTimeout(300);
    await page.screenshot({ path: `${shots}/${label}-trades-list.png` });
    await page.click('main .tradecard.rich >> nth=0');
    await page.waitForSelector('.tradesheet', { timeout: 5000 }); await page.waitForTimeout(700);
    const sheet = await page.textContent('.modal');
    check(/Your bet/.test(sheet) && /The event/.test(sheet) && !/Loading the details/.test(sheet), 'trade sheet shows the event and the bet');
    await page.screenshot({ path: `${shots}/${label}-trade-sheet.png` });
    await page.click('.modal footer button:has-text("Close")');
  } else check(false, 'demo placed at least one trade to inspect');
  // ---- new screens
  await page.evaluate(() => { location.hash = 'strategies'; }); await page.waitForTimeout(300);
  await page.click('.tabs button:has-text("Edge Map")');
  check((await page.textContent('main')).includes('Bet size') || (await page.textContent('main')).includes('Start the engine'), 'Edge Map tab renders');
  await page.screenshot({ path: `${shots}/${label}-edgemap.png` });
  await page.evaluate(() => { location.hash = 'data'; }); await page.waitForTimeout(500);
  check((await page.textContent('main')).includes('Open-Meteo') && (await page.textContent('main')).includes('Deribit'), 'Sources page lists the feeds');
  await page.evaluate(() => { location.hash = 'guide'; }); await page.waitForTimeout(400);
  await page.fill('main input[type=search]', 'kill switch');
  check((await page.textContent('main')).includes('Going live, safely'), 'guide search finds the live-safety section');
  await page.fill('main input[type=search]', '');
  await page.evaluate(() => { location.hash = 'settings'; }); await page.waitForTimeout(500);
  check((await page.textContent('main')).includes('owen@example.com'), 'settings shows the signed-in account');
  await page.click('main button:has-text("Connect Kalshi")');
  await page.waitForSelector('.wiz');
  await page.screenshot({ path: `${shots}/${label}-wizard-1.png` });
  await page.click('.optcard:has-text("Practice account")');
  await page.click('.wizfoot button:has-text("Continue")');
  check((await page.textContent('.wiz')).includes('Create an API key'), 'wizard: key-creation instructions');
  await page.click('.wizfoot button:has-text("Continue")');
  check(await page.isDisabled('.wizfoot button:has-text("Save key")'), 'wizard: cannot continue without a key');
  await page.fill('.wiz input[placeholder^="Key ID"]', 'abcd1234-ef56-7890-abcd-1234567890ab');
  await page.fill('.wiz textarea', PEM);
  check(!(await page.isDisabled('.wizfoot button:has-text("Save key")')), 'wizard: valid key enables Save');
  await page.screenshot({ path: `${shots}/${label}-wizard-3.png` });
  await page.click('.wizfoot button:has-text("Save key")');
  await page.waitForSelector('.testlist', { timeout: 20000 });
  check(true, 'wizard: connection test ran (offline here, so it reports the failure clearly)');
  await page.screenshot({ path: `${shots}/${label}-wizard-4.png` });
  check(await page.isDisabled('.wizfoot button:has-text("Continue")'), 'wizard: cannot continue past a failed test');
  await page.keyboard.press('Escape');
  const vault = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('kqe.vault')).map((k) => localStorage.getItem(k)).join('|'));
  check(vault.length > 100 && !vault.includes('BEGIN') && !vault.includes('abcd1234'), 'Kalshi key is stored encrypted, never in plain text');
  check(!(await page.evaluate(() => Object.values(localStorage).some((v) => /BEGIN [A-Z ]*PRIVATE KEY/.test(v)))), 'no private key in localStorage');
  // sign out → sign in again restores the account and its key
  await page.evaluate(() => { window.KQE.accounts.signOut(); });
  await page.reload();
  await page.waitForSelector('.auth');
  await page.fill('.authform input[type=email]', 'owen@example.com');
  await page.fill('.authform input[type=password]', 'wrong-password!1');
  // The sign-in form is built right after the page reloads; a click that lands before its handler is attached does nothing (this made the test fail
  // about one run in three on a busy machine, with or without any change to the app). So: click, and if no answer arrives, click again.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.click('.authform button[type=submit]');
    try { await page.waitForFunction(() => /incorrect/.test([...document.querySelectorAll('.autherr')].map((e) => e.textContent).join(' ')), null, { timeout: attempt === 3 ? 45000 : 12000 }); break; }
    catch (e) { if (attempt === 3) { console.log('  state:', await page.evaluate(() => JSON.stringify({ btn: document.querySelector('.authform button[type=submit]')?.outerHTML, err: document.querySelector('.autherr')?.textContent, url: location.href }))); throw e; } }
  }
  check(true, 'wrong password is rejected');
  await page.fill('.authform input[type=password]', 'Corr3ct-horse-battery!');
  await page.click('.authform button[type=submit]');
  await page.waitForSelector('.shell, .welcome', { timeout: 15000 });
  await page.waitForTimeout(800);
  check(await page.evaluate(() => !!window.KQE.real.signer && window.KQE.real.s.keyId.startsWith('abcd1234')), 'signing back in restores the encrypted Kalshi key');
  await page.screenshot({ path: `${shots}/${label}-signedin.png` });
  if (await page.$('.welcome')) { await page.click('.choice.rec'); await page.waitForSelector('.shell'); }
  // self-test button
  await page.evaluate(() => { location.hash = 'strategies'; });
  await page.waitForTimeout(300);
  await page.click('.tabs button:has-text("Self-test")');
  await page.click('button:has-text("Run self-test")');
  await page.waitForSelector('text=All checks passed', { timeout: 60000 });
  check(true, 'self-test runs in-app and passes');
  await page.screenshot({ path: `${shots}/${label}-selftest.png`, fullPage: true });
  // coach: open, search, navigate
  await page.click('.coachfab');
  await page.fill('.modal input[type=search]', 'export trades');
  check((await page.textContent('.modal')).includes('Export my trades'), 'coach finds "export trades"');
  await page.click('.coachres button:has-text("Export my trades to CSV")');
  await page.waitForTimeout(300);
  // strategies: open a strategy, run its quick test
  await page.evaluate(() => { location.hash = 'strategies'; });
  await page.waitForTimeout(300);
  await page.click('.tabs button:has-text("My strategies")');
  await page.click('.strat:has-text("Sports") button:has-text("Analyze")');
  await page.click('.modal .tabs button:has-text("Tune")');
  await page.click('.modal button:has-text("Test this strategy now")');
  await page.waitForSelector('.modal :text("Synthetic data")', { timeout: 90000 });
  check(true, 'strategy quick-test runs from the Tune tab');
  await page.screenshot({ path: `${shots}/${label}-strategy-modal.png` });
  await page.click('.modal button:has-text("Done")');
  // trades list + settings search
  await page.evaluate(() => { location.hash = 'trades'; });
  await page.waitForTimeout(600);
  check((await page.textContent('main')).includes('Export CSV'), 'trades page offers CSV export');
  await page.evaluate(() => { location.hash = 'settings'; });
  await page.waitForTimeout(300);
  await page.fill('main input[type=search]', 'daily loss');
  check((await page.textContent('main')).includes('Daily loss budget') && !(await page.textContent('main')).includes('Theme'), 'settings search filters rows');
  // mode switches
  await page.evaluate(() => window.KQE.setMode('paper')); await page.waitForTimeout(400);
  check(await page.evaluate(() => window.KQE.mode === 'paper'), 'switch to paper');
  await page.evaluate(() => window.KQE.setMode('demo')); await page.waitForTimeout(400);
  check(await page.evaluate(() => window.KQE.mode === 'demo'), 'switch back to demo');
  await ctx.close();
}
await browser.close(); srv.kill();
if (errors.length) { console.log('\nerrors:'); [...new Set(errors)].forEach((e) => console.log('  ✗', e)); ok = false; }
console.log(ok ? '\nui-smoke: PASS' : '\nui-smoke: FAIL');
process.exit(ok ? 0 : 1);
