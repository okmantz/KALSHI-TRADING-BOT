// scripts/growth.mjs — what compounding actually requires. Pure arithmetic: no market data, no prediction of your results.
// usage: node scripts/growth.mjs [startUsd=25] [targetPerDay=500]
const start = +process.argv[2] || 25, perDay = +process.argv[3] || 500;
const rates = [0.005, 0.01, 0.02, 0.03, 0.05];
const days = (from, to, r) => Math.ceil(Math.log(to / from) / Math.log(1 + r));
const money = (x) => '$' + Math.round(x).toLocaleString('en-US');
const milestones = [50, 100, 1000, 10000].filter((m) => m > start);
console.log(`Compounding from ${money(start)} (daily net return after fees, every day, no losing weeks)\n`);
console.log(['net/day', ...milestones.map((m) => 'days to ' + money(m)), `bankroll for ${money(perDay)}/day`, 'days to that'].map((h) => h.padEnd(20)).join(''));
for (const r of rates) {
  const need = perDay / r;
  console.log([`${(r * 100).toFixed(1)}%`, ...milestones.map((m) => String(days(start, m, r))), money(need), need > start ? String(days(start, need, r)) : '0'].map((c) => c.padEnd(20)).join(''));
}
console.log(`
Read this honestly:
 • ${money(perDay)}/day is a ${((perDay / 1000) * 100).toFixed(0)}% daily return on $1,000, and ~${((perDay / 10000) * 100).toFixed(0)}% on $10,000. At a sustainable 1-2%/day it needs a $25k-$50k bankroll.
 • Prediction-market edges are small and shrink as you size up (you move the price you trade at). Treat 1%/day as an excellent, unproven outcome — not a plan.
 • A small account also pays fees on whole contracts: the engine's Turbo lot floor trades some edge for speed. 'npm run sizing-sim' shows that cost.
 • The only evidence that counts is your own settled paper and live results (Research page). Until a strategy passes the gate it trades paper only.
 • The route that is realistic: stay paper until models pass the gate → small live account → let it compound → add deposits from other income, which beats any plausible edge at this size.`);
