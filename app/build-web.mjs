// app/build-web.mjs — copies the static dashboard (the same files GitHub Pages serves) into app/www for the Android build.
// No bundler: the app is plain ES modules. The service worker is left out (the Android app loads from its own bundle).
import { cpSync, rmSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const www = fileURLToPath(new URL('./www', import.meta.url));
rmSync(www, { recursive: true, force: true });
mkdirSync(www, { recursive: true });
for (const p of ['index.html', 'manifest.webmanifest', 'css', 'js', 'icons']) {
  if (!existsSync(join(root, p))) throw new Error(`missing ${p} — run from the repo`);
  cpSync(join(root, p), join(www, p), { recursive: true });
}
// stamp the build so the app can show which version is installed
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
writeFileSync(join(www, 'build.json'), JSON.stringify({ version: pkg.version, build: process.env.GITHUB_RUN_NUMBER || 'local', commit: (process.env.GITHUB_SHA || '').slice(0, 7), platform: 'android' }));
console.log(`web assets copied to app/www (v${pkg.version})`);
