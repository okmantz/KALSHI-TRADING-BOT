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
await new Promise((r) => setTimeout(r, 800));
const errors = []; let ok = true;
const check = (c, m) => { console.log(c ? '  ✓' : '  ✗', m); if (!c) ok = false; };
let browser;
try { browser = await chromium.launch({ ...(chromePath ? { executablePath: chromePath } : {}), args: ['--no-sandbox'] }); }
catch (e) { console.log('ui-smoke: no browser available — skipped (' + String(e.message).split('\n')[0] + ')'); srv.kill(); process.exit(0); }

const PAGES = ['home', 'markets', 'trades', 'strategies', 'settings'];
for (const [label, vp] of [['mobile', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }]]) {
  console.log(`\n[${label} ${vp.width}px]`);
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|404/.test(m.text() + (m.location().url || ''))) errors.push(`${label} console: ${m.text()}`); });
  await page.route('**/*', (route) => (route.request().url().startsWith(`http://127.0.0.1:${PORT}`) ? route.continue() : route.abort()));
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.welcome', { timeout: 8000 });
  check(true, 'onboarding shown');
  await page.screenshot({ path: `${shots}/${label}-0-welcome.png` });
  await page.click('.choice.rec'); // Try the demo
  await page.waitForSelector('.shell', { timeout: 8000 });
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
  check((await page.textContent('main')).includes('Daily loss limit') && !(await page.textContent('main')).includes('Theme'), 'settings search filters rows');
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
