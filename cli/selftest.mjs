#!/usr/bin/env node
// Runs every strategy/bot against the simulated exchange. Exit code 1 if any check fails.  usage: npm run selftest
import { runSelfTest } from '../js/selftest.js';
const res = await runSelfTest({ onProgress: (r) => console.log(r.ok ? '  ✓' : '  ✗', `[${r.group}] ${r.name}`, r.ok ? '' : '\n      ' + r.detail) });
console.log('\nPer-strategy (simulated data — NOT evidence of profitability):');
for (const x of res.summary) console.log(`  ${x.family.padEnd(12)} candidates ${String(x.candidates).padStart(4)}  resolved ${String(x.resolved).padStart(4)}  trades ${String(x.trades).padStart(3)}  P&L $${x.pnl.toFixed(2)}`);
console.log(`\n${res.passed} passed, ${res.failed} failed (${(res.ms / 1000).toFixed(1)}s)`);
process.exit(res.failed ? 1 : 0);
