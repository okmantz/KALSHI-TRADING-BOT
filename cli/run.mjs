#!/usr/bin/env node
// Headless runner: same engine as the dashboard, no browser, no CORS. Use for 24/7 paper trading.
//   node cli/run.mjs [--config config.json] [--state state.json]
//   node cli/run.mjs --demo [--minutes 60]   # headless bot vs the simulated exchange (no account, virtual clock, then exits)
// Env: KALSHI_KEY_ID, KALSHI_PRIVATE_KEY_FILE (or KALSHI_PRIVATE_KEY), KALSHI_ENV, KQE_MODE (paper|live), KQE_AUTOTRADE=1
// Live orders ALSO require KQE_ARM_LIVE=I_UNDERSTAND and a passed statistical gate; paper is the default.
import fs from 'node:fs';
import { Engine } from '../js/engine.js';
import { DEFAULTS, deepMerge } from '../js/config.js';
import { openStore } from '../js/store.js';

if (process.argv.includes('--demo')) { await import('./demo.mjs'); process.exit(0); }

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const cfgFile = arg('config'), stateFile = arg('state', 'kqe-state.json');
let s = structuredClone(DEFAULTS);
if (cfgFile) s = deepMerge(s, JSON.parse(fs.readFileSync(cfgFile, 'utf8')));
const E = process.env;
if (E.KALSHI_ENV) s.env = E.KALSHI_ENV;
if (E.KALSHI_KEY_ID) s.keyId = E.KALSHI_KEY_ID;
if (E.KQE_MODE) s.mode = E.KQE_MODE;
if (E.KQE_AUTOTRADE) s.autoTrade = E.KQE_AUTOTRADE === '1';
s.liveArmed = s.mode === 'live' && E.KQE_ARM_LIVE === 'I_UNDERSTAND';

const store = await openStore({ file: stateFile });
const engine = new Engine({ settings: s, store });
await engine.init();
const pem = E.KALSHI_PRIVATE_KEY || (E.KALSHI_PRIVATE_KEY_FILE ? fs.readFileSync(E.KALSHI_PRIVATE_KEY_FILE, 'utf8') : '');
if (s.keyId && pem) await engine.setSigner(s.keyId, pem);
engine.on('log', (l) => console.log(new Date().toISOString(), l.level || 'info', l.text));
console.log(`mode=${s.mode} env=${s.env} autoTrade=${s.autoTrade} armed=${s.liveArmed} state=${stateFile}`);
engine.start();
setInterval(() => { const st = engine.getState(); console.log(`equity=$${st.snap.equity.toFixed(2)} open=${st.snap.openCount} cands=${engine.cands.length} preds=${engine.preds.length}`); }, 60000);
const bye = async () => { engine.stop(); await engine.persist(); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
