// scripts/build-webapp.mjs — the downloadable WEB APP: one zip per computer type. Unzip, double-click "Start Kalshi Quant", and the
// dashboard opens in your normal web browser. Inside: the same files as the website, the small local server (so live orders work), a copy
// of the official Node.js program that runs it, and the start file. Nothing is compiled, patched or installed.
//
// Build it ON the system it is for (the bundled Node is the one running this script):
//   node scripts/build-webapp.mjs [--label Windows] [--out dist-web] [--skip-smoke]
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, copyFileSync, chmodSync, statSync, mkdtempSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, platform, arch } from 'node:os';
import { createHash } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OS = platform(), ARCH = arch();
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const OUT = resolve(ROOT, opt('--out', 'dist-web'));
const LABEL = opt('--label', OS === 'win32' ? 'Windows' : OS === 'darwin' ? `macOS-${ARCH === 'arm64' ? 'AppleSilicon' : 'Intel'}` : `Linux-${ARCH === 'arm64' ? 'ARM64' : 'x64'}`);
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const step = (s) => console.log(`\n▶ ${s}`);

step('Copy the app');
rmSync(OUT, { recursive: true, force: true });
const NAME = 'Kalshi-Quant-Web';
const stage = join(OUT, NAME);
mkdirSync(join(stage, 'runtime'), { recursive: true });
for (const p of ['index.html', 'manifest.webmanifest', 'sw.js', 'css', 'js', 'icons', 'worker', 'docs', 'desktop/server.mjs', 'desktop/lib', 'desktop/vendor', 'package.json']) {
  if (!existsSync(join(ROOT, p))) throw new Error(`missing ${p}`);
  cpSync(join(ROOT, p), join(stage, p), { recursive: true });
}

step('Add the Node.js runtime and the start file');
const node = join(stage, 'runtime', OS === 'win32' ? 'node.exe' : 'node');
copyFileSync(process.execPath, node);
if (OS !== 'win32') chmodSync(node, 0o755);
writeFileSync(join(stage, 'runtime', 'README.txt'), `Node.js ${process.version} (https://nodejs.org), MIT licensed. Licence: https://github.com/nodejs/node/blob/main/LICENSE\n`);
const start = OS === 'win32' ? 'Start Kalshi Quant.bat' : OS === 'darwin' ? 'Start Kalshi Quant.command' : 'start-kalshi-quant.sh';
const from = OS === 'win32' ? 'run_web.bat' : OS === 'darwin' ? 'run_web.command' : 'run_web.sh';
if (OS === 'win32') writeFileSync(join(stage, start), readFileSync(join(ROOT, 'launchers', from), 'utf8').replace(/\r?\n/g, '\r\n'));
else copyFileSync(join(ROOT, 'launchers', from), join(stage, start));
if (OS !== 'win32') chmodSync(join(stage, start), 0o755);
const how = OS === 'win32' ? [`Double-click "${start}".`, '"Windows protected your PC"? Click "More info" then "Run anyway".', 'Windows Firewall asks? Allow it on Private networks (needed only for your phone).']
  : OS === 'darwin' ? [`First time: right-click "${start}" and choose Open, then Open.`, 'Still blocked? System Settings > Privacy & Security > "Open Anyway".', 'After that, double-click it.']
    : [`Open a terminal in this folder and run:  bash ${start}`, 'Chromebook: turn on the Linux development environment and unzip it there first.'];
writeFileSync(join(stage, 'READ-ME-FIRST.txt'), [`Kalshi Quant web app v${VERSION}`, '', 'Unzip the WHOLE folder somewhere you will keep it.', ...how, '', 'It opens in your web browser (http://localhost:8787). Keep the black window open while you use it.',
  'Then: create your account, connect your Kalshi key, and go live from the app.', 'To update: close the old window first, then use the new zip\'s Start file. Your account stays in your browser.', '', 'Trading can lose money. No profit is promised or implied.', ''].join(OS === 'win32' ? '\r\n' : '\n'));

if (!argv.includes('--skip-smoke')) {
  step('Smoke test: start it exactly as shipped and request its pages');
  const data = mkdtempSync(join(tmpdir(), 'kqe-web-'));
  const port = 18400 + Math.floor(Math.random() * 400);
  const child = spawn(node, ['desktop/server.mjs', '--no-open', '--port', String(port), '--data', data], { cwd: stage, stdio: 'inherit' });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { await new Promise((r) => setTimeout(r, 500)); try { up = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { /* not yet */ } }
    if (!up) throw new Error('the app did not start');
    for (const [path, must] of [['/', 'KQE_DESKTOP'], ['/js/app.js', 'boot'], ['/js/installui.js', 'webAppButtons'], ['/css/app.css', '{'], ['/phone', '<'], ['/desktop/api/info', 'kalshi-quant'], ['/kalshi/health', 'relay']]) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      const t = await r.text();
      if (!r.ok || !t.includes(must)) throw new Error(`${path} → ${r.status}`);
      console.log('  ✓', path);
    }
    const hidden = await fetch(`http://127.0.0.1:${port}/runtime/README.txt`);
    if (hidden.status !== 404) throw new Error('the runtime folder must not be served');
    console.log('  ✓ runtime folder is not served');
  } finally {
    const gone = new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
    child.kill();
    await gone; // Windows keeps node.exe and the log locked until the process has really ended
    try { rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a temp folder; the system cleans it */ }
  }
}

step('Zip');
const zip = join(OUT, `Kalshi-Web-App-${LABEL}.zip`);
if (OS === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${stage}' -DestinationPath '${zip}' -Force`], { stdio: 'inherit' });
else execFileSync('zip', ['-r', '-y', '-q', zip, NAME], { cwd: OUT, stdio: 'inherit' });
writeFileSync(zip + '.sha256', `${createHash('sha256').update(readFileSync(zip)).digest('hex')}  Kalshi-Web-App-${LABEL}.zip\n`);
console.log(`\n✓ Kalshi-Web-App-${LABEL}.zip (${(statSync(zip).size / 1048576).toFixed(1)} MB) — v${VERSION}`);
