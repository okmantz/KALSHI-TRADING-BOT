#!/usr/bin/env node
// Headless 24/7 runner: the same engine as the dashboard, no browser, no CORS. Safe by default (paper mode).
//
//   node cli/run.mjs                      start the bot (reads settings from environment / .env / --config)
//   node cli/run.mjs --check              connect, test every feed + your Kalshi key, print a report, exit (0 = all good)
//   node cli/run.mjs --demo [--minutes N] bot vs the simulated exchange, then exit (no account needed)
//   node cli/run.mjs --verify-orders     (Kalshi DEMO only) place → see → cancel a 1¢ test order with your key, then exit (0 = the whole order path works)
//   node cli/run.mjs --minutes N          run for N minutes, then stop cleanly (state saved, resting orders cancelled). The GitHub Actions
//                                         workflow uses this: each run lasts under an hour and the next one picks up from the saved state.
//
// Environment (put these in .env — see .env.example):
//   KALSHI_KEY_ID, KALSHI_PRIVATE_KEY_FILE | KALSHI_PRIVATE_KEY, KALSHI_ENV=prod|demo
//   KQE_MODE=paper|live   KQE_STYLE=safe|balanced|active|sprint|challenge   KQE_AUTOTRADE=1   KQE_BANKROLL=1000
//   KQE_GROWTH=auto|always|off   KQE_GROWTH_THRESHOLD=100   (small-account Turbo: see Settings → Trading style)
//   bot.config.json (optional, next to package.json): any settings object — e.g. the file the dashboard's "Export for 24/7" button writes
//   KQE_ARM_LIVE=I_UNDERSTAND (live only)   KQE_MAX_ORDER_USD=25   KQE_TRADE_NOW=1 (live: every strategy may trade real money right away)
//   KQE_WEBHOOK_URL  (Discord / Slack / ntfy / any JSON webhook)     KQE_ODDS_API_KEY (optional sports consensus)
//   KQE_STATUS_PORT=8787  KQE_STATUS_TOKEN=<secret>   (health + status page for your phone / uptime monitor)
//   KQE_HEARTBEAT_URL   a "dead-man's switch" URL (healthchecks.io, Better Stack, Uptime Kuma push…): pinged every 5 min while the bot is healthy, so YOU get
//                       alerted if the server dies, loses internet or the bot hangs — the one failure the bot cannot report itself
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { Engine } from '../js/engine.js';
import { DEFAULTS, deepMerge, applyPreset, PRESETS, migrateSettings } from '../js/config.js';
import { openStore } from '../js/store.js';
import { Notifier } from '../js/alerts.js';
import { ENVS } from '../js/kalshi.js';
import { watchdogLimitMs, isStalled, pingHeartbeat } from '../js/health.js';

try { if (fs.existsSync('.env') && process.loadEnvFile) process.loadEnvFile('.env'); } catch (e) { console.error('Could not read .env:', e.message); process.exit(2); } // KEY=value lines; real environment variables win
if (process.argv.includes('--demo')) { await import('./demo.mjs'); process.exit(0); }

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const E = process.env;
const cfgFile = arg('config') || (fs.existsSync('bot.config.json') ? 'bot.config.json' : ''), stateFile = arg('state', E.KQE_STATE_FILE || 'kqe-state.json');
const checkOnly = process.argv.includes('--check');
const runMinutes = +arg('minutes', 0);

let s = structuredClone(DEFAULTS);
if (E.KQE_STYLE) { if (!PRESETS[E.KQE_STYLE]) { console.error(`KQE_STYLE must be one of: ${Object.keys(PRESETS).join(', ')}`); process.exit(2); } applyPreset(s, E.KQE_STYLE); }
if (cfgFile) {
  try { const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); s = migrateSettings(deepMerge(s, raw), raw.version); }
  catch (e) { console.error(`Could not read ${cfgFile}: ${e.message}`); process.exit(2); }
  for (const k of ['keyId', 'rememberKey', 'liveArmed', 'mode']) s[k] = DEFAULTS[k]; // a config file can never carry credentials, arm live trading, or switch to live (only KQE_MODE can)
}
if (E.KALSHI_ENV) {
  // an unknown name used to fall through to the real-money host without a word (KALSHI_ENV=production, KQE_ENV=demo…): refuse instead
  if (!Object.hasOwn(ENVS, E.KALSHI_ENV)) { console.error(`KALSHI_ENV must be one of: ${Object.keys(ENVS).join(', ')} (got "${E.KALSHI_ENV}"). demo = practice money, prod = real money.`); process.exit(2); }
  s.env = E.KALSHI_ENV;
}
if (E.KALSHI_KEY_ID) s.keyId = E.KALSHI_KEY_ID;
if (E.KQE_MODE) s.mode = E.KQE_MODE;
if (E.KQE_BANKROLL) s.paperBankroll = +E.KQE_BANKROLL;
if (E.KQE_MAX_ORDER_USD) s.risk.maxOrderUsd = +E.KQE_MAX_ORDER_USD;
if (E.KQE_ODDS_API_KEY) s.sports.oddsApiKey = E.KQE_ODDS_API_KEY;
if (E.KQE_AUTOTRADE) s.autoTrade = E.KQE_AUTOTRADE === '1';
if (E.KQE_GROWTH) { if (!['auto', 'always', 'off'].includes(E.KQE_GROWTH)) { console.error('KQE_GROWTH must be auto, always or off'); process.exit(2); } s.growth.mode = E.KQE_GROWTH; }
if (E.KQE_TRADE_NOW) s.edge.requireGate = E.KQE_TRADE_NOW !== '1';
if (E.KQE_GROWTH_THRESHOLD) s.growth.threshold = Math.max(1, +E.KQE_GROWTH_THRESHOLD || 100);
if (!['paper', 'live'].includes(s.mode)) { console.error('KQE_MODE must be paper or live'); process.exit(2); }
const wantLive = s.mode === 'live';
if (wantLive && !E.KALSHI_ENV) { console.error('Live mode needs KALSHI_ENV set on purpose: demo (practice money) or prod (real money). The default is not assumed for you.'); process.exit(2); }
s.liveArmed = false; // armed below, only after the account has been read successfully

if (runMinutes && runMinutes < 25) s.learn.deepMaxMarkets = Math.min(s.learn.deepMaxMarkets ?? 12000, 2500); // a short scheduled run must be able to finish its scan

const store = await openStore({ file: stateFile });
const engine = new Engine({ settings: s, store });
await engine.init();
const pem = E.KALSHI_PRIVATE_KEY || (E.KALSHI_PRIVATE_KEY_FILE ? fs.readFileSync(E.KALSHI_PRIVATE_KEY_FILE, 'utf8') : '');
if (s.keyId && pem) {
  try { await engine.setSigner(s.keyId, pem); } catch (e) { console.error('Could not load your private key:', e.message); process.exit(2); }
}

const notifier = new Notifier({ url: E.KQE_WEBHOOK_URL, name: `Kalshi bot (${s.mode}/${s.env})` });
notifier.attach(engine);
engine.on('log', (l) => console.log(new Date().toISOString(), (l.level || 'info').padEnd(5), l.text));

if (checkOnly) {
  const rows = await engine.diagnostics();
  let bad = 0;
  for (const r of rows) { if (r.ok === false) bad++; console.log(`${r.ok === true ? '  OK ' : r.ok === false ? ' FAIL' : ' skip'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`); }
  if (wantLive && !engine.signer) { console.log(' FAIL  live mode needs KALSHI_KEY_ID and a private key'); bad++; }
  console.log(bad ? `\n${bad} check(s) failed.` : '\nAll checks passed.');
  process.exit(bad ? 1 : 0);
}

if (process.argv.includes('--verify-orders')) {
  const steps = await engine.verifyOrderPath(); // refuses anything but the Kalshi demo environment
  for (const st of steps) console.log(`${st.ok ? '  OK ' : ' FAIL'}  ${st.step} — ${st.detail}`);
  const bad = steps.filter((x) => !x.ok).length;
  console.log(bad ? `\n${bad} step(s) failed — do not go live until this passes on the demo environment.` : '\nThe order path works with your key (demo).');
  process.exit(bad ? 1 : 0);
}

if (wantLive) {
  if (!engine.signer) { console.error('Live mode needs KALSHI_KEY_ID and KALSHI_PRIVATE_KEY_FILE (or KALSHI_PRIVATE_KEY).'); process.exit(2); }
  if (E.KQE_ARM_LIVE !== 'I_UNDERSTAND') console.log('Live mode selected but KQE_ARM_LIVE=I_UNDERSTAND is not set — running as a read-only observer (no orders will be sent).');
  else {
    try { await engine.armLive(); } catch (e) { console.error('Could not arm live trading (nothing was sent):', e.message); process.exit(2); }
  }
}
console.log(`mode=${s.mode} env=${s.env} style=${s.style} autoTrade=${s.autoTrade} armed=${s.liveArmed} turbo=${s.growth.mode}${s.growth.mode === 'auto' ? `(≤$${s.growth.threshold})` : ''} state=${stateFile}${runMinutes ? ` runFor=${runMinutes}min` : ''}`);
if (!s.autoTrade) console.log('Auto-trade is OFF (set KQE_AUTOTRADE=1 to let the bot place trades).');
notifier.push('info', `started — ${s.mode} on ${s.env}, ${s.autoTrade ? 'auto-trading' : 'watching only'}${s.liveArmed ? ', LIVE ARMED' : ''}`);
engine.start();

// ---- status endpoint (optional): /healthz for uptime monitors, /status (Bearer token) for you
const startedAt = Date.now();
const status = () => {
  const st = engine.getState();
  return {
    ok: engine.running && Date.now() - (st.scan.lastFull || startedAt) < Math.max(10 * s.scan.fullEverySec * 1000, 15 * 60_000), // never scanned within the grace period = unhealthy
    mode: s.mode, env: s.env, style: s.style, armed: s.liveArmed, autoTrade: s.autoTrade, running: engine.running, turbo: +engine.turbo().toFixed(2),
    equity: +st.snap.equity.toFixed(2), cash: +st.snap.cash.toFixed(2), open: st.snap.openCount, dayStart: +st.snap.dayStart.toFixed(2),
    kill: st.kill, pause: st.pause?.until > Date.now() ? st.pause : null, dayHalt: st.dayHalt.on ? st.dayHalt : null,
    lastScan: st.scan.lastFull, markets: st.scan.nMarkets, candidates: engine.cands.length, errors: st.scan.errors,
    niche: Object.fromEntries(Object.entries(st.niche || {}).map(([k, v]) => [k, { status: v.status, mult: +v.mult.toFixed(2) }])),
    lastReconcile: engine.executor.lastReconcile?.at || null, cashDrift: engine.executor.cashDrift, milestone: engine._ms?.[s.mode === 'live' ? 'live' : 'paper'] ?? null,
    execution: { orders: engine.executor.audit.orders, fromFillsLedger: engine.executor.audit.fromFills, mismatches: engine.executor.audit.mismatches, slippageUsd: +engine.executor.audit.slippageUsd.toFixed(2), feeModelUsd: +engine.executor.audit.modelFee.toFixed(2), feeActualUsd: +engine.executor.audit.actualFee.toFixed(2) },
    recent: engine.logs.slice(-15).map((l) => `${new Date(l.ts).toISOString()} ${l.level} ${l.text}`),
  };
};
const port = +(E.KQE_STATUS_PORT || 0), token = E.KQE_STATUS_TOKEN || '';
if (port) {
  if (!token) console.log('KQE_STATUS_TOKEN is not set: only /healthz will be served.');
  http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/healthz') { const o = status(); return send(o.ok ? 200 : 503, { ok: o.ok }); }
    const sha = (x) => crypto.createHash('sha256').update(String(x)).digest();
    if (req.url === '/status' && token && crypto.timingSafeEqual(sha(req.headers.authorization || ''), sha(`Bearer ${token}`))) return send(200, status());
    send(404, { error: 'not found' });
  }).listen(port, E.KQE_STATUS_HOST || '0.0.0.0', () => console.log(`status endpoint on :${port}  (/healthz${token ? ', /status' : ''})`));
}

// ---- heartbeat + periodic summary
const beat = () => { try { fs.writeFileSync(stateFile + '.heartbeat', JSON.stringify({ ts: Date.now(), ...status() })); } catch { /* read-only disk */ } };
setInterval(() => { beat(); const o = status(); console.log(`equity=$${o.equity.toFixed(2)} open=${o.open} cands=${o.candidates} niche=${JSON.stringify(o.niche)}`); }, 60_000).unref?.();
beat();
setInterval(() => notifier.push('info', `daily summary — equity $${status().equity}, ${status().open} open position(s)`), 24 * 3600_000).unref?.();

// ---- watchdog: a hung scan must never leave a live bot silently dead while the process still looks alive. If nothing has completed for
// a long time, exit non-zero so the supervisor (Docker / pm2 / systemd / the next Actions run) starts a fresh process. State is saved first.
const wdLimit = watchdogLimitMs(s);
setInterval(() => {
  const st = engine.getState();
  if (isStalled({ running: engine.running, lastFull: st.scan.lastFull, lastHot: st.scan.lastHot, startedAt, limitMs: wdLimit })) bye(1, `watchdog: no scan has completed for ${Math.round(wdLimit / 60_000)}+ min — restarting`);
}, 60_000).unref?.();

// ---- dead-man's switch: ping an external monitor while healthy (it alerts YOU when the pings stop)
const hb = E.KQE_HEARTBEAT_URL;
if (hb) {
  const ping = () => pingHeartbeat(hb, status().ok);
  setInterval(ping, 5 * 60_000).unref?.();
  setTimeout(ping, 20_000).unref?.();
  console.log('heartbeat pings enabled (every 5 min while healthy)');
}

// ---- shutdown / crash handling: persist, cancel resting live orders, exit so the supervisor restarts us
let closing = false;
const bye = async (code = 0, why = 'stopping') => {
  if (closing) return; closing = true;
  console.log(why);
  try { engine.stop(); if (s.liveArmed) await engine.executor.cancelAllLive(); await engine.persist(true); await notifier.flush(); } catch (e) { console.error(e); }
  process.exit(code);
};
if (runMinutes > 0) setTimeout(() => bye(0, `time box of ${runMinutes} min reached — state saved`), runMinutes * 60_000);
process.on('SIGINT', () => bye(0, 'SIGINT'));
process.on('SIGTERM', () => bye(0, 'SIGTERM'));
process.on('uncaughtException', (e) => { console.error('uncaught', e); notifier.push('error', 'crashed: ' + e.message); bye(1, 'crash'); });
process.on('unhandledRejection', (e) => { console.error('unhandled rejection', e); engine.logMsg('error', 'unhandled: ' + (e?.message || e)); });
