// tests/ui-smoke.mjs — loads the real dashboard in headless Chrome against a mocked network,
// walks every view, starts the engine, trades on paper, and fails on any uncaught error.
// usage: node tests/ui-smoke.mjs   (needs playwright + chrome; skipped by `npm test`)
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mockWorld } from './mock.mjs';
const require = createRequire('/opt/npm-tools/node_modules/');
const { chromium } = require('playwright');

const PORT = 8099, shots = '/tmp/shots';
mkdirSync(shots, { recursive: true });
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));
const world = mockWorld();
const errors = [];
let ok = true;
const check = (cond, msg) => { console.log(cond ? '  ✓' : '  ✗', msg); if (!cond) ok = false; };

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|404/.test(m.text() + (m.location().url||''))) errors.push('console: ' + m.text()); });
await page.route('**/*', async (route) => {
  const url = route.request().url();
  if (url.startsWith(`http://127.0.0.1:${PORT}`)) return route.continue();
  const r = world.respond(url);
  await route.fulfill({ status: r.status || 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(r.body) });
});

await page.goto(`http://127.0.0.1:${PORT}/`);
await page.waitForSelector('.shell', { timeout: 8000 });
check(true, 'app shell rendered');

const views = ['dashboard', 'scanner', 'predictions', 'lab', 'backtest', 'portfolio', 'execution', 'analytics', 'settings'];
for (const v of views) {
  await page.evaluate((h) => { location.hash = h; }, v);
  await page.waitForTimeout(250);
  const txt = await page.textContent('main');
  check(txt && txt.length > 20, `view "${v}" renders (${(txt || '').length} chars)`);
}

// start engine, wait for scan
await page.evaluate(() => { location.hash = 'scanner'; });
await page.click('text=Start engine');
await page.waitForFunction(() => window.KQE.engine.scan.lastFull > 0, null, { timeout: 15000 });
await page.waitForTimeout(800);
const nCands = await page.evaluate(() => window.KQE.engine.cands.length);
check(nCands >= 5, `scanner produced ${nCands} candidates from mocked markets`);
const rows = await page.locator('main table.tbl tbody tr').count();
check(rows >= 1, `scanner table shows ${rows} rows`);
await page.screenshot({ path: `${shots}/scanner.png` });

// open detail modal
await page.locator('main table.tbl tbody tr.clickable').first().click();
await page.waitForSelector('.modal', { timeout: 3000 });
check(true, 'detail modal opens');
await page.screenshot({ path: `${shots}/modal.png` });
await page.click('.modal .x');

// auto-trade → paper position
await page.evaluate(() => { const A = window.KQE; A.s.autoTrade = true; });
await page.click('text=Scan now');
await page.waitForFunction(() => window.KQE.engine.ledger.positions.size > 0, null, { timeout: 15000 });
check(true, 'auto-trade opened a paper position');
await page.evaluate(() => { location.hash = 'portfolio'; });
await page.waitForTimeout(500);
await page.screenshot({ path: `${shots}/portfolio.png` });
const posRows = await page.locator('main table.tbl tbody tr').count();
check(posRows >= 1, 'portfolio lists positions');

// dashboard + execution + analytics screenshots
for (const v of ['dashboard', 'execution', 'predictions', 'analytics', 'lab', 'backtest']) {
  await page.evaluate((h) => { location.hash = h; }, v);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}/${v}.png`, fullPage: false });
}

// settings → connection test
await page.evaluate(() => { location.hash = 'settings'; });
await page.waitForTimeout(300);
await page.click('text=Run connection test');
await page.waitForSelector('text=Open-Meteo ensemble', { timeout: 10000 });
await page.screenshot({ path: `${shots}/settings.png`, fullPage: true });
check(true, 'connection test table renders');

// live arming guard
await page.evaluate(() => { location.hash = 'execution'; });
await page.waitForTimeout(300);
await page.selectOption('main select >> nth=0', 'live');
await page.waitForTimeout(300);
const armedBefore = await page.evaluate(() => window.KQE.s.liveArmed);
check(armedBefore === false, 'switching to live does not arm');
await page.click('text=Arm live trading');
await page.waitForTimeout(300);
check(await page.evaluate(() => window.KQE.s.liveArmed) === false, 'arming without acknowledgement is refused');
await page.screenshot({ path: `${shots}/live-guard.png` });

check(errors.length === 0, `no uncaught errors${errors.length ? ': ' + errors.slice(0, 5).join(' | ') : ''}`);
await browser.close();
srv.kill();
console.log(ok ? '\nUI smoke test PASSED' : '\nUI smoke test FAILED');
process.exit(ok ? 0 : 1);
