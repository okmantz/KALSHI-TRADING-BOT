// doctor.js — "why isn't it trading yet?" in plain words. Pure: reads an engine, returns the stage the bot is in, the steps from
// "not started" to "making real trades" with each one done or not, and a short list of blockers, most important first.
// The UI shows this on Home and on the Learning tab, so nobody has to guess what to click or why nothing is happening.

const hasRows = (e) => e.preds.filter((r) => r.result === 0 || r.result === 1).length;

/**
 * Why markets are skipped, in plain words. Reasons are grouped by KIND (the numbers inside a reason differ per market, so grouping on the
 * raw text would give one group per market) and each group shows the real numbers: how many markets, and the closest one to passing.
 * Pure — exported for tests.
 * @returns {{kind:string,label:string,n:number}[]} most common first
 */
export function summarizeReasons(cands, s = {}) {
  const need = (v, f) => (v === undefined || v === null ? '' : f(v));
  const KINDS = [
    { kind: 'edge', test: /^edge /, label: (g) => `Edge after fees below the ${need(s.edge?.minEdge, (v) => (v * 100).toFixed(0) + '¢')} minimum${g.best != null ? ` (closest: ${(g.best * 100).toFixed(1)}¢)` : ''}`, val: (r) => parseFloat(/^edge (-?[\d.]+)/.exec(r)?.[1]) / 100 },
    { kind: 'win', test: /^win chance /, label: (g) => `Win chance below the ${need(s.edge?.minWinProb, (v) => (v * 100).toFixed(0) + '%')} minimum${g.best != null ? ` (closest: ${(g.best * 100).toFixed(0)}%)` : ''}`, val: (r) => parseFloat(/^win chance (-?[\d.]+)/.exec(r)?.[1]) / 100 },
    { kind: 'thin', test: /^thin book/, label: () => `Order book too thin (under ${s.scan?.minAskSize ?? 5} contracts at the price)` },
    { kind: 'spread', test: /^spread /, label: () => `Bid-ask spread wider than ${need(s.scan?.maxSpread, (v) => (v * 100).toFixed(0) + '¢')}` },
    { kind: 'research', test: /research only|^no executable price/, label: () => 'Research-only market (no tradeable opinion yet)' },
    { kind: 'unproven', test: /has not beaten the market|stood down/, label: () => 'Strategy stood down or has not beaten the market yet' },
  ];
  const groups = new Map();
  for (const c of cands) {
    if (c.status === 'ready') continue;
    for (const r of c.reasons || []) {
      const txt = String(r);
      const k = KINDS.find((x) => x.test.test(txt));
      const key = k ? k.kind : txt.replace(/-?[\d.]+/g, '#');
      const g = groups.get(key) || { kind: key, n: 0, best: null, example: txt, def: k || null };
      g.n++;
      if (k?.val) { const v = k.val(txt); if (Number.isFinite(v) && (g.best === null || v > g.best)) g.best = v; }
      groups.set(key, g);
    }
  }
  return [...groups.values()].sort((a, b) => b.n - a.n).map((g) => ({ kind: g.kind, n: g.n, label: g.def ? g.def.label(g) : g.example }));
}

/** the candidates nearest to a trade: highest conservative edge first, with what still stands in the way. Pure — exported for tests. */
export function closestToTrading(cands, limit = 5) {
  return [...(cands || [])].filter((c) => c.status !== 'ready' && Number.isFinite(c.evCons)).sort((a, b) => b.evCons - a.evCons).slice(0, limit)
    .map((c) => ({ ticker: c.ticker, title: c.title, yesSub: c.yesSub, family: c.family, side: c.side, price: c.price, edge: c.evCons, win: c.pSide, reasons: (c.reasons || []).slice(0, 3) }));
}

/** @returns {{stage:string, headline:string, steps:{id:string,label:string,done:boolean,action?:string,note?:string}[], blockers:{level:'bad'|'warn'|'info',text:string,action?:string}[], topReasons:[string,number][], lastRefused:any, trades:{total:number,open:number,live:number,exploration:number}}} */
export function diagnose(e) {
  const s = e.s, st = e.getState(), q = st.quick || {}, last = q.last || null;
  const live = s.mode === 'live';
  const settled = hasRows(e);
  const scanned = !!st.scan?.lastFull;
  const cands = e.cands || [];
  const ready = cands.filter((c) => c.status === 'ready').length;
  const explore = cands.filter((c) => c.explore).length;
  const journal = e.executor?.journal || [];
  const filled = journal.filter((j) => j.outcome === 'filled' || j.outcome === 'resting');
  const placed = e.ledger.closed.length + e.ledger.positions.size;
  const gatesPassed = Object.values(st.gates || {}).filter((g) => g?.pass).length;
  const learnedTable = !!(e.priceTable && e.priceTable.n > 0);

  const steps = [
    { id: 'start', label: 'Bot is running', done: !!e.running, action: 'start' },
    { id: 'scan', label: 'Scanned the markets', done: scanned, action: 'start' },
    { id: 'learn', label: 'Learned from settled history (Quick Learn)', done: settled > 0 || !!last?.ts && !last.error && (last.settled ?? 0) > 0, action: 'quicklearn', note: settled ? `${settled} settled predictions scored` : '' },
    { id: 'auto', label: 'Auto-trade is on', done: !!s.autoTrade, action: 'autotrade' },
    ...(live ? [{ id: 'arm', label: 'Live trading armed with your Kalshi key', done: !!s.liveArmed, action: 'golive' }] : []),
    { id: 'trade', label: 'First trade placed', done: placed > 0 || filled.length > 0, action: 'trades' },
  ];

  const blockers = [];
  const add = (level, text, action) => blockers.push({ level, text, action });
  if (st.kill?.on) add('bad', `The kill switch is on${st.kill.reason ? ' (' + st.kill.reason + ')' : ''}, so nothing trades until you reset it (Trades → Live & risk controls).`, 'controls');
  if (st.dayHalt?.on) add('warn', `Trading is halted for today (${st.dayHalt.reason || 'daily loss limit reached'}). It resumes tomorrow.`, null);
  if (st.regime && st.regime.tier !== 'normal' && !st.kill?.on) add(st.regime.learnScale < 1 ? 'warn' : 'info', `Capital governor: ${st.regime.text} Auto-trade stays on${st.regime.learnScale === 0 ? ', but only bets with a clear edge are taken until the size recovers (it heals on its own with time and wins)' : ''}.`, null);
  if (st.pause?.until > e.now()) add('warn', `Trading is paused: ${st.pause.reason || 'cooling off after a losing streak'}.`, null);
  if (!e.running) add('bad', 'The bot is stopped. Press Start on Home.', 'start');
  else if (!scanned) add('info', 'Waiting for the first full market scan to finish.', null);
  if (!s.autoTrade) add('bad', 'Auto-trade is off, so the bot only watches. Turn it on (Home).', 'autotrade');
  if (live && !s.liveArmed) add('bad', 'Live mode is selected but not armed: no real orders will be sent until you finish Go live.', 'golive');
  if (live && s.liveArmed && !e.signer) add('bad', 'Your Kalshi key is not loaded in this session — reconnect it to send real orders.', 'golive');
  // v6.12: the quieter reasons a running bot places nothing
  if (live && s.liveArmed && s.edge?.requireGate !== false && !gatesPassed && e.s.autoTrade) add('info', `No model has passed the statistical gate yet, so real orders are limited to small learning bets (up to $${(s.risk?.probationMaxUsd ?? 2).toFixed(2)} each, ${s.risk?.probationMaxOpen ?? 4} open at a time) and small exploration bets. Full-size bets come once a model proves itself on its own record.`, null);
  const paused = Object.entries(st.famPause || {}).filter(([, p]) => p?.until > e.now());
  if (paused.length) add('warn', `Stood down for a few hours because their results were worse than predicted: ${paused.map(([f, p]) => `${f} (back ${new Date(p.until).toISOString().slice(11, 16)}Z)`).join(', ')}.`, null);
  const blocked = Object.values(st.niche || {}).filter((n) => n?.status === 'blocked').map((n) => n.family);
  if (blocked.length) add('info', `Sized to zero because they have not beaten the market price over enough settled bets: ${blocked.join(', ')}.`, null);
  { const since = e.now() - 3 * 3600_000, refused = journal.filter((j) => j.outcome === 'refused' && j.ts >= since), by = new Map();
    for (const j of refused) { const k = String(j.reason || 'unknown').replace(/-?[\d.]+/g, '#').slice(0, 90); by.set(k, (by.get(k) || 0) + 1); }
    const top = [...by.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top && !filled.some((j) => j.ts >= since)) add('warn', `${refused.length} order${refused.length === 1 ? ' was' : 's were'} refused in the last 3 hours, most often: ${top[0]} (${top[1]}×).`, 'journal'); }
  { const F = Object.values(st.funnel || {}), seen = F.reduce((a, f) => a + (f.seen || 0), 0), priced = F.reduce((a, f) => a + (f.priced || 0), 0), errs = F.reduce((a, f) => a + (f.errors || 0), 0);
    if (e.running && scanned && seen > 0 && priced === 0) add('bad', `${seen} markets were scanned but none could be priced${errs ? ` (${errs} data errors, last: ${F.find((f) => f.lastError)?.lastError || 'unknown'})` : ''}. Check the Data sources page: a blocked or down feed means no bet can clear.`, 'learning'); }
  if (last?.error) add('warn', `Quick Learn stopped: ${last.error}. It retries automatically; you can also run it again.`, 'quicklearn');
  for (const p of (last?.problems || []).slice(0, 3)) add('warn', `Quick Learn: ${p.text || p}`, 'quicklearn');
  if (e.running && scanned && !cands.length) add('warn', 'The scan found no market the models could price. Check the "Where markets drop out" table on the Learning tab.', 'learning');
  const floorOn = s.edge?.floor !== false, floorN = cands.filter((c) => c.activity).length;
  if (e.running && scanned && cands.length && !ready && !explore && s.autoTrade) {
    if (floorOn && floorN) add('info', `No market clears the edge bar right now, so the activity floor keeps the bot trading: up to ${s.edge.floorPerDay ?? 4} small bets a day (about $${(s.edge.floorUsd ?? 1.5).toFixed(2)} each) on ${floorN} liquid favorite${floorN === 1 ? '' : 's'}, with the day's estimated cost capped at $${Math.min(s.edge.floorDailyCostUsd ?? 0.5, (s.edge.floorDailyCostPct ?? 0.01) * Math.max(0, st.snap?.equity ?? 0)).toFixed(2)}. These bets are for staying active, not for profit.`, null);
    else add('info', 'No market clears the edge bar right now. That is normal — the bot waits for real mispricings instead of guessing.', null);
  }

  const topReasons = summarizeReasons(cands, s).slice(0, 4).map((x) => [x.label, x.n]);
  const closest = closestToTrading(cands, 5);
  const lastRefused = [...journal].reverse().find((j) => j.outcome === 'refused') || null;
  if (lastRefused && (!filled.length || lastRefused.ts > filled[filled.length - 1].ts)) add('warn', `The last order was refused: ${lastRefused.reason || 'no reason given'}.`, 'journal');

  const firstOpen = steps.find((x) => !x.done);
  const stage = !e.running ? 'stopped' : !scanned ? 'scanning' : (blockers.some((b) => b.level === 'bad') ? 'blocked' : placed > 0 ? 'trading' : settled === 0 && !learnedTable ? 'learning' : 'ready');
  const headline = stage === 'trading' ? 'Trading — every bet is listed under Trades.'
    : stage === 'stopped' ? 'Stopped — press Start and it does the rest.'
    : stage === 'scanning' ? 'Scanning the markets for the first time…'
    : stage === 'blocked' ? blockers.find((b) => b.level === 'bad').text
    : stage === 'learning' ? 'Learning — run Quick Learn so the models have settled results to be judged on.'
    : `Ready — ${ready} signal${ready === 1 ? '' : 's'} clear the bar${explore ? `, ${explore} small exploration bet${explore === 1 ? '' : 's'} possible` : ''}. ${gatesPassed ? `${gatesPassed} strateg${gatesPassed === 1 ? 'y has' : 'ies have'} earned full size.` : 'Strategies prove themselves with small bets first.'}`;

  return {
    stage, headline, steps, blockers, topReasons, closest, lastRefused, next: firstOpen || null,
    trades: { total: placed, open: e.ledger.positions.size, live: journal.filter((j) => j.mode === 'live' && j.outcome === 'filled').length, exploration: journal.filter((j) => j.kind === 'exploration' && j.outcome === 'filled').length },
  };
}
