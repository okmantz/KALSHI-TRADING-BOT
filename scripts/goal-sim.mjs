// scripts/goal-sim.mjs — "what are the odds of turning $A into $B within N days?"  usage: node scripts/goal-sim.mjs [start=25] [target=100] [days=15] [paths=1000]
//
// Runs the real sizing code (risk.js, config.js, realism.js) over synthetic bets and stops a path when it reaches the target.
// NOT a forecast: the bets are made up. "edge real" is how much of the model's claimed edge actually exists; nobody knows yours until
// settled trades show it. Bets here are independent, so real losing days will cluster harder than this.
import { summarize } from './sim-lib.mjs';

const START = +(process.argv[2] || 25), TARGET = +(process.argv[3] || 100), DAYS = +(process.argv[4] || 15), PATHS = +(process.argv[5] || 1000);
const pct = (x) => `${(x * 100).toFixed(0)}%`;
console.log(`$${START} → $${TARGET} within ${DAYS} days · ${PATHS} paths per row · fees included\n`);
console.log('style       good bets/day  edge real   reach goal   end at half or less   median end');
for (const style of ['balanced', 'sprint', 'challenge']) {
  for (const rate of [1, 0.25]) {
    for (const realism of [1, 0.5, 0]) {
      const x = summarize({ style, realism, rate, start: START, days: DAYS, target: TARGET }, PATHS);
      console.log(`${style.padEnd(11)} ${(rate === 1 ? 'many (~20)' : 'few (~5)').padEnd(14)} ${pct(realism).padEnd(11)} ${pct(x.pHit).padEnd(12)} ${pct(x.pHalf).padEnd(21)} $${x.median.toFixed(0)}`);
    }
  }
}
console.log(`\nFor scale: with no edge at all, ANY betting method turns $${START} into $${TARGET} at most ${pct(START / TARGET)} of the time (less after fees).`);
