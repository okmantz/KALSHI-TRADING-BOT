// scripts/sizing-sim.mjs — "what do the sizing rules do to a small account?"  usage: node scripts/sizing-sim.mjs [startBalance=50] [days=30] [paths=300]
//
// A bankroll simulation that drives the REAL risk manager (js/risk.js) and the real Turbo overlay (js/config.js) with a stream of
// synthetic bets. It is a stress test of the SIZING, not a forecast of profit: the bets' true win chance is set to a share of the edge the
// model claims — 100% (the model is right), 50% (half of it is real) or 0% (no edge at all; this is the "what if my model is worthless" case).
// Bets are independent here, so real-world losses that cluster (one city's weather) will be rougher than shown.
import { DEFAULTS, applyPreset, effectiveSettings } from '../js/config.js';
import { RiskManager } from '../js/risk.js';
import { Ledger } from '../js/portfolio.js';
import { feeDollars } from '../js/fees.js';
import { mulberry32 } from '../js/util.js';

const START = +(process.argv[2] || 50), DAYS = +(process.argv[3] || 30), PATHS = +(process.argv[4] || 300);
const REALISM = [1, 0.5, 0];
const median = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };

function runPath(style, turbo, realism, seed) {
  const rnd = mulberry32(seed);
  const s = structuredClone(DEFAULTS); applyPreset(s, style); s.growth = { mode: turbo ? 'auto' : 'off', threshold: 100, taper: 0.25 };
  const led = new Ledger({ bankroll: START, mode: 'paper' });
  let eq = START;
  const risk = new RiskManager(() => effectiveSettings(s, eq));
  const open = []; // { settleAt, key, side, count, win }
  let halted = false, doubledAt = null, id = 0, killed = false, haltDay = -1;
  for (let hour = 0; hour < DAYS * 24 && !killed; hour++) {
    const day = Math.floor(hour / 24), t = Date.UTC(2026, 0, 1) + hour * 3600_000;
    for (const o of open.filter((x) => x.settleAt <= hour)) { led.settle(o.ticker, o.win ? o.side : (o.side === 'yes' ? 'no' : 'yes'), t); open.splice(open.indexOf(o), 1); }
    const snap0 = led.snapshot(new Map(), t); eq = snap0.equity;
    if (doubledAt === null && eq >= 2 * START) doubledAt = day + 1;
    const sys = risk.checkSystem(snap0);
    if (risk.kill.on) { killed = true; break; }
    if (!sys.ok) continue;
    // ~1.2 qualifying opportunities per hour; each is a bet on YES at price c with claimed edge e
    for (let k = rnd() < 0.2 ? 2 : rnd() < 0.7 ? 1 : 0; k > 0; k--) {
      const c = 0.30 + rnd() * 0.55, claimed = 0.06 + rnd() * 0.10, se = 0.04;
      const pHat = Math.min(0.97, c + claimed), lcb = pHat - 1.28 * se;
      const fee1 = feeDollars({ price: c, count: 20 }) / 20;
      if (pHat < 0.45 || lcb - c - fee1 < effectiveSettings(s, eq).edge.minEdge) continue;
      const ticker = `T${id++}`, cand = { ticker, event: `E${ticker}`, category: ['Weather', 'Crypto', 'Sports'][id % 3], cluster: `C${ticker}`, side: 'yes', price: c, fee1, lcb };
      const snap = led.snapshot(new Map(), t);
      const sz = risk.size(cand, snap, { feeFn: (n) => feeDollars({ price: c, count: n }) });
      if (!sz.count) continue;
      const fee = feeDollars({ price: c, count: sz.count });
      led.buy({ ticker, side: 'yes', count: sz.count, price: c, fee, meta: { event: cand.event, category: cand.category, cluster: cand.cluster }, ts: t });
      const pTrue = Math.min(0.99, Math.max(0.01, c + realism * (pHat - c)));
      open.push({ ticker, side: 'yes', win: rnd() < pTrue, settleAt: hour + 2 + Math.floor(rnd() * 22) });
    }
  }
  const final = led.snapshot(new Map(), 0).equity;
  return { final, killed: killed || risk.kill.on, doubledAt };
}

console.log(`Start $${START} · ${DAYS} days · ${PATHS} paths each · independent bets · fees included\n`);
console.log('style      turbo  edge real   median end   P(≥2×)  median days to 2×   P(end < start)  P(kill switch)');
for (const style of ['safe', 'balanced', 'active']) for (const turbo of [false, true]) for (const r of REALISM) {
  const res = Array.from({ length: PATHS }, (_, i) => runPath(style, turbo, r, 1000 + i * 7919 + style.length * 31));
  const ends = res.map((x) => x.final), dbl = res.filter((x) => x.doubledAt !== null);
  console.log(`${style.padEnd(9)}  ${(turbo ? 'ON' : 'off').padEnd(5)}  ${(r * 100 + '%').padStart(4)}  ${('$' + median(ends).toFixed(0)).padStart(11)}  ${((dbl.length / PATHS) * 100).toFixed(0).padStart(5)}%  ${(dbl.length ? median(dbl.map((x) => x.doubledAt)) : '—').toString().padStart(16)}  ${((res.filter((x) => x.final < START).length / PATHS) * 100).toFixed(0).padStart(13)}%  ${((res.filter((x) => x.killed).length / PATHS) * 100).toFixed(0).padStart(13)}%`);
}
console.log('\nRead it like this: "edge real 100%" = the model\'s claimed edge is entirely real; "0%" = it has no edge, so every row there shows how fast the rules lose money when the model is wrong (that is what the kill switch is for).');
