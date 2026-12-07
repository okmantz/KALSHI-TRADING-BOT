#!/usr/bin/env node
// Headless demo: the real bot trades against the simulated exchange on a virtual clock, then prints a report.
//   node cli/demo.mjs [--minutes 120] [--seed name]      (also: node cli/run.mjs --demo)
import { Engine } from '../js/engine.js';
import { createDemoWorld, demoSettings } from '../js/demo.js';
import { DEFAULTS } from '../js/config.js';
import { MemStore } from '../js/store.js';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const minutes = +arg('minutes', 120), seed = arg('seed', 'kqe-cli-demo');
let t = Date.parse('2026-06-10T12:00:00Z');
const world = createDemoWorld({ now: () => t, seed });
const s = demoSettings(DEFAULTS); s.autoTrade = true; s.learn.deepScan = false;
const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now: () => t, demo: true });
await eng.init(); eng.running = true;
let i = 0;
for (let m = 0; m < minutes; m += 2) { t += 120_000; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); }
const st = eng.getState(), stats = eng.ledger.stats();
console.log(`SIMULATED DATA — not evidence of profitability`);
console.log(`virtual ${minutes} min | markets ${st.scan.nMarkets} | candidates ${eng.cands.length} | arbs seen ${st.arbs.length}`);
console.log(`equity $${st.snap.equity.toFixed(2)} | open ${st.snap.openCount} | closed ${stats.n} | realised P&L $${stats.pnl.toFixed(2)}`);
