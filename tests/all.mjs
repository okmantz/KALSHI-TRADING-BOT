// tests/all.mjs — runs every offline test file in parallel (they share nothing), prints each file's result, exits non-zero if any file fails.
// `npm run test:serial` runs the same files one after another (identical results, slower — useful when debugging a single failure).
import { spawn } from 'node:child_process';
import os from 'node:os';

const FILES = ['run', 'engine2', 'engine3', 'engine4', 'engine5', 'engine6', 'engine7', 'engine8', 'engine9', 'engine10', 'engine11', 'engine12', 'engine13', 'engine14', 'engine15', 'engine16', 'engine17', 'engine18', 'engine19', 'engine20', 'engine21'].map((n) => `tests/${n}.mjs`);
const width = Math.max(2, Math.min(FILES.length, os.cpus().length));
const t0 = Date.now();
const results = [];
let next = 0;

const runOne = (file) => new Promise((resolve) => {
  const t = Date.now();
  const p = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => resolve({ file, code, out, s: ((Date.now() - t) / 1000).toFixed(0) }));
});

async function worker() {
  while (next < FILES.length) {
    const r = await runOne(FILES[next++]);
    results.push(r);
    const tail = (r.out.trim().split('\n').pop() || '').trim();
    console.log(`${r.code === 0 ? '✓' : '✗'} ${r.file.padEnd(20)} ${tail}  (${r.s}s)`);
    if (r.code !== 0) console.log(r.out.split('\n').filter((l) => /✗|Error|assert/i.test(l) || /^\s{4,}/.test(l)).slice(0, 40).join('\n'));
  }
}
await Promise.all(Array.from({ length: width }, worker));

const bad = results.filter((r) => r.code !== 0);
const total = results.reduce((n, r) => n + (+(/(\d+) passed/.exec(r.out)?.[1] || 0)), 0);
console.log(`\n${total} tests passed in ${results.length - bad.length}/${results.length} files (${((Date.now() - t0) / 1000).toFixed(0)}s wall)${bad.length ? ` — FAILED: ${bad.map((r) => r.file).join(', ')}` : ''}`);
process.exit(bad.length ? 1 : 0);
