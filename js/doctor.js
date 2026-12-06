// doctor.js — "why isn't it trading yet?" in plain words. Pure: reads an engine, returns the stage the bot is in, the steps from
// "not started" to "making real trades" with each one done or not, and a short list of blockers, most important first.
// The UI shows this on Home and on the Learning tab, so nobody has to guess what to click or why nothing is happening.

const hasRows = (e) => e.preds.filter((r) => r.result === 0 || r.result === 1).length;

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
  if (st.pause?.until > e.now()) add('warn', `Trading is paused: ${st.pause.reason || 'cooling off after a losing streak'}.`, null);
  if (!e.running) add('bad', 'The bot is stopped. Press Start on Home.', 'start');
  else if (!scanned) add('info', 'Waiting for the first full market scan to finish.', null);
  if (!s.autoTrade) add('bad', 'Auto-trade is off, so the bot only watches. Turn it on (Home).', 'autotrade');
  if (live && !s.liveArmed) add('bad', 'Live mode is selected but not armed: no real orders will be sent until you finish Go live.', 'golive');
  if (live && s.liveArmed && !e.signer) add('bad', 'Your Kalshi key is not loaded in this session — reconnect it to send real orders.', 'golive');
  if (last?.error) add('warn', `Quick Learn stopped: ${last.error}. It retries automatically; you can also run it again.`, 'quicklearn');
  for (const p of (last?.problems || []).slice(0, 3)) add('warn', `Quick Learn: ${p.text || p}`, 'quicklearn');
  if (e.running && scanned && !cands.length) add('warn', 'The scan found no market the models could price. Check the "Where markets drop out" table on the Learning tab.', 'learning');
  if (e.running && scanned && cands.length && !ready && !explore && s.autoTrade) add('info', 'No market clears the edge bar right now. That is normal — the bot waits for real mispricings instead of guessing.', null);

  const tally = {};
  for (const c of cands) if (c.status !== 'ready') for (const r of c.reasons || []) { const k = String(r).replace(/[\d.]+/g, '#'); tally[k] = (tally[k] || 0) + 1; }
  const topReasons = Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 4);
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
    stage, headline, steps, blockers, topReasons, lastRefused, next: firstOpen || null,
    trades: { total: placed, open: e.ledger.positions.size, live: journal.filter((j) => j.mode === 'live' && j.outcome === 'filled').length, exploration: journal.filter((j) => j.kind === 'exploration' && j.outcome === 'filled').length },
  };
}
