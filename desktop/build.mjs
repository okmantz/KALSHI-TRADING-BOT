// desktop/build.mjs — package the desktop app for the computer this runs on (Windows, macOS or Linux), as one zip:
//   Windows:  Kalshi-Quant-Windows.zip      → Kalshi Quant/KalshiQuant.exe + www/ + READ-ME-FIRST.txt
//   macOS:    Kalshi-Quant-macOS-<arch>.zip → Kalshi Quant.app (double-click; first time right-click → Open)
//   Linux:    Kalshi-Quant-Linux-<arch>.zip → kalshi-quant/KalshiQuant + www/ (also for Chromebook "Linux development environment")
//
// How: the server (desktop/server.mjs + the two relay/sync workers + a QR library) is bundled into one file with esbuild and
// injected into a copy of the Node.js program itself (Node "single executable application", SEA). No Node install needed to run it.
// Then the built program is STARTED and its pages requested (smoke test) before the zip is written.
//
// usage (CI: .github/workflows/desktop.yml):  node desktop/build.mjs [--label Windows] [--out dist-desktop] [--skip-smoke]
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, copyFileSync, chmodSync, statSync, mkdtempSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, platform, arch } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OS = platform(), ARCH = arch();
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const OUT = resolve(ROOT, opt('--out', 'dist-desktop'));
const LABEL = opt('--label', OS === 'win32' ? 'Windows' : OS === 'darwin' ? `macOS-${ARCH === 'arm64' ? 'AppleSilicon' : 'Intel'}` : `Linux-${ARCH === 'arm64' ? 'ARM64' : 'x64'}`);
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const npx = OS === 'win32' ? 'npx.cmd' : 'npx';
// Windows can only start npx/npm (.cmd files) through the shell, so quote arguments for cmd.exe there
const winQuote = (a) => (/[\s"]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a);
const sh = (cmd, args, o = {}) => {
  const viaShell = OS === 'win32' && /\.cmd$/.test(cmd);
  console.log('  $', cmd, args.join(' '));
  return execFileSync(cmd, viaShell ? args.map(winQuote) : args, { stdio: 'inherit', shell: viaShell, ...o });
};
const step = (s) => console.log(`\n▶ ${s}`);

if (Number(process.versions.node.split('.')[0]) < 22) { console.error('Needs Node 22+ to build (single-executable support).'); process.exit(1); }
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const work = join(OUT, 'work');
mkdirSync(work, { recursive: true });

// ---- 1. the dashboard files (the same ones GitHub Pages serves)
step('Copy the dashboard');
const www = join(work, 'www');
for (const p of ['index.html', 'manifest.webmanifest', 'sw.js', 'css', 'js', 'icons', 'worker', 'docs']) {
  if (!existsSync(join(ROOT, p))) throw new Error(`missing ${p}`);
  cpSync(join(ROOT, p), join(www, p), { recursive: true });
}
writeFileSync(join(www, 'build.json'), JSON.stringify({ version: VERSION, build: process.env.GITHUB_RUN_NUMBER || 'local', commit: (process.env.GITHUB_SHA || '').slice(0, 7), platform: 'desktop', os: OS, arch: ARCH }));

// ---- 2. bundle the server into one CommonJS file
step('Bundle the server');
const bundle = join(work, 'server.cjs');
sh(npx, ['--yes', 'esbuild@0.24.2', join(ROOT, 'desktop', 'server.mjs'), '--bundle', '--platform=node', '--format=cjs', '--target=node22', `--outfile=${bundle}`, '--define:process.env.KQE_SEA="1"', '--log-level=warning', '--log-override:empty-import-meta=silent'], { cwd: ROOT });

// ---- 3. single executable: blob → copy of node → inject
step('Build the program (Node single executable)');
const seaCfg = join(work, 'sea-config.json');
const blob = join(work, 'sea-prep.blob');
writeFileSync(seaCfg, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }));
sh(process.execPath, ['--experimental-sea-config', seaCfg]);
const exeName = OS === 'win32' ? 'KalshiQuant.exe' : 'KalshiQuant';
const exe = join(work, exeName);
copyFileSync(process.execPath, exe);
if (OS !== 'win32') chmodSync(exe, 0o755);
if (OS === 'darwin') sh('codesign', ['--remove-signature', exe]);
if (OS === 'win32') { // name + icon in Task Manager and in the Windows Firewall prompt ("Kalshi Quant", not "Node.js")
  try {
    const ico = join(work, 'app.ico');
    writeFileSync(ico, pngToIco(readFileSync(join(ROOT, 'icons', 'icon-192.png'))));
    const rc = join(work, 'rcedit');
    sh(OS === 'win32' ? 'npm.cmd' : 'npm', ['install', '--prefix', rc, 'rcedit@4.0.1', '--no-audit', '--no-fund', '--loglevel=error']);
    sh(join(rc, 'node_modules', 'rcedit', 'bin', ARCH === 'ia32' ? 'rcedit.exe' : 'rcedit-x64.exe'), [exe, '--set-icon', ico, '--set-version-string', 'ProductName', 'Kalshi Quant', '--set-version-string', 'FileDescription', 'Kalshi Quant', '--set-version-string', 'CompanyName', 'T58 Trading', '--set-version-string', 'OriginalFilename', exeName, '--set-file-version', VERSION, '--set-product-version', VERSION]);
  } catch (e) { console.warn('  (could not set the Windows icon/name — the app works anyway):', e.message); }
}
sh(npx, ['--yes', 'postject@1.0.0-alpha.6', exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', SENTINEL, ...(OS === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : [])]);

// ---- 4. lay out the package
step('Lay out the package');
const stage = join(OUT, 'stage');
let pkgRoot, runExe;
const readme = readFileSync(join(ROOT, 'desktop', 'READ-ME-FIRST.txt'), 'utf8').replace(/\{\{VERSION\}\}/g, VERSION);
if (OS === 'darwin') {
  const app = join(stage, 'Kalshi Quant.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true });
  copyFileSync(exe, join(app, 'Contents', 'MacOS', exeName)); chmodSync(join(app, 'Contents', 'MacOS', exeName), 0o755);
  cpSync(www, join(app, 'Contents', 'Resources', 'www'), { recursive: true });
  let icon = '';
  try { macIcon(join(ROOT, 'icons', 'icon-512.png'), join(app, 'Contents', 'Resources', 'AppIcon.icns')); icon = '<key>CFBundleIconFile</key><string>AppIcon</string>'; } catch (e) { console.warn('  (no app icon):', e.message); }
  writeFileSync(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Kalshi Quant</string><key>CFBundleDisplayName</key><string>Kalshi Quant</string>
<key>CFBundleIdentifier</key><string>com.t58trading.kalshiquant</string><key>CFBundleExecutable</key><string>${exeName}</string>
<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>${VERSION}</string><key>CFBundleVersion</key><string>${VERSION}</string>
<key>LSMinimumSystemVersion</key><string>11.0</string><key>LSUIElement</key><true/>${icon}
<key>NSLocalNetworkUsageDescription</key><string>Lets your phone open Kalshi Quant on this Mac over Wi-Fi.</string>
</dict></plist>
`);
  sh('codesign', ['--force', '--deep', '--sign', '-', app]); // ad-hoc signature: required on Apple silicon
  writeFileSync(join(stage, 'READ-ME-FIRST.txt'), readme);
  pkgRoot = stage; runExe = join(app, 'Contents', 'MacOS', exeName);
} else {
  const dir = join(stage, OS === 'win32' ? 'Kalshi Quant' : 'kalshi-quant');
  mkdirSync(dir, { recursive: true });
  copyFileSync(exe, join(dir, exeName)); if (OS !== 'win32') chmodSync(join(dir, exeName), 0o755);
  cpSync(www, join(dir, 'www'), { recursive: true });
  writeFileSync(join(dir, 'READ-ME-FIRST.txt'), OS === 'win32' ? readme.replace(/\n/g, '\r\n') : readme);
  if (OS === 'linux') { writeFileSync(join(dir, 'start-kalshi-quant.sh'), '#!/bin/sh\ncd "$(dirname "$0")" && exec ./KalshiQuant "$@"\n'); chmodSync(join(dir, 'start-kalshi-quant.sh'), 0o755); }
  pkgRoot = stage; runExe = join(dir, exeName);
}

// ---- 5. start the BUILT program and request its pages
if (!argv.includes('--skip-smoke')) {
  step('Smoke test: start the built program');
  await smoke(runExe);
}

// ---- 6. zip
step('Zip');
const zipName = `Kalshi-Quant-${LABEL}.zip`;
const zip = join(OUT, zipName);
if (OS === 'darwin') sh('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', join(stage, 'Kalshi Quant.app'), zip]), sh('zip', ['-j', zip, join(stage, 'READ-ME-FIRST.txt')]);
else if (OS === 'win32') sh('tar', ['-a', '-c', '-f', zip, '-C', stage, 'Kalshi Quant']);
else sh('zip', ['-r', '-y', '-q', zip, 'kalshi-quant'], { cwd: stage });
const mb = (statSync(zip).size / 1048576).toFixed(1);
const { createHash } = await import('node:crypto');
writeFileSync(zip + '.sha256', `${createHash('sha256').update(readFileSync(zip)).digest('hex')}  ${zipName}\n`);
console.log(`\n✓ ${zipName} (${mb} MB) — v${VERSION}`);
if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `zip=${zip}\nname=${zipName}\n`, { flag: 'a' });

// -------------------------------------------------------------------------------------------------------------- helpers
async function smoke(bin) {
  const data = mkdtempSync(join(tmpdir(), 'kqe-smoke-'));
  const port = 18000 + Math.floor(Math.random() * 2000) * 2;
  const p = spawn(bin, ['--no-open', '--no-install', '--port', String(port), '--data', data], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, KQE_NO_INSTALL: '1' } });
  let log = ''; p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const fail = (m) => { console.error(log); try { p.kill(); } catch { /* gone */ } throw new Error('smoke test: ' + m); };
  let up = false;
  for (let i = 0; i < 120 && !up; i++) { await new Promise((r) => setTimeout(r, 500)); try { up = (await (await fetch(base + '/health')).json()).app === 'kalshi-quant'; } catch { /* not yet */ } if (p.exitCode !== null) fail('the program exited (code ' + p.exitCode + ')'); }
  if (!up) fail('no answer on ' + base + ' after 60s');
  const checks = [['/', /window\.KQE_DESKTOP=/], ['/js/app.js', /boot\(\)/], ['/css/app.css', /fixsteps/], ['/phone', /Connect your phone/], ['/desktop/api/info', /"app":"kalshi-quant"/], ['/kalshi/health', /"relay":"kalshi"/]];
  for (const [path, re] of checks) {
    const r = await fetch(base + path); const t = await r.text();
    if (r.status !== 200 || !re.test(t)) fail(`${path} → ${r.status} ${t.slice(0, 120)}`);
    console.log(`  ✓ ${path}`);
  }
  const v = JSON.parse(await (await fetch(base + '/health')).text()).version;
  if (v !== VERSION) fail(`version ${v} ≠ ${VERSION}`);
  // HTTPS for phones
  // the program's own self-signed certificate: check this one request without turning verification off for the whole process
  const { get: httpsGet } = await import('node:https');
  const hs = await new Promise((ok) => { const r = httpsGet({ host: '127.0.0.1', port: port + 1, path: '/health', rejectUnauthorized: false }, (res) => { res.resume(); ok(res.statusCode); }); r.on('error', (e) => ok('error ' + e.message)); r.setTimeout(10000, () => { r.destroy(); ok('timeout'); }); });
  if (hs !== 200) fail('https ' + hs); else console.log('  ✓ https');
  await fetch(base + '/desktop/api/quit', { method: 'POST', headers: { 'x-kqe-desktop': '1' } });
  for (let i = 0; i < 40 && p.exitCode === null; i++) await new Promise((r) => setTimeout(r, 250));
  if (p.exitCode === null) { p.kill(); fail('did not quit when asked'); }
  console.log('  ✓ quits cleanly');
  rmSync(data, { recursive: true, force: true });
}

/** a Windows .ico holding one PNG image (Windows Vista+ reads PNG-compressed icons) */
function pngToIco(png) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  const head = Buffer.alloc(22);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);
  head.writeUInt8(w >= 256 ? 0 : w, 6); head.writeUInt8(h >= 256 ? 0 : h, 7); head.writeUInt8(0, 8); head.writeUInt8(0, 9);
  head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12); head.writeUInt32LE(png.length, 14); head.writeUInt32LE(22, 18);
  return Buffer.concat([head, png]);
}

/** macOS .icns from a PNG with the system tools (sips + iconutil) */
function macIcon(png, out) {
  const set = join(mkdtempSync(join(tmpdir(), 'kqe-icon-')), 'AppIcon.iconset');
  mkdirSync(set);
  for (const s of [16, 32, 128, 256, 512]) {
    execFileSync('sips', ['-z', String(s), String(s), png, '--out', join(set, `icon_${s}x${s}.png`)], { stdio: 'ignore' });
    execFileSync('sips', ['-z', String(s * 2), String(s * 2), png, '--out', join(set, `icon_${s}x${s}@2x.png`)], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', out], { stdio: 'ignore' });
}
