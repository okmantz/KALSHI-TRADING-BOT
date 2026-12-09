// scripts/sizing-sim.mjs — "what do the sizing rules do to a small account?"  usage: node scripts/sizing-sim.mjs [startBalance=50] [days=30] [paths=200]
//
// Compares three rule sets on IDENTICAL synthetic bet streams (see scripts/sim-lib.mjs for how it works):
//   Turbo off · the old v4.1 Turbo · the current v4.2 Turbo (lot floor scaled by evidence + realised-edge feedback + circuit breaker).
// "edge real" is the share of the model's claimed edge that is actually there: 100% = the model is right, 0% = it has no edge at all.
// This is a stress test of SIZING, not a forecast of profit. Bets are independent here, so real losses that cluster will be rougher.
import { summarize } from './sim-lib.mjs';

const START = +(process.argv[2] || 50), DAYS = +(process.argv[3] || 30), PATHS = +(process.argv[4] || 200);
const pct = (x) => `${(x * 100).toFixed(0)}%`.padStart(4);
const usd = (x) => `$${x.toFixed(0)}`.padStart(5);

console.log(`Start $${START} · ${DAYS} days · ${PATHS} paths per cell · independent bets · fees included\n`);
console.log('median end balance, share of paths that lose more than 20%, share that hit the drawdown kill switch, and trades in a typical path\n');
console.log('style      edge real   ─── Turbo off ───────────   ─── v4.1 Turbo ──────────   ─── v4.2 Turbo (current) ─');
console.log('                       median  >20% loss  kill  n   median  >20% loss  kill  n   median  >20% loss  kill  n');
for (const style of ['safe', 'balanced', 'active', 'sprint']) {
  for (const r of [1, 0.5, 0.25, 0]) {
    const cells = ['off', 'v4.1', 'v4.2'].map((rules) => {
      const x = summarize({ style, rules, realism: r, start: START, days: DAYS }, PATHS);
      return `${usd(x.median)}   ${pct(x.pBigLoss)}    ${pct(x.pKill)} ${String(Math.round(x.trades)).padStart(3)}`;
    });
    console.log(`${style.padEnd(9)}  ${pct(r).padStart(7)}      ${cells.join('    ')}`);
  }
}
console.log('\nRead it like this: at "100%" the model is right; at "0%" it has no real edge, so that row shows how fast each rule set loses money when the model is wrong (that is what the stand-down and the kill switch are for).');
console.log('v4.2 deliberately earns less than v4.1 when the edge is real, and loses far less when it is not. Only your own paper results are evidence about your model.');
