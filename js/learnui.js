// learnui.js — "Is it learning?" in one screen: per strategy, how many predictions are logged, waiting and settled,
// how far each one is from the real-money bar, where markets drop out of the scan, and Quick Learn's progress.
import { h, card, kpi, pill, btn, note, table, toast } from './ui.js';
import { FAMILIES, FAMILY_LABEL } from './analytics.js';
import { doctorCard } from './doctorui.js';
import { fold, meter, intro, nInt } from './uikit.js';
import { tableInsights } from './models/calibration.js';

const when = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

/** per-family counts straight from the prediction log (live + replayed) */
export function learnCounts(e) {
  const out = {};
  for (const f of FAMILIES) out[f] = { live: 0, replay: 0, pending: 0, settled: 0, settledReplay: 0 };
  for (const r of e.preds) {
    const o = out[r.family] || (out[r.family] = { live: 0, replay: 0, pending: 0, settled: 0, settledReplay: 0 });
    const done = r.result === 0 || r.result === 1;
    if (r.src === 'backfill') { o.replay++; if (done) o.settledReplay++; } else { o.live++; if (done) o.settled++; else if (r.result == null) o.pending++; }
  }
  return out;
}

export function learningView(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, st = e.getState(), q = st.quick || {}, last = q.last, s = e.s;
    const counts = learnCounts(e), need = s.gate?.minEvents ?? 30;
    const rows = FAMILIES.filter((f) => f !== 'arb').map((f) => {
      const c = counts[f], g = st.gates?.[f], fn = st.funnel?.[f] || {};
      const ev = g?.score?.events ?? 0;
      return { f, ...c, events: ev, pct: Math.min(1, ev / need), pass: !!g?.pass, why: g && !g.pass ? g.reasons?.[0] || '' : '', seen: fn.seen || 0, priced: fn.priced || 0, noForecast: fn.noForecast || 0, errors: fn.errors || 0, lastError: fn.lastError || '', ready: fn.ready || 0 };
    }).filter((r) => r.seen || r.live || r.replay || s.models?.[r.f]);
    const totalLogged = rows.reduce((a, r) => a + r.live + r.replay, 0), totalSettled = rows.reduce((a, r) => a + r.settled + r.settledReplay, 0);
    const passed = rows.filter((r) => r.pass).length, pend = rows.reduce((a, r) => a + r.pending, 0);
    const res = st.resolve;
    const qlBtn = btn(q.running ? 'Learning…' : 'Run Quick Learn now', async () => { qlBtn.disabled = true; toast('Quick Learn started — usually a minute or two', 'good'); await e.runQuickLearn({ force: true }); render(); }, { kind: 'primary', ico: 'refresh' });
    if (q.running) qlBtn.disabled = true;
    const prog = q.running && q.progress ? h('div', { class: 'stack' }, h('div', { class: 'progress' }, h('i', { style: { width: Math.max(3, Math.round(100 * (q.progress.total ? q.progress.done / q.progress.total : 0.05))) + '%' } })), h('small', { class: 'muted' }, q.progress.text || '')) : null;
    const lastLine = last?.error ? note('Last Quick Learn stopped: ' + last.error + ' — it retries automatically.', 'warn')
      : last?.ts ? h('div', { class: 'stack' }, last.headline ? h('b', null, last.headline) : null, h('p', { class: 'muted' }, `Last run ${when(last.ts)}: read ${last.settled ?? 0} settled Kalshi markets, replayed ${Object.values(last.backfill || {}).reduce((a, b) => a + b, 0)} predictions (${Object.entries(last.backfill || {}).filter(([, n]) => n).map(([f, n]) => `${FAMILY_LABEL[f] || f} ${n}`).join(' · ') || 'none'}), kept ${last.rules ?? 0} price-pattern rule(s).`))
        : h('p', { class: 'muted' }, 'Not run yet. It starts by itself as soon as the bot is running, then every couple of hours.');
    const stg = last?.stages, cal = stg?.calibration;
    const stageLine = stg ? h('div', { class: 'stack' },
      h('p', { class: 'muted' }, `Found ${stg.settledMarkets ?? 0} settled markets across ${stg.series ?? 0} series; read ${stg.toRead ?? 0} new (${stg.alreadyKnown ?? 0} already known); added ${stg.rowsAdded ?? 0} scored predictions. Prices came from: ${Object.entries(stg.prices || {}).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing'}.`),
      cal ? h('p', { class: 'muted' }, cal.events ? `Kalshi-only price model: trained on ${cal.trainedOn}, scored out-of-sample on ${cal.scoredOutOfSample} (${cal.events} events). ${cal.beatsMarket ? 'It beats the raw market price.' : 'It does not beat the raw market price yet, so it will not be used for real bets until it does.'}` : 'Kalshi-only price model: not enough settled markets to score yet.') : null,
      ...(last.problems || []).map((p) => note(`${p.text}${p.count > 1 ? ` (×${p.count})` : ''}${p.sample ? ' — ' + p.sample : ''}`, 'warn'))) : null;

    const ins = tableInsights(e.priceTable, { minN: 30, limit: 6 });
    const ex = e.exploreStats(), arms = Object.entries(ex.byArm).map(([k, v]) => ({ k, ...v, roi: v.cost ? v.pnl / v.cost : NaN })).sort((a, b) => b.pnl - a.pnl).slice(0, 12);

    // ---- the historical scan
    const deep = st.deep || {}, dl = deep.last;
    const scanBtn = btn(deep.running ? 'Scanning…' : dl?.snapshots ? 'Scan again' : 'Scan history now', async () => { toast('Studying Kalshi\'s settled markets. This takes a few minutes; you can keep using the app.', 'good'); const run = e.runDeepScan(); render(); await run; if (root.isConnected) render(); }, { kind: 'primary', ico: 'refresh', disabled: !!deep.running });
    const scanCard = card('History study', h('div', { class: 'stack' },
      h('p', { class: 'hint' }, 'The first time you connect, the bot reads thousands of finished Kalshi markets and the prices they traded at before closing. That is how it learns which prices tend to be too high or too low. It repeats this every week.'),
      deep.running ? meter(deep.progress?.frac || 0.03, deep.progress?.text || 'Working…')
        : dl?.error ? note('The last study stopped: ' + dl.error + ' It retries automatically.', 'warn')
          : dl?.snapshots ? h('div', { class: 'kpis four' },
            kpi('Finished markets listed', nInt(dl.listed), `last ${dl.days} days`),
            kpi('Price points studied', nInt(dl.snapshots), `${nInt(dl.read)} markets`),
            kpi('Categories', String(Object.keys(dl.categories || {}).length || '—'), `${nInt(dl.series)} series`),
            kpi('Beats the raw price?', dl.beatsMarket ? 'Yes' : 'Not yet', dl.beatsMarket ? 'allowed to place bets' : 'used for tiny bets only', dl.beatsMarket ? 'pos' : ''))
            : note('Not run yet. It starts by itself once the bot is running.'),
      h('div', { class: 'rowx wrap' }, scanBtn, dl?.ts ? h('small', { class: 'muted' }, `Last run ${when(dl.ts)}`) : null)));

    // ---- what it noticed, in sentences
    const sentence = (r) => {
      const where = r.scope === 'All markets' ? 'Across all markets' : `In ${r.scope}`;
      const diff = r.shift >= 0 ? 'more often than the price suggested' : 'less often than the price suggested';
      return h('div', { class: 'insight' }, h('span', { class: 'ic ' + (r.shift >= 0 ? 'pos' : 'neg') }, r.shift >= 0 ? '▲' : '▼'),
        h('div', null, h('b', null, `${where}, contracts priced around ${Math.round(r.price * 100)}¢ won ${Math.round(r.win * 100)}% of the time`),
          h('small', null, `${diff} · ${nInt(r.n)} markets · ${Math.abs(r.z) >= 3 ? 'strong evidence' : Math.abs(r.z) >= 2 ? 'likely real' : 'could be chance'}`)));
    };
    const noticed = card('What it has noticed', ins.length ? h('div', { class: 'stack' }, ins.map(sentence), h('p', { class: 'hint' }, 'A gap only matters if it is bigger than Kalshi\'s fee plus the spread. The bot checks that before betting.')) : h('p', { class: 'muted' }, 'Nothing yet. Findings appear after the first history study.'));

    const qlCard = h('div', { class: 'stack' },
      h('p', { class: 'hint' }, 'Quick Learn is the short top-up that runs every couple of hours between history studies.'),
      h('div', { class: 'rowx wrap' }, qlBtn, s.learn?.quickLearn === false ? pill('Off in Settings → Learning', 'warn') : null), prog, lastLine, stageLine,
      e.tune?.ts ? h('p', { class: 'muted' }, e.tune.applied ? `Auto-tune (${when(e.tune.ts)}): minimum edge set to ${(e.tune.minEdge * 100).toFixed(0)}¢ after the held-out half of history confirmed it.` : `Auto-tune (${when(e.tune.ts)}): kept the current settings — ${e.tune.why}.`) : null,
      res?.ts ? h('p', { class: 'muted' }, `Last settlement check ${when(res.ts)}: ${res.settled} settled, ${res.waiting} still open.`) : null);

    root.replaceChildren(
      intro('How the bot gets better', 'It writes down every price it works out, waits for the market to finish, and checks who was closer: itself or Kalshi. Strategies that prove right get more money. Ones that do not get less.'),
      h('div', { class: 'kpis three' },
        kpi('Predictions written down', nInt(totalLogged), 'including replays of past markets'),
        kpi('Checked against results', nInt(totalSettled), `${nInt(pend)} still waiting`, totalSettled ? 'pos' : ''),
        kpi('Strategies trusted', `${passed} of ${rows.length}`, 'for full-size real bets', passed ? 'pos' : '')),
      doctorCard(A, { compact: true }),
      scanCard, noticed,
      fold(A, 'learn-fam', 'Progress of each strategy', table('learnfam', [
        { k: 'f', label: 'Strategy', r: (r) => h('b', null, FAMILY_LABEL[r.f] || r.f) },
        { k: 'live', label: 'Logged', align: 'r', r: (r) => String(r.live + r.replay), v: (r) => r.live + r.replay },
        { k: 'events', label: `Finished events (need ${need})`, r: (r) => h('div', { style: { minWidth: '130px' } }, h('div', { class: 'trustbar' }, h('i', { style: { width: Math.round(r.pct * 100) + '%' } })), h('small', { class: 'muted' }, String(r.events))), v: (r) => r.events },
        { k: 'pass', label: 'Real money', r: (r) => (r.pass ? pill('full size', 'pos') : h('div', null, pill(s.edge?.probationLive ? 'small bets' : 'paper', 'warn'), r.why ? h('div', { class: 't2' }, r.why) : null)) },
      ], rows, { empty: 'Start the bot — strategies appear here after the first scan.' }), { sub: 'How far each one is from being trusted' }),
      fold(A, 'learn-arms', 'Which small test bets are earning', h('div', { class: 'stack' },
        h('p', { class: 'hint' }, 'The bot places tiny bets in narrow groups, keeps the ones that earn and drops the ones that lose.'),
        table('arms', [
          { k: 'k', label: 'Group', r: (r) => h('b', null, r.k.split('|').filter(Boolean).join(' · ')) },
          { k: 'n', label: 'Finished', align: 'r' },
          { k: 'pnl', label: 'Profit / loss', align: 'r', r: (r) => h('b', { class: r.pnl >= 0 ? 'pos' : 'neg' }, (r.pnl >= 0 ? '+$' : '−$') + Math.abs(r.pnl).toFixed(2)), v: (r) => r.pnl },
          { k: 'st', label: 'Status', r: (r) => (r.n < 8 ? pill('testing', '') : r.roi < -0.25 ? pill('dropped', 'neg') : r.roi > 0.03 ? pill('growing', 'pos') : pill('holding', 'warn')) },
        ], arms, { empty: 'No finished test bets yet.' })), { sub: 'Exploration results' }),
      fold(A, 'learn-funnel', 'Why markets get skipped', table('funnel', [
        { k: 'f', label: 'Strategy', r: (r) => FAMILY_LABEL[r.f] || r.f },
        { k: 'seen', label: 'Seen', align: 'r' }, { k: 'priced', label: 'Priced', align: 'r' },
        { k: 'noForecast', label: 'No data', align: 'r' }, { k: 'errors', label: 'Errors', align: 'r' }, { k: 'ready', label: 'Ready', align: 'r' },
        { k: 'lastError', label: 'Last problem', r: (r) => (r.lastError ? h('small', { class: 'muted' }, r.lastError) : '—') },
      ], rows.filter((r) => r.seen), { empty: 'Shown after the next full scan.' }), { sub: 'From the last full scan' }),
      fold(A, 'learn-ql', 'Quick Learn details', qlCard, { sub: 'Short top-ups and auto-tuning' }),
      totalLogged ? null : note('Nothing logged yet. Press Start on Home: the first full scan logs predictions, and the history study fills the scorecards within a few minutes.'),
    );
  };
  render();
  return { el: root, update: render };
}
