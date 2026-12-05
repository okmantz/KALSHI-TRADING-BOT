// coach.js — the in-app guide. Pure functions (no DOM) so they are unit-tested.
//   coachSteps(ctx)   → what to do next, given where the user is
//   coachSearch(q)    → "find anything": fuzzy match over every page, setting and action
//   whyNoTrades(eng)  → plain-English reason the bot has not placed a trade, from the engine's own numbers

import { isNum } from './util.js';

export function coachSteps(c) {
  const out = [];
  const add = (id, title, text, action, label, done = false) => out.push({ id, title, text, action, label, done });
  if (!c.running) add('start', 'Start the engine', c.mode === 'demo' ? 'Press Start. A simulated exchange begins right in your browser — no account, no risk.' : 'Press Start to begin scanning markets for opportunities.', 'start', 'Start');
  else if (!c.scanned) add('scan', 'Scanning markets…', 'The first scan takes a few seconds. Opportunities appear on Markets as soon as it finishes.', 'markets', 'See Markets');
  else if (!c.autoTrade) add('auto', 'Let the bot place trades for you', 'Turn on Auto-trade. In Demo and Paper mode every fill is simulated — nothing real is spent.', 'autotrade', 'Turn on Auto-trade');
  else if (c.nTrades === 0) add('wait', 'Waiting for a good bet', 'The bot only trades when its data shows a real edge and a high chance to win. Tap “Why no trades?” any time to see exactly what is blocking it.', 'why', 'Why no trades?');
  if (c.nTrades > 0) add('review', 'Review your trades', `${c.nTrades} trade${c.nTrades === 1 ? '' : 's'} so far. Open any one to see the data behind it, or export them all to a spreadsheet.`, 'trades', 'Open Trades');
  if (c.mode === 'demo') add('paper', 'Next: try real market data', 'Paper mode uses live Kalshi prices with simulated money. It is the honest test of whether the strategies work.', 'paper', 'Switch to Paper');
  if (c.mode === 'paper' && c.nClosed >= 20) add('tune', 'Look at how each strategy is doing', 'You have enough finished trades to judge each strategy. Turn off the ones that are not earning their keep.', 'strategies', 'Open Strategies');
  if (!c.hasKey) add('connect', 'Connect your Kalshi account (optional)', 'Only needed to see your real balance or trade real money. Paper and Demo never need it.', 'connect', 'Connect');
  else if (c.mode !== 'live') add('live', 'Going live, safely', 'Start on Kalshi\'s own demo environment, then use a tiny order cap. Live needs Live mode plus an explicit ARM step.', 'controls', 'Open live controls');
  return out;
}

/** every place a user might want to go. `go` is interpreted by the app (route / action). */
export const COACH_INDEX = [
  { label: 'Home — balance and start/stop', go: 'route:home', kw: 'home dashboard balance equity start stop overview' },
  { label: 'Find opportunities (Markets)', go: 'route:markets', kw: 'markets opportunities signals scanner find bets weather crypto sports search' },
  { label: 'See all my trades', go: 'route:trades', kw: 'trades history log positions open closed won lost results' },
  { label: 'Export my trades to CSV / spreadsheet', go: 'action:export-csv', kw: 'export download csv excel spreadsheet trades save' },
  { label: 'Export my trades as JSON', go: 'action:export-json', kw: 'export json backup trades download' },
  { label: 'Strategies — turn bots on or off, tweak them', go: 'route:strategies', kw: 'strategies bots weather crypto sports arbitrage tweak parameters tune analyze performance' },
  { label: 'Test every strategy (self-test)', go: 'route:strategies:test', kw: 'test self-test check verify run everything pass' },
  { label: 'Strategy Lab / backtest', go: 'route:strategies:lab', kw: 'lab backtest history research edge find' },
  { label: 'Connect my Kalshi account', go: 'route:settings:account', kw: 'connect kalshi account api key private key login link real balance' },
  { label: 'Try the demo (no account)', go: 'action:demo', kw: 'demo practice simulated fake try test no account' },
  { label: 'Paper trade with real data', go: 'action:paper', kw: 'paper simulated fills real prices practice' },
  { label: 'Go live with real money', go: 'route:trades:controls', kw: 'live real money arm production trade for real' },
  { label: 'Choose Safe / Balanced / Active style', go: 'route:settings:style', kw: 'style safe balanced active aggressive conservative risk appetite win rate' },
  { label: 'Risk limits (max per trade, daily loss)', go: 'route:settings:risk', kw: 'risk limits loss stop kelly size bankroll drawdown cap per trade daily' },
  { label: 'Kill switch / stop everything', go: 'route:trades:controls', kw: 'kill switch emergency stop halt breaker' },
  { label: 'Change paper money amount / reset account', go: 'route:settings:account', kw: 'bankroll reset paper money balance starting amount' },
  { label: 'Dark / light theme', go: 'action:theme', kw: 'theme dark light mode appearance colors night' },
  { label: 'Run connection test', go: 'route:settings:diagnostics', kw: 'diagnostics connection test errors failed fetch cors proxy' },
  { label: 'Backup / restore data', go: 'route:settings:data', kw: 'backup restore data export import reset clear' },
  { label: 'Use the app on my phone (QR code)', go: 'route:settings:desktop', kw: 'phone mobile iphone android qr code scan tailscale wifi wi-fi desktop computer connect' },
  { label: 'Get the desktop app (Windows / Mac / Linux)', go: 'route:settings:desktop', kw: 'desktop app windows mac macos linux chromebook install download exe computer' },
  { label: 'Something is broken — how do I fix it?', go: 'route:settings:diagnostics', kw: 'error broken fix help problem not working failed red wrong stuck' },
  { label: 'Why isn\'t it placing trades?', go: 'action:why', kw: 'why no trades not trading nothing happening blocked losing stuck' },
  { label: 'Is the bot learning? (progress, Quick Learn)', go: 'route:research:learn', kw: 'learning learn progress quick learn settled events 30 scorecard zero 0 logged not learning stuck replay history' },
  { label: 'Learning settings (learning bets, auto-tune)', go: 'route:settings:learning', kw: 'learning bets probation small real auto tune quick learn prove gate' },
  { label: 'Where does the data come from?', go: 'route:research:sources', kw: 'data sources feeds verify open-meteo coinbase espn polymarket' },
  { label: 'How well are the models doing?', go: 'route:research:score', kw: 'accuracy models calibration brier skill trust track record' },
];

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ');
export function coachSearch(q, limit = 6) {
  const words = norm(q).split(/\s+/).filter((w) => w.length > 1);
  if (!words.length) return COACH_INDEX.slice(0, limit);
  const scored = COACH_INDEX.map((e) => {
    const hay = norm(e.label + ' ' + e.kw);
    let s = 0;
    for (const w of words) { if (hay.includes(' ' + w)) s += 3; else if (hay.includes(w)) s += 2; else if (w.length > 3 && hay.split(' ').some((h) => h.startsWith(w.slice(0, 4)))) s += 1; }
    return { e, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.e);
}

/** explain, in order of likelihood, why nothing is being traded */
export function whyNoTrades(eng) {
  const s = eng.s, st = eng.getState(), lines = [];
  if (!eng.running) return { ok: false, headline: 'The engine is stopped.', lines: ['Press Start — nothing scans or trades while it is stopped.'] };
  if (st.kill.on) return { ok: false, headline: 'The kill switch is on.', lines: [st.kill.reason, 'Reset it in Trades → Controls once you have looked at why it tripped.'] };
  if (st.dayHalt.on) return { ok: false, headline: 'Trading is paused for today.', lines: [st.dayHalt.reason] };
  if (!st.scan.lastFull) return { ok: true, headline: 'Still doing the first scan.', lines: ['Give it a few seconds.'] };
  if (!s.autoTrade) lines.push('Auto-trade is off, so the bot will not place trades by itself. Turn it on (Home), or place one manually from Markets.');
  const c = eng.cands;
  if (!st.scan.nMarkets) lines.push('No markets were returned by the scan. Check Settings → Diagnostics (a connection or CORS problem is the usual cause).');
  else if (!c.length) lines.push(`${st.scan.nMarkets} markets scanned but none could be priced by a model. A market is priced only when a model has a trustworthy source for it (weather, rain, crypto, indices, sports, a verified matching market for elections, politics, economics, culture, tech & science and world events, or a learned price rule). Learning → "Where markets drop out" shows the exact reason per strategy.`);
  else {
    const ready = c.filter((x) => x.status === 'ready').length;
    const tally = { win: 0, edge: 0, spread: 0, thin: 0, size: 0, research: 0 };
    for (const x of c) {
      if (x.status === 'ready') continue;
      const r = x.reasons.join(' | ');
      if (/win chance/.test(r)) tally.win++; if (/edge .*¢ </.test(r)) tally.edge++; if (/spread/.test(r)) tally.spread++; if (/thin/.test(r)) tally.thin++;
      if (/cap|minimum|exhausted|Kelly|size|max open/.test(r)) tally.size++; if (/research|not verified|stale/.test(r)) tally.research++;
    }
    lines.push(`${c.length} markets priced, ${ready} ready to trade.`);
    if (tally.win) lines.push(`${tally.win} fail the win-chance rule (below ${(s.edge.minWinProb * 100).toFixed(0)}%). Choose Active style in Settings → Trading style to allow lower-probability bets.`);
    if (tally.edge) lines.push(`${tally.edge} do not have enough edge after fees (need ${(s.edge.minEdge * 100).toFixed(0)}¢). That is the bot protecting you from paying for nothing.`);
    if (tally.spread || tally.thin) lines.push(`${tally.spread + tally.thin} have wide spreads or thin order books.`);
    if (tally.size) lines.push(`${tally.size} are blocked by your size or exposure limits.`);
    if (tally.research) lines.push(`${tally.research} are research-only (unverified weather station or stale data).`);
    if (st.arbs?.length) lines.push(`${st.arbs.length} arbitrage baskets are visible.`);
    const k = Object.entries(st.learned || {}).filter(([, v]) => v.k < 0.25 && v.n >= 15);
    for (const [f, v] of k) lines.push(`The ${f} model has been trusted less (${(v.k * 100).toFixed(0)}%) because it has not beaten the market on ${v.n} settled bets — so it rarely finds an edge now.`);
    if (ready && s.autoTrade) lines.push('Ready signals will be placed on the next scan (a few seconds).');
  }
  return { ok: true, headline: lines.length ? 'Here is what is going on:' : 'Nothing is blocking it.', lines };
}

export const fmtK = (k) => (isNum(k) ? `${Math.round(k * 100)}%` : '—');
