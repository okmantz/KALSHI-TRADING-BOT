// selftest.js — runs EVERY strategy and bot end-to-end against the simulated exchange (demo.js) on a virtual clock.
// Used three ways: the "Run self-test" button in the app, `npm run selftest` (CLI) and the automated test-suite / CI.
//
// What a PASS means: the machinery is wired correctly and behaves as designed on synthetic data (probabilities are valid,
// fees and P&L reconcile, risk limits hold, live-order guards hold, backtests run and recover planted ground truth).
// It does NOT mean any strategy is profitable on real markets — nothing here can tell you that.

import { Engine } from './engine.js';
import { createDemoWorld, demoSettings } from './demo.js';
import { DEFAULTS } from './config.js';
import { MemStore } from './store.js';
import { Ledger } from './portfolio.js';
import { findArbs } from './arb.js';
import { scoreFamily } from './analytics.js';
import { collectSnapshots, toTrades, walkForward, deployableRules, fitWeatherCalibration, weatherPnlBacktest, replayLog, sweepReplay } from './lab.js';
import { normalizeMarket } from './kalshi.js';
import { isNum } from './util.js';

const MIN = 60_000;
const START = Date.parse('2026-06-10T12:00:00Z'); // 8am ET — stays inside one local day for every US time zone

function makeRig(seed, tweak) {
  const clock = { t: START };
  const now = () => clock.t;
  const world = createDemoWorld({ now, seed });
  const s = demoSettings(DEFAULTS);
  s.learn.deepScan = false; // the self-test checks the trading path, not the multi-minute history study
  s.risk.dailyLossPct = 0.9; s.risk.maxDrawdownPct = 0.9; // so a losing streak cannot stop the coverage run (breakers are tested separately)
  tweak?.(s);
  const eng = new Engine({ settings: s, store: new MemStore(), fetchImpl: world.fetchImpl, now, demo: true });
  let i = 0;
  const step = async () => { clock.t += 2 * MIN; if (i++ % 3 === 0) await eng.scanFull(); else await eng.scanHot(); };
  const advance = async (minutes, each) => { for (let m = 0; m < minutes; m += 2) { await step(); await each?.(); } };
  return { clock, now, world, eng, s, step, advance, init: async () => { await eng.init(); eng.running = true; return eng; } };
}

const near = (a, b, tol) => Math.abs(a - b) <= tol;
const fin = (x) => isNum(x);

export async function runSelfTest({ onProgress = () => {}, seed = 'kqe-selftest', minutes = 180 } = {}) {
  const results = [];
  const t00 = Date.now();
  const check = async (group, name, fn) => {
    const t0 = Date.now();
    let ok = true, detail = '';
    try { detail = (await fn()) || ''; } catch (e) { ok = false; detail = String(e?.message || e); }
    const r = { group, name, ok, detail, ms: Date.now() - t0 };
    results.push(r);
    onProgress(r, results.length);
  };

  // ------------------------------------------------------------ main coverage run: all bots, auto-trading, 3 virtual hours
  const main = makeRig(seed);
  await main.init();
  const eng = main.eng;
  eng.s.autoTrade = true;
  const seen = { arbs: 0, maxExposure: 0, maxEventCap: 0, badProb: 0, fam: {}, cal: 0 };
  let runError = null;
  try {
    await main.advance(minutes, () => {
      seen.arbs = Math.max(seen.arbs, eng.arbs.length);
      const snap = eng.ledger.snapshot(eng.markets, main.now());
      seen.maxExposure = Math.max(seen.maxExposure, snap.exposure.total / Math.max(snap.equity, 1));
      const byEvent = {}; // hedged arbitrage baskets are governed by the total-exposure cap, not the per-event cap
      for (const p of eng.ledger.positions.values()) if (p.family !== 'arb') byEvent[p.event] = (byEvent[p.event] || 0) + p.cost;
      for (const v of Object.values(byEvent)) seen.maxEventCap = Math.max(seen.maxEventCap, v / Math.max(snap.equity, 1));
      for (const c of eng.cands) {
        seen.fam[c.family] = (seen.fam[c.family] || 0) + 1;
        if (!(c.pRaw >= 0 && c.pRaw <= 1 && c.p >= 0 && c.p <= 1 && c.se >= 0 && fin(c.evCons))) seen.badProb++;
      }
    });
  } catch (e) { runError = e; }

  await check('Engine', 'Coverage run completes without errors', () => {
    if (runError) throw runError;
    if (eng.scan.errors > 0) throw new Error(`${eng.scan.errors} scan errors: ${eng.logs.filter((l) => l.level === 'error' || l.level === 'warn').slice(0, 3).map((l) => l.text).join(' | ')}`);
    return `${minutes} virtual minutes · ${eng.scan.nMarkets} markets in last scan · ${eng.preds.length} predictions logged`;
  });

  await check('Exchange sim', 'Deterministic: same seed + time ⇒ identical markets', async () => {
    const a = createDemoWorld({ now: () => START + 30 * MIN, seed }), b = createDemoWorld({ now: () => START + 30 * MIN, seed });
    const u = 'https://external-api.demo.kalshi.co/trade-api/v2/markets?status=open&limit=1000';
    const [ra, rb] = await Promise.all([a.fetchImpl(u).then((r) => r.text()), b.fetchImpl(u).then((r) => r.text())]);
    if (ra !== rb) throw new Error('worlds diverged');
    return `${JSON.parse(ra).markets.length} markets identical`;
  });
  await check('Exchange sim', 'Order books are valid (bid < ask, positive size)', () => {
    let n = 0;
    for (const m of eng.markets.values()) { if (m.status === 'finalized') continue; if (!(m.bid < m.ask) || !(m.askSize > 0) || !(m.bidSize > 0) || m.bid <= 0 || m.ask >= 1) throw new Error('bad book ' + m.ticker); n++; }
    if (n < 20) throw new Error('too few markets: ' + n);
    return `${n} live markets checked`;
  });
  await check('Exchange sim', 'Settled weather events resolve exactly one bracket YES', async () => {
    const w = createDemoWorld({ now: () => START + 4 * 3600_000, seed });
    const ev = w.events(START + 10 * MIN).filter((e) => e.fam === 'weather');
    if (!ev.length) throw new Error('no weather events');
    for (const e of ev) {
      const r = await w.fetchImpl(`https://x/trade-api/v2/markets?tickers=${e.markets.map((m) => m.ticker).join(',')}`).then((x) => x.json());
      const yes = r.markets.filter((m) => m.result === 'yes').length;
      if (yes !== 1) throw new Error(`${e.ticker}: ${yes} winners`);
    }
    return `${ev.length} events, one winner each`;
  });

  // direct model calls on every live market (independent of price filters, so tails and thin books are covered too)
  const byEvent = (fam) => {
    const g = new Map();
    for (const m of eng.markets.values()) if (m.cls?.family === fam && m.status !== 'finalized' && m.closeMs > main.now()) (g.get(m.event) || g.set(m.event, []).get(m.event)).push(m);
    return g;
  };
  await check('Weather bot', 'Produces valid probabilities; brackets of an event sum to ≈ 100%', async () => {
    if ((seen.fam.weather || 0) < 20) throw new Error('weather model produced few candidates');
    if (seen.badProb) throw new Error(`${seen.badProb} candidate(s) with invalid probability/edge`);
    let full = 0;
    for (const ms of byEvent('weather').values()) {
      if (ms.length < 7) continue;
      const ps = await Promise.all(ms.map((m) => eng.predict(m)));
      if (ps.some((x) => !x)) throw new Error('a bracket got no prediction');
      for (const x of ps) if (!(x.pred.p >= 0 && x.pred.p <= 1 && x.pred.se > 0)) throw new Error('invalid probability');
      full++; const sum = ps.reduce((a, x) => a + x.pred.p, 0);
      if (!near(sum, 1, 0.03)) throw new Error(`bracket sum ${sum.toFixed(3)} for ${ms[0].event}`);
    }
    if (!full) throw new Error('no complete bracket sets scanned');
    return `${full} complete bracket sets sum to 1.00 ± 0.03`;
  });
  await check('Crypto bot', 'Probabilities fall monotonically as the strike rises', async () => {
    let n = 0;
    for (const ms of byEvent('crypto').values()) {
      if (ms.length < 5) continue; n++;
      const ps = await Promise.all(ms.sort((a, b) => a.floor - b.floor).map((m) => eng.predict(m)));
      if (ps.some((x) => !x)) throw new Error('a strike got no prediction');
      for (let i = 1; i < ps.length; i++) if (ps[i].pred.p > ps[i - 1].pred.p + 1e-9) throw new Error(`non-monotone in ${ms[0].event}`);
    }
    if (!n) throw new Error('no crypto ladders scanned');
    return `${n} strike ladders monotone`;
  });
  await check('Sports bot', 'Two teams in one game get complementary probabilities', async () => {
    let n = 0;
    for (const ms of byEvent('sports').values()) {
      if (ms.length < 2) continue;
      const ps = await Promise.all(ms.map((m) => eng.predict(m)));
      if (ps.some((x) => !x)) continue; // game not matched yet
      n++; const sum = ps[0].pred.p + ps[1].pred.p;
      if (!near(sum, 1, 0.03)) throw new Error(`game sums to ${sum.toFixed(3)}`);
    }
    if (!n) throw new Error('no games with both sides predicted');
    return `${n} games checked`;
  });
  await check('Politics bot', 'Executive-order count ladders partition the outcomes (sum ≈ 100%) and cite the Federal Register', async () => {
    let n = 0;
    for (const ms of [...byEvent('politics').values(), ...byEvent('other').values()]) {
      const mine = ms.filter((m) => /^KXEOCOUNT/.test(m.series));
      if (mine.length < 4) continue;
      const ps = await Promise.all(mine.map((m) => eng.predict(m)));
      if (ps.some((x) => !x || x.pred.family !== 'politics')) throw new Error('a count bracket got no politics prediction');
      for (const x of ps) if (!(x.pred.p > 0 && x.pred.p < 1 && x.pred.se > 0) || !/federal-register/.test(x.pred.features.src || '')) throw new Error('invalid probability or missing source');
      n++; const sum = ps.reduce((a, x) => a + x.pred.p, 0);
      if (!near(sum, 1, 0.06)) throw new Error(`brackets sum to ${sum.toFixed(3)}`);
    }
    if (!n) throw new Error('no executive-order ladders scanned');
    return `${n} ladders checked`;
  });
  await check('Snow bot', 'Snowfall probabilities fall as the inch threshold rises, and stay inside (0, 1)', async () => {
    let n = 0;
    for (const ms of byEvent('snow').values()) {
      if (ms.length < 3) continue;
      const ps = await Promise.all(ms.sort((a, b) => a.floor - b.floor).map((m) => eng.predict(m)));
      if (ps.some((x) => !x)) throw new Error('a threshold got no prediction');
      for (let i = 0; i < ps.length; i++) { if (!(ps[i].pred.p > 0 && ps[i].pred.p < 1)) throw new Error('probability outside (0,1)'); if (i && ps[i].pred.p > ps[i - 1].pred.p + 1e-9) throw new Error(`non-monotone in ${ms[0].event}`); }
      n++;
    }
    if (!n) throw new Error('no snowfall ladders scanned');
    return `${n} ladders monotone`;
  });
  await check('Tennis bot', 'Two players in one match get complementary probabilities from the live scoreboard', async () => {
    let n = 0;
    for (const ms of byEvent('sports').values()) {
      const mine = ms.filter((m) => m.cls?.league === 'ATP');
      if (mine.length < 2) continue;
      const ps = await Promise.all(mine.map((m) => eng.predict(m)));
      if (ps.some((x) => !x)) continue; // match not on the scoreboard yet
      n++; const sum = ps[0].pred.p + ps[1].pred.p;
      if (!near(sum, 1, 0.03)) throw new Error(`match sums to ${sum.toFixed(3)}`);
    }
    if (!n) throw new Error('no tennis matches with both players predicted');
    return `${n} matches checked`;
  });
  await check('Research', 'The twelve research metrics compute from this run without errors', async () => {
    const { researchReport, reportRows } = await import('./research.js');
    const rep = researchReport(eng), rows = reportRows(rep);
    if (rows.length < 12) throw new Error('missing metrics');
    if (!rep.bss.n) throw new Error('no settled predictions scored');
    if (!(rep.bss.brierModel >= 0 && rep.bss.ece >= 0)) throw new Error('non-finite forecast scores');
    return `${rep.bss.n} settled markets · ${rep.capture.n} qualifying bets seen · ${rep.clv.n} entries with a closing line`;
  });
  await check('Scorecards', 'Every model family logged and resolved predictions; scores are finite', () => {
    const out = [];
    for (const f of ['weather', 'crypto', 'sports']) {
      const sc = scoreFamily(eng.preds.filter((p) => p.family === f));
      if (sc.resolved < 20) throw new Error(`${f}: only ${sc.resolved} resolved predictions`);
      if (!fin(sc.brierModel) || !fin(sc.brierMarket) || !fin(sc.skill)) throw new Error(`${f}: non-finite score`);
      out.push(`${f} skill ${(sc.skill * 100).toFixed(1)}%`);
    }
    return out.join(' · ');
  });

  await check('Arbitrage bot', 'Structural arbitrage is detected in the simulated books', () => {
    if (!seen.arbs) throw new Error('no arbitrage ever detected');
    return `up to ${seen.arbs} baskets visible at once`;
  });
  await check('Arbitrage bot', 'An executed basket locks in at least its computed profit', async () => {
    const r = makeRig(seed + '-arb', (s) => { s.autoTrade = false; });
    await r.init();
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      await r.step();
      const found = findArbs([...r.eng.markets.values()], (sr) => r.eng.feeMeta(sr), {}).filter((a) => a.kind.startsWith('bracket'));
      if (found.length) target = found[0];
    }
    if (!target) throw new Error('no bracket arbitrage appeared in 160 virtual minutes');
    const before = r.eng.ledger.cash;
    const res = await r.eng.executor.submitArb(target);
    if (!res.ok) throw new Error('basket rejected: ' + res.reason);
    const spent = before - r.eng.ledger.cash;
    if (!near(spent, target.cost + target.fees, 0.011)) throw new Error(`cash spent ${spent.toFixed(2)} ≠ cost+fees ${(target.cost + target.fees).toFixed(2)}`);
    await r.advance(30);
    const legs = r.eng.ledger.closed.filter((c) => c.event === target.event && c.family === 'arb');
    if (legs.length !== target.legs.length) throw new Error(`${legs.length}/${target.legs.length} legs settled`);
    const pnl = legs.reduce((a, c) => a + c.pnl, 0);
    if (pnl < target.profit - 0.011) throw new Error(`realised ${pnl.toFixed(2)} < promised ${target.profit.toFixed(2)}`);
    return `${target.kind} ×${target.n}: promised +$${target.profit.toFixed(2)}, realised +$${pnl.toFixed(2)}`;
  });

  await check('Paper trading', 'Auto-trading placed and settled trades across several bots', () => {
    const n = eng.ledger.closed.length;
    if (n < 5) throw new Error(`only ${n} closed trades`);
    const fams = [...new Set(eng.ledger.closed.map((c) => c.family))];
    return `${n} closed trades from: ${fams.join(', ')}`;
  });
  await check('Paper trading', 'Ledger reconciles to the cent (cash + open cost = start + realised P&L)', () => {
    const L = eng.ledger;
    const open = [...L.positions.values()].reduce((a, p) => a + p.cost, 0);
    const lhs = L.cash + open, rhs = L.startBankroll + L.closed.reduce((a, c) => a + c.pnl, 0);
    if (!near(lhs, rhs, 1e-6)) throw new Error(`off by ${(lhs - rhs).toFixed(6)}`);
    for (const c of L.closed) if (!fin(c.pnl) || !fin(c.roi) || c.fee < 0) throw new Error('bad closed trade ' + c.ticker);
    return `cash $${L.cash.toFixed(2)} + open $${open.toFixed(2)} = $${lhs.toFixed(2)}`;
  });
  await check('Risk', 'Position limits held during the whole run', () => {
    const r = eng.s.risk;
    if (seen.maxExposure > r.maxTotalPct + 0.02) throw new Error(`total exposure peaked at ${(seen.maxExposure * 100).toFixed(1)}%`);
    if (seen.maxEventCap > r.maxEventPct + 0.04) throw new Error(`one event reached ${(seen.maxEventCap * 100).toFixed(1)}% of equity`);
    const big = Math.max(0, ...eng.ledger.fills.filter((f) => f.type === 'buy' && f.family !== 'arb').map((f) => f.price * f.count + f.fee));
    if (big > r.maxTradePct * eng.ledger.startBankroll * 1.5 + 2) throw new Error(`a single fill cost $${big.toFixed(2)}`);
    return `peak exposure ${(seen.maxExposure * 100).toFixed(1)}% · peak single-event ${(seen.maxEventCap * 100).toFixed(1)}% · largest fill $${big.toFixed(2)}`;
  });

  await check('Risk', 'Hard-stop mode: kill switch and daily-loss halt block orders; reset works', async () => {
    const r = makeRig(seed + '-risk', (s) => { s.risk.hardStops = true; s.risk.dailyLossPct = 0.05; s.risk.maxDrawdownPct = 0.15; });
    await r.init(); await r.step();
    const c = r.eng.cands.find((x) => x.status === 'ready') || r.eng.cands[0];
    if (!c) throw new Error('no candidate to test with');
    const sys = r.eng.risk.checkSystem({ peak: 1000, equity: 900, dayStart: 1000, exposure: { total: 0 } }, r.eng.now());
    if (!r.eng.risk.dayHalt.on || sys.ok) throw new Error('10% daily loss did not halt');
    let res = await r.eng.executor.submit({ ...c, count: 3 }, { manual: true });
    if (res.ok) throw new Error('order accepted during day halt');
    r.eng.risk.reset();
    r.eng.risk.checkSystem({ peak: 1000, equity: 800, dayStart: 800, exposure: { total: 0 } }, r.eng.now());
    if (!r.eng.risk.kill.on) throw new Error('20% drawdown did not trip kill switch');
    res = await r.eng.executor.submit({ ...c, count: 3 }, { manual: true });
    if (res.ok || !/KILL/.test(res.reason)) throw new Error('order accepted with kill switch on');
    await r.eng.resetKill();
    if (r.eng.risk.kill.on) throw new Error('reset did not clear the kill switch');
    return 'day halt, kill switch and reset all behave';
  });

  await check('Risk', 'Capital governor: a bad day and a drawdown shrink the bets and keep auto-trade on; a manual kill switch still blocks', async () => {
    const r = makeRig(seed + '-gov', (s) => { s.risk.dailyLossPct = 0.05; s.risk.maxDrawdownPct = 0.15; s.autoTrade = true; });
    await r.init(); await r.step();
    const c = r.eng.cands.find((x) => x.status === 'ready') || r.eng.cands[0];
    if (!c) throw new Error('no candidate to test with');
    const sys = r.eng.risk.checkSystem({ peak: 1000, peakRecent: 1000, equity: 800, cash: 800, dayStart: 1000, openCount: 0, exposure: { total: 0, byEvent: {}, byCategory: {}, byTicker: {}, byCluster: {} } }, r.eng.now());
    if (!sys.ok || r.eng.risk.kill.on || r.eng.risk.dayHalt.on) throw new Error('a 20% fall stopped trading');
    if (!(sys.regime.mult < 0.5)) throw new Error(`size was not cut (x${sys.regime.mult.toFixed(2)})`);
    if (!r.eng.s.autoTrade) throw new Error('auto-trade was switched off');
    await r.eng.killSwitch('selftest');
    const res = await r.eng.executor.submit({ ...c, count: 3 }, { manual: true });
    if (res.ok || !/KILL/.test(res.reason)) throw new Error('order accepted with the manual kill switch on');
    await r.eng.resetKill();
    return `20% fall → bets at ${(sys.regime.mult * 100).toFixed(0)}% size, auto-trade on; manual kill switch still blocks`;
  });

  await check('Live pipeline', 'Practice-account orders flow end to end (arm → order → fill → ledger)', async () => {
    const r = makeRig(seed + '-live', (s) => { s.mode = 'live'; s.risk.maxOrderUsd = 25; });
    await r.init(); r.eng.useDemoAccount();
    r.eng.ledgers.live = new Ledger({ bankroll: 0, mode: 'live' }); r.eng.executor.ledger = r.eng.ledger;
    await r.step();
    let res = await r.eng.manual(r.eng.cands[0].ticker);
    if (res.ok) throw new Error('live order allowed before arming');
    await r.eng.armLive();
    if (!near(r.eng.ledger.cash, 1000, 0.01)) throw new Error('balance not synced from exchange');
    await r.step(); // re-size with the synced balance
    const c = r.eng.cands.find((x) => x.status === 'ready' && x.family === 'weather') || r.eng.cands.find((x) => x.status === 'ready');
    if (!c) throw new Error('no ready candidate');
    const before = r.world.account.cash;
    res = await r.eng.manual(c.ticker);
    if (!res.ok) throw new Error('order rejected: ' + res.reason);
    const pos = [...r.eng.ledger.positions.values()].find((p) => p.ticker === c.ticker);
    if (!pos || pos.count < 1) throw new Error('fill not mirrored into the ledger');
    const exSpent = before - r.world.account.cash;
    if (!near(exSpent, pos.cost, 0.011)) throw new Error(`exchange cash moved $${exSpent.toFixed(2)} but ledger cost is $${pos.cost.toFixed(2)}`);
    if (!r.world.account.positions.get(`${c.ticker}|${c.side}`)) throw new Error('exchange has no position');
    return `${pos.count} × ${c.side.toUpperCase()} ${c.ticker.slice(-14)} for $${pos.cost.toFixed(2)} (fees included) — exchange and ledger agree`;
  });
  await check('Live pipeline', 'Safety guards: order cap, statistical gate, disarm', async () => {
    const r = makeRig(seed + '-guard', (s) => { s.mode = 'live'; });
    await r.init(); r.eng.useDemoAccount();
    r.eng.ledgers.live = new Ledger({ bankroll: 0, mode: 'live' }); r.eng.executor.ledger = r.eng.ledger;
    await r.step(); await r.eng.armLive();
    const c = r.eng.cands.find((x) => x.status === 'ready') || r.eng.cands[0];
    let res = await r.eng.executor.submit({ ...c, count: c.count || 5 }, { gatePass: false });
    if (res.ok || !/gate/.test(res.reason)) throw new Error('unproven model was allowed to trade live');
    r.eng.s.risk.maxOrderUsd = 0.5;
    res = await r.eng.executor.submit({ ...c, count: 40 }, { manual: true });
    if (res.ok || !/cap/.test(res.reason)) throw new Error('absolute $ cap not enforced: ' + res.reason);
    r.eng.s.risk.maxOrderUsd = 25; r.eng.disarm();
    res = await r.eng.executor.submit({ ...c, count: 5 }, { manual: true });
    if (res.ok || !/armed/.test(res.reason)) throw new Error('order sent after disarm');
    return 'unproven model blocked · $ cap enforced · disarm blocks orders';
  });
  await check('Live pipeline', 'Manual orders cannot exceed the risk size caps', async () => {
    const r = makeRig(seed + '-manual', (s) => { s.risk.maxTradePct = 0.01; });
    await r.init(); await r.step();
    const c = r.eng.cands.find((x) => x.status === 'ready');
    if (!c) throw new Error('no ready candidate');
    const res = await r.eng.manual(c.ticker, 100000);
    if (!res.ok) throw new Error('order rejected: ' + res.reason);
    const pos = [...r.eng.ledger.positions.values()][0];
    if (pos.cost > 0.01 * 1000 + 1) throw new Error(`manual order cost $${pos.cost.toFixed(2)} ignored the 1% cap`);
    return `asked for 100,000 contracts, got ${res.count} ($${pos.cost.toFixed(2)})`;
  });
  await check('Live pipeline', 'Maker (resting) orders work in paper mode', async () => {
    const r = makeRig(seed + '-maker', (s) => { s.exec.style = 'maker'; });
    await r.init(); await r.step();
    const c = r.eng.cands.find((x) => x.status === 'ready') || r.eng.cands.find((x) => x.evCons > 0);
    if (!c) throw new Error('no candidate');
    const res = await r.eng.executor.submit({ ...c, count: c.count || 5, lcb: c.lcb + 0.2 }, { manual: true });
    if (!res.ok || !res.resting) throw new Error('maker order did not rest: ' + (res.reason || ''));
    await r.advance(10);
    return 'resting order placed and managed without errors';
  });

  await check('Strategy Lab', 'Finds the planted pricing quirk out-of-sample (and deploys it)', async () => {
    const r = makeRig(seed + '-lab'); await r.init();
    const rows = await collectSnapshots(r.eng.client, { series: ['KXCPI'], perSeries: 720, horizons: [1, 6, 24], store: r.eng.store });
    if (rows.length < 400) throw new Error(`only ${rows.length} snapshots`);
    const wf = walkForward(toTrades(rows));
    if (wf.error) throw new Error(wf.error);
    if (!wf.overall.pass) throw new Error(`discovery did not pass (n=${wf.overall.n}, t=${wf.overall.t?.toFixed?.(2)})`);
    const rules = deployableRules(wf);
    if (!rules.length) throw new Error('no deployable rules');
    await r.eng.setCalibRules(rules);
    return `${wf.overall.n} out-of-sample trades, t=${wf.overall.t.toFixed(2)}, ${rules.length} rule(s) deployable`;
  });
  await check('Strategy Lab', 'Does NOT find an edge in fairly priced history (no false positive)', async () => {
    const r = makeRig(seed + '-lab2'); await r.init();
    const rows = await collectSnapshots(r.eng.client, { series: ['KXBTCD'], perSeries: 720, horizons: [1, 6, 24], store: r.eng.store });
    const wf = walkForward(toTrades(rows));
    if (wf.error) throw new Error(wf.error);
    if (wf.overall.pass) throw new Error('claimed an edge in unbiased data');
    return `${wf.rules.length} training rule(s), ${wf.overall.n} out-of-sample trades, verdict: no deployable edge`;
  });
  await check('Strategy Lab', 'Calibration bot trades deployed rules', async () => {
    const r = makeRig(seed + '-cal', (s) => { s.autoTrade = false; }); await r.init();
    const rows = await collectSnapshots(r.eng.client, { series: ['KXCPI'], perSeries: 720, horizons: [1, 6, 24], store: r.eng.store });
    const rules = deployableRules(walkForward(toTrades(rows)));
    await r.eng.setCalibRules(rules.map((x) => ({ ...x, h: 1 }))); // sim econ events live <1h: use the 1h horizon window
    let n = 0;
    for (let i = 0; i < 30 && !n; i++) { await r.step(); n = r.eng.cands.filter((c) => c.family === 'calibration').length; }
    if (!n) throw new Error('no calibration-model candidates appeared');
    return `${n} candidate(s) from ${rules.length} deployed rule(s)`;
  });

  await check('Backtest', 'Weather calibration recovers the simulated forecast error', async () => {
    const r = makeRig(seed + '-bt'); await r.init();
    const { cal, detail } = await fitWeatherCalibration(r.eng.client, r.eng.sources, r.s, { cityKeys: ['NYC', 'CHI', 'MIA'], days: 90 });
    for (const k of ['NYC', 'CHI', 'MIA']) {
      if (!cal[k]) throw new Error(`${k}: ${detail[k]?.error || 'no fit'}`);
      if (!near(cal[k].sigma, 1.8, 0.5) || Math.abs(cal[k].bias) > 0.8) throw new Error(`${k}: bias ${cal[k].bias}, σ ${cal[k].sigma} (truth: bias 0, σ 1.8)`);
    }
    return Object.entries(cal).map(([k, v]) => `${k} bias ${v.bias} σ ${v.sigma}`).join(' · ');
  });
  await check('Backtest', 'Weather walk-forward P&L backtest runs and returns clean statistics', async () => {
    const r = makeRig(seed + '-bt2'); await r.init();
    const out = await weatherPnlBacktest(r.eng.client, r.eng.sources, r.s, { cityKeys: ['NYC', 'CHI', 'MIA', 'AUS'], days: 90, horizonH: 30 });
    if (!Array.isArray(out.trades) || !out.trades.length) throw new Error('no backtest trades');
    if (![out.overall.mean, out.overall.t, out.overall.roi].every(fin)) throw new Error('non-finite statistics');
    return `${out.trades.length} out-of-sample trades · mean ${(out.overall.mean * 100).toFixed(2)}¢/contract · t=${out.overall.t.toFixed(2)} (synthetic data)`;
  });
  await check('Backtest', 'Prediction-log replay and threshold sweep run', () => {
    const resolved = eng.preds.filter((p) => p.result === 0 || p.result === 1);
    const rp = replayLog(resolved, eng.s);
    if (!fin(rp.roi) && rp.n) throw new Error('replay returned non-finite ROI');
    const sw = sweepReplay(resolved, eng.s);
    if (sw.error) throw new Error(sw.error);
    return `replay ${rp.n} trades · sweep ${sw.grid.length} parameter sets, held-out split reported`;
  });

  await check('Plumbing', 'State survives a save/reload round trip', async () => {
    await eng.persist(true);
    const saved = await eng.store.get('kv', 'ledger:paper');
    const back = Ledger.from(JSON.parse(JSON.stringify(saved)));
    if (!near(back.cash, eng.ledgers.paper.cash, 1e-9) || back.positions.size !== eng.ledgers.paper.positions.size || back.closed.length !== eng.ledgers.paper.closed.length) throw new Error('ledger changed across save/load');
    return `${back.closed.length} closed trades, ${back.positions.size} open, cash $${back.cash.toFixed(2)} restored`;
  });
  await check('Plumbing', 'Data-source diagnostics all green', async () => {
    const d = await eng.diagnostics();
    const bad = d.filter((x) => x.ok === false);
    if (bad.length) throw new Error(bad.map((x) => `${x.name}: ${x.detail}`).join(' | '));
    return `${d.filter((x) => x.ok).length} checks passed`;
  });
  await check('Plumbing', 'Market normaliser round-trips simulated markets', () => {
    const m = [...eng.markets.values()][0];
    const again = normalizeMarket({ ticker: m.ticker, event_ticker: m.event, yes_bid_dollars: m.bid.toFixed(4), yes_ask_dollars: m.ask.toFixed(4), close_time: new Date(m.closeMs).toISOString(), status: 'active' });
    if (!near(again.bid, m.bid, 1e-4) || !near(again.ask, m.ask, 1e-4)) throw new Error('prices changed in normalisation');
    return 'ok';
  });

  // ------------------------------------------------------------ per-strategy summary (for the UI)
  const summary = ['weather', 'snow', 'crypto', 'sports', 'politics', 'calibration', 'arb'].map((f) => {
    const sc = scoreFamily(eng.preds.filter((p) => p.family === f));
    const st = eng.ledger.stats((c) => c.family === f);
    return { family: f, candidates: seen.fam[f] || 0, resolved: sc.resolved || 0, skill: sc.skill, trades: st.n, pnl: st.pnl, roi: st.roi };
  });
  const passed = results.filter((r) => r.ok).length;
  return { results, passed, failed: results.length - passed, ms: Date.now() - t00, summary, minutes, seed };
}
