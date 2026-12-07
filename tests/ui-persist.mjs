// tests/ui-persist.mjs — the "everything resets when I refresh" story in a real headless browser: create an account, run the
// demo with a $25 bankroll until it trades, refresh, close the tab, sign out and back in — the same trades, learning log, mode
// and settings must still be there. usage: node tests/ui-persist.mjs (needs playwright; skips cleanly with exit 0 without it)
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
let chromium;
try { chromium = createRequire(process.env.PLAYWRIGHT_DIR ? process.env.PLAYWRIGHT_DIR.replace(/\/?$/, '/') : import.meta.url)('playwright').chromium; }
catch { try { chromium = (await import('playwright')).chromium; } catch { console.log('ui-persist: playwright not installed — skipped'); process.exit(0); } }
const chromePath = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
const ROOT = new URL('..', import.meta.url).pathname, PORT = 8111;
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
process.on('exit', () => { try { srv.kill(); } catch { /* already gone */ } }); // a failed run must not leave a server holding the port (the next run would test stale files)
await new Promise((r) => setTimeout(r, 800));
let b;
try { b = await chromium.launch({ ...(chromePath ? { executablePath: chromePath } : {}), args: ['--no-sandbox'] }); }
catch (e) { console.log('ui-persist: no browser available — skipped (' + String(e.message).split('\n')[0] + ')'); srv.kill(); process.exit(0); }
const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
await ctx.addInitScript(() => { try { localStorage.setItem('kqe.tour.off', '1'); } catch { /* no storage */ } }); // the guided tour is exercised in ui-smoke
let ok = true; const chk = (c, m) => { console.log(c ? '  ✓' : '  ✗', m); if (!c) ok = false; };
const errs = [];
const open = async () => { const p = await ctx.newPage(); p.on('pageerror', (e) => errs.push(e.message)); await p.route('**/*', (r) => (r.request().url().startsWith(`http://127.0.0.1:${PORT}`) ? r.continue() : r.abort())); await p.goto(`http://127.0.0.1:${PORT}/`); return p; };
let page = await open();
await page.waitForSelector('.auth');
await page.fill('.authform input[type=email]', 'Owen@Example.com');
await page.click('.authseg button:nth-child(2)').catch(() => {});
await page.fill('.authform input[type=email]', 'Owen@Example.com');
const pws = await page.$$('.authform input[type=password]');
await pws[0].fill('Tr4ding-Engine!'); await pws[1].fill('Tr4ding-Engine!');
await page.click('.authform button[type=submit]');
await page.waitForSelector('.welcome', { timeout: 30000 });
await page.click('.welcome .choice.rec');
await page.waitForFunction(() => window.KQE?.mode === 'demo' && window.KQE.engine.running, null, { timeout: 30000 });
// set a $25 demo bankroll like the owner did, then trade
await page.evaluate(async () => { const A = window.KQE; A.engine.s.paperBankroll = 25; A.save(); await A.engine.resetPaper(25); A.engine.s.autoTrade = true; A.save(); });
// the simulated world is a function of the clock: at some hours a $25 book finds an opening every ~minute, at others it takes
// several — so wait for at least one trade (enough to prove persistence), up to 8 minutes, instead of 3 trades in 4 minutes
await page.waitForFunction(() => window.KQE.engine.trades().length >= 1, null, { timeout: 480000, polling: 2000 });
const before = await page.evaluate(async () => { const e = window.KQE.engine; await e.persist(true); return { n: e.trades().length, preds: e.preds.length, bank: e.s.paperBankroll, eq: e.ledger.snapshot(e.markets, Date.now()).equity }; });
console.log('before reload', before);
await page.reload();
await page.waitForFunction(() => window.KQE?.ready, null, { timeout: 30000 });
const auth1 = await page.$('.auth');
chk(!auth1, 'refresh keeps you signed in');
const after = await page.evaluate(() => { const A = window.KQE, e = A.engine; return { mode: A.mode, running: e.running, n: e.trades().length, preds: e.preds.length, bank: e.s.paperBankroll, auto: e.s.autoTrade }; });
console.log('after reload', after);
chk(after.mode === 'demo', 'refresh reopens Demo mode');
chk(after.running, 'refresh resumes the running engine');
chk(after.n >= before.n, `trades survive refresh (${before.n} → ${after.n})`);
chk(after.preds >= before.preds, `prediction/learning log survives (${before.preds} → ${after.preds})`);
chk(after.bank === 25 && after.auto === true, 'demo bankroll + auto-trade setting survive');
// close the tab and open a new one (new sessionStorage): still signed in by default
await page.close(); page = await open();
await page.waitForFunction(() => window.KQE?.ready || document.querySelector('.auth'), null, { timeout: 30000 });
chk(!(await page.$('.auth')), 'new tab: still signed in (keep-me-signed-in default)');
// sign out, sign back in with different email casing
await page.evaluate(() => { localStorage.removeItem('kqe.session.v1'); sessionStorage.clear(); });
await page.reload(); await page.waitForSelector('.auth .authform');
await page.waitForTimeout(300); // the form focuses its email box 60 ms after painting
await page.fill('.authform input[type=email]', 'nobody@example.com'); await page.fill('.authform input[type=password]', 'whatever-123A!');
await page.click('.authform button[type=submit]');
await page.waitForFunction(() => /No account with this email/.test(document.querySelector('.autherr')?.textContent || ''), null, { timeout: 30000 })
  .catch(async (e) => { console.log('auth error text was:', await page.evaluate(() => document.querySelector('.autherr')?.textContent), await page.evaluate(() => document.querySelector('.authseg .on')?.textContent)); throw e; });
chk(true, 'unknown email gets a clear "not in this browser" message');
await page.fill('.authform input[type=email]', ' owen@example.com '); await page.fill('.authform input[type=password]', 'Tr4ding-Engine! ');
await page.click('.authform button[type=submit]');
await page.waitForFunction(() => window.KQE?.ready, null, { timeout: 30000 });
const back = await page.evaluate(() => ({ email: window.KQE.account?.email, n: window.KQE.engine.trades().length, mode: window.KQE.mode }));
chk(back.email === 'owen@example.com' && back.n >= before.n && back.mode === 'demo', `sign back in → same account, same ${back.n} trades`);
chk(errs.length === 0, 'no page errors ' + errs.join(' | '));
await b.close(); srv.kill(); console.log(ok ? 'PASS' : 'FAIL'); process.exit(ok ? 0 : 1);
