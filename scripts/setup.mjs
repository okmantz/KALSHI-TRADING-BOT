// Interactive setup for the 24/7 runner:  npm run setup   → writes .env (never committed) and tests the connection.
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { execFileSync } from 'node:child_process';

const rl = readline.createInterface({ input, output });
const ask = async (q, d = '') => ((await rl.question(`${q}${d ? ` [${d}]` : ''}: `)).trim() || d);
console.log('\nKalshi bot — 24/7 runner setup\nPress Enter to accept the [default].\n');

const env = (await ask('Environment: "demo" = Kalshi practice money, "prod" = real money', 'demo')).toLowerCase();
if (!['demo', 'prod'].includes(env)) { console.log('Please type demo or prod.'); process.exit(2); }
const keyId = await ask('Kalshi API Key ID');
const pemPath = await ask('Path to your private key file (.pem)', './kalshi-key.pem');
if (keyId && !fs.existsSync(pemPath)) { console.log(`\nI cannot find ${pemPath}. Put the downloaded key file there first.`); process.exit(2); }
const style = (await ask('Trading style: safe / balanced / active', 'balanced')).toLowerCase();
let mode = (await ask('Mode: paper (simulated fills) or live (real orders)', env === 'prod' ? 'paper' : 'live')).toLowerCase();
const webhook = await ask('Phone/Discord/Slack alert URL (optional, Enter to skip)', '');
const lines = [
  `KALSHI_ENV=${env}`, `KALSHI_KEY_ID=${keyId}`, `KALSHI_PRIVATE_KEY_FILE=${pemPath}`, `KQE_STYLE=${style}`, `KQE_MODE=${mode}`, 'KQE_AUTOTRADE=1',
  mode === 'live' ? 'KQE_ARM_LIVE=I_UNDERSTAND' : '# KQE_ARM_LIVE=I_UNDERSTAND', `KQE_MAX_ORDER_USD=${env === 'prod' ? 25 : 100}`, webhook ? `KQE_WEBHOOK_URL=${webhook}` : '# KQE_WEBHOOK_URL=', 'KQE_STATUS_PORT=8787', `KQE_STATUS_TOKEN=${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`,
];
if (env === 'prod' && mode === 'live') {
  console.log('\nYou chose REAL money + live orders. The bot can place orders on its own, up to your per-order cap.');
  if ((await ask('Type "yes" to continue', 'no')).toLowerCase() !== 'yes') { mode = 'paper'; lines[4] = 'KQE_MODE=paper'; lines[6] = '# KQE_ARM_LIVE=I_UNDERSTAND'; console.log('OK — saved as paper mode. Edit .env later when you are ready.'); }
}
fs.writeFileSync('.env', lines.join('\n') + '\n', { mode: 0o600 });
console.log('\nSaved .env. Testing the connection…\n');
rl.close();
try { execFileSync(process.execPath, ['cli/run.mjs', '--check'], { stdio: 'inherit' }); console.log('\nAll good. Start the bot with:  npm run bot\n(For 24/7 on a server see docs/USER-MANUAL.md → "Run it 24/7".)'); }
catch { console.log('\nSomething failed — read the lines marked FAIL above, fix them in .env, and run:  npm run check:connection'); process.exit(1); }
