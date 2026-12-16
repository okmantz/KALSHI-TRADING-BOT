// tests/all.mjs — runs every offline test file in parallel (they share nothing), prints each file's result, exits non-zero if any file fails.
// `npm run test:serial` runs the same files one after another (identical results, slower — useful when debugging a single failure).
import { spawn } from 'node:child_process';
import os from 'node:os';

const FILES = ['run', 'engine2', 'engine3', 'engine4', 'engine5', 'engine6', 'engine7', 'engine8', 'engine9', 'engine10', 'engine11', 'engine12', 'engine13', 'engine14', 'engine15', 'engine16', 'engine17', 'engine18', 'engine19', 'engine20', 'engine21', 'engine22', 'engine23', 'engine24', 'engine25', 'engine26', 'engine27', 'engine28', 'engine29', 'engine30'].map((n) => `tests/${n}.mjs`);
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

const detail = (out) => out.split('\n').filter((l) => /✗|Error|assert/i.test(l) || /^\s{4,}/.test(l)).slice(0, 40).join('\n');
/** GitHub shows `::error::` / `::warning::` lines on the run's summary page (job logs need a sign-in; these do not) */
const annotate = (level, file, text) => { if (process.env.GITHUB_ACTIONS) console.log(`::${level} file=${file}::${String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`); };
const report = (r) => console.log(`${r.code === 0 ? '✓' : '✗'} ${r.file.padEnd(20)} ${(r.out.trim().split('\n').pop() || '').trim()}  (${r.s}s)`);

async function worker() {
  while (next < FILES.length) {
    const r = await runOne(FILES[next++]);
    results.push(r);
    report(r);
    if (r.code !== 0) console.log(detail(r.out));
  }
}
await Promise.all(Array.from({ length: width }, worker));

// A file that failed while everything ran at once is run again ALONE. Failing twice is a real failure. Passing the second time means a
// timing-sensitive test: the build goes on, and the warning below says which one so it can be fixed. TEST_RETRY=0 turns this off.
const flaky = [];
for (let i = 0; i < results.length; i++) {
  const first = results[i];
  if (first.code === 0 || process.env.TEST_RETRY === '0') continue;
  console.log(`\nretrying ${first.file} on its own…`);
  const again = await runOne(first.file);
  report(again);
  if (again.code === 0) { flaky.push(first.file); annotate('warning', first.file, `Passed only on the second try (timing-sensitive). First run:\n${detail(first.out)}`); results[i] = again; }
  else { console.log(detail(again.out)); results[i] = again; }
}
for (const r of results) if (r.code !== 0) annotate('error', r.file, detail(r.out) || r.out.slice(-3000));

const bad = results.filter((r) => r.code !== 0);
const total = results.reduce((n, r) => n + (+(/(\d+) passed/.exec(r.out)?.[1] || 0)), 0);
console.log(`\n${total} tests passed in ${results.length - bad.length}/${results.length} files (${((Date.now() - t0) / 1000).toFixed(0)}s wall)${flaky.length ? ` — needed a second try: ${flaky.join(', ')}` : ''}${bad.length ? ` — FAILED: ${bad.map((r) => r.file).join(', ')}` : ''}`);
process.exit(bad.length ? 1 : 0);
