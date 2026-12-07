#!/usr/bin/env node
// Research report from the runner's saved state (the same twelve metrics as the dashboard's Research page).
//   node cli/research.mjs [--state state.json] [--json] [--demo]
import { Engine } from '../js/engine.js';
import { DEFAULTS } from '../js/config.js';
import { openStore, MemStore } from '../js/store.js';
import { researchReport, reportRows } from '../js/research.js';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const demo = process.argv.includes('--demo');
let eng;
if (demo) {
  const { createDemoWorld, demoSettings } = await import('../js/demo.js');
  let t = Date.parse('2026-06-10T12:00:00Z');
  const world = createDemoWorld({ now: () => t, seed: 'kqe-research' });
  const s = demoSettings(DEFAULTS); s.autoTrade = true; s.learn.deepScan = false;
  eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
  await eng.init(); eng.running = true;
  for (let i = 0; i < 90; i++) { t += 120_000; await (i % 3 === 0 ? eng.scanFull() : eng.scanHot()); }
  console.log('SIMULATED DATA — a check that the report works, not evidence of profitability\n');
} else {
  const store = await openStore({ file: arg('state', 'bot.state.json') });
  eng = new Engine({ settings: structuredClone(DEFAULTS), store });
  await eng.init();
}
const rep = researchReport(eng);
if (process.argv.includes('--json')) console.log(JSON.stringify(rep, (k, v) => (v === Infinity ? 'Infinity' : v), 2));
else {
  for (const [name, val, n] of reportRows(rep)) console.log(`${name.padEnd(42)} ${String(val ?? '—').padStart(10)}   n=${n}`);
  console.log('');
  for (const v of rep.verdict) console.log(`${v.tone === 'good' ? '✓' : v.tone === 'bad' ? '✗' : '·'} ${v.text}`);
}
process.exit(0);
