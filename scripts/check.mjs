// Syntax-checks every JS file (browser modules + CLI + tests) so a typo can never ship. usage: npm run check
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const walk = (d) => readdirSync(d).flatMap((f) => { if (['node_modules', '.git', 'www', 'android'].includes(f)) return []; const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : /\.(m?js)$/.test(f) ? [p] : []; });
let bad = 0;
for (const f of walk('.')) { try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { bad++; console.log('✗', f, '\n', String(e.stderr)); } }
console.log(bad ? `${bad} file(s) failed` : 'all JS files parse cleanly');
process.exit(bad ? 1 : 0);
