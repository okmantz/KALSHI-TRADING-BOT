// scripts/build-webapp.mjs — the downloadable WEB APP: one zip per computer type, each holding a real app you double-click
// (Windows: KalshiQuant.exe · macOS: Kalshi Quant.app · Linux: KalshiQuant, the gear icon). It opens in your normal web browser.
// desktop/build.mjs builds, STARTS and smoke-tests the program; this publishes its zip under the web app's name.
//
// Build it ON the system it is for:  node scripts/build-webapp.mjs [--label Windows] [--out dist-web] [--skip-smoke]
import { execFileSync } from 'node:child_process';
import { copyFileSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform, arch } from 'node:os';
import { createHash } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const OUT = resolve(ROOT, opt('--out', 'dist-web'));
const LABEL = opt('--label', platform() === 'win32' ? 'Windows' : platform() === 'darwin' ? `macOS-${arch() === 'arm64' ? 'AppleSilicon' : 'Intel'}` : `Linux-${arch() === 'arm64' ? 'ARM64' : 'x64'}`);
const program = join(OUT, 'program');

execFileSync(process.execPath, [join(ROOT, 'desktop', 'build.mjs'), '--label', LABEL, '--out', program, ...(argv.includes('--skip-smoke') ? ['--skip-smoke'] : [])],
  { cwd: ROOT, stdio: 'inherit', env: { ...process.env, GITHUB_OUTPUT: '' } });

const name = `Kalshi-Web-App-${LABEL}.zip`, zip = join(OUT, name);
copyFileSync(join(program, `Kalshi-Quant-${LABEL}.zip`), zip);
writeFileSync(zip + '.sha256', `${createHash('sha256').update(readFileSync(zip)).digest('hex')}  ${name}\n`);
console.log(`\n✓ ${name}`);
