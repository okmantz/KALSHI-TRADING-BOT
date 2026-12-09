#!/usr/bin/env node
// Win-rate check: win rate and profit after fees on REAL settled Kalshi markets. No account, no key, no orders — public reads only.
//   node cli/winrate.mjs                      report on the price snapshots already saved in bot.state.json (from the bot's Deep Scan)
//   node cli/winrate.mjs --fetch              first read Kalshi's recent settled markets and their pre-close prices (a few minutes), then report
//   node cli/winrate.mjs --state file.json    another state file        --days N    how far back --fetch reads (default 45)
//   node cli/winrate.mjs --json               machine-readable         --demo      plumbing check on the simulated exchange (NOT real results)
import { Engine } from '../js/engine.js';
import { DEFAULTS } from '../js/config.js';
import { openStore, MemStore } from '../js/store.js';
import { winrateReport, formatReport } from '../js/winrate.js';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes('--' + k);
let eng, rows;
if (has('demo')) {
  const { createDemoWorld, demoSettings } = await import('../js/demo.js');
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'kqe-winrate' });
  const s = demoSettings(DEFAULTS); s.learn.deepScan = false;
  eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init();
  await eng.runDeepScan();
  console.log('SIMULATED DATA — a check that the report works, not evidence of anything\n');
} else {
  const store = await openStore({ file: arg('state', 'bot.state.json') });
  const s = structuredClone(DEFAULTS);
  if (has('fetch')) { s.learn.deepDays = Number(arg('days', 45)); }
  eng = new Engine({ settings: s, store });
  await eng.init();
  if (has('fetch')) {
    const sum = await eng.runDeepScan();
    if (!sum || sum.error) { console.error('Could not read Kalshi: ' + (eng.deep.last?.error || 'no answer')); process.exit(2); }
    if (store.flush) await store.flush();
  }
}
rows = await eng.store.all('hist');
if (!rows.length) { console.error('No saved price snapshots. Run with --fetch (reads Kalshi\'s public settled markets) or let the bot finish a Deep Scan first.'); process.exit(1); }
const rep = winrateReport(rows);
console.log(has('json') ? JSON.stringify(rep, null, 2) : formatReport(rep));
process.exit(0);
