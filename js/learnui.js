// learnui.js — "Is it learning?" in one screen: per strategy, how many predictions are logged, waiting and settled,
// how far each one is from the real-money bar, where markets drop out of the scan, and Quick Learn's progress.
import { h, card, kpi, pill, btn, note, table, toast } from './ui.js';
import { isNum } from './util.js';
import { FAMILIES, FAMILY_LABEL } from './analytics.js';
import { doctorCard } from './doctorui.js';
import { autopilotCard } from './autopilot.js';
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

    const ins = tableInsights(e.priceTable, { minN: 30, limit: 10 });
    const ex = e.exploreStats(), arms = Object.entries(ex.byArm).map(([k, v]) => ({ k, ...v, roi: v.cost ? v.pnl / v.cost : NaN })).sort((a, b) => b.pnl - a.pnl).slice(0, 12);
    const learnedCard = card('What it has learned about Kalshi prices', h('div', { class: 'stack' },
      h('p', { class: 'muted' }, e.priceTable?.n ? `Trained on ${e.priceTable.n} settled markets (${e.priceTable.val?.ok ? 'it beats the raw market price out of sample, so it may place real bets' : 'not yet proven out of sample, so it only places tiny starter bets'}). Each row says how often YES really happened compared with the price. A positive gap means the market under-priced it.` : 'Nothing yet — Quick Learn builds this from recently settled markets.'),
      table('insights', [
        { k: 'scope', label: 'Where', r: (r) => h('b', null, r.scope) }, { k: 'band', label: 'Price' },
        { k: 'n', label: 'Markets', align: 'r' },
        { k: 'price', label: 'Priced at', align: 'r', r: (r) => Math.round(r.price * 100) + '%', v: (r) => r.price },
        { k: 'win', label: 'Really happened', align: 'r', r: (r) => Math.round(r.win * 100) + '%', v: (r) => r.win },
        { k: 'shift', label: 'Gap', align: 'r', r: (r) => h('b', { class: r.shift >= 0 ? 'pos' : 'neg' }, (r.shift >= 0 ? '+' : '') + (r.shift * 100).toFixed(1) + '¢'), v: (r) => r.shift },
        { k: 'z', label: 'Confidence', align: 'r', r: (r) => (Math.abs(r.z) >= 3 ? 'strong' : Math.abs(r.z) >= 2 ? 'likely' : 'weak'), v: (r) => Math.abs(r.z) },
      ], ins, { empty: 'Appears after the first Quick Learn.' })), { sub: 'Updated by every Quick Learn and by every market the bot priced that then settles.' });
    const armsCard = card('Which bets are earning (small exploration bets)', h('div', { class: 'stack' },
      h('p', { class: 'muted' }, 'The bot places tiny bets in many narrow groups (strategy · category · side), keeps the ones that earn money and bets a little more on them, and drops the ones that lose. This is how it gets better with use.'),
      table('arms', [
        { k: 'k', label: 'Group', r: (r) => h('b', null, r.k.split('|').filter(Boolean).join(' · ')) },
        { k: 'n', label: 'Finished', align: 'r' },
        { k: 'cost', label: 'Risked', align: 'r', r: (r) => '$' + r.cost.toFixed(2), v: (r) => r.cost },
        { k: 'pnl', label: 'Profit / loss', align: 'r', r: (r) => h('b', { class: r.pnl >= 0 ? 'pos' : 'neg' }, (r.pnl >= 0 ? '+$' : '−$') + Math.abs(r.pnl).toFixed(2)), v: (r) => r.pnl },
        { k: 'roi', label: 'Return', align: 'r', r: (r) => (isNum(r.roi) ? (r.roi * 100).toFixed(0) + '%' : '—'), v: (r) => r.roi },
        { k: 'st', label: 'Status', r: (r) => (r.n < 8 ? pill('testing', '') : r.roi < -0.25 ? pill('dropped', 'neg') : r.roi > 0.03 ? pill('growing', 'pos') : pill('holding', 'warn')) },
      ], arms, { empty: 'No finished exploration bets yet. They start once the bot finds markets that look mispriced after fees.' })));
    root.replaceChildren(
      autopilotCard(A, { compact: true }),
      doctorCard(A),
      learnedCard, armsCard,
      card('Is the bot learning?', h('div', { class: 'stack' },
        h('p', { class: 'muted' }, 'Every price the bot computes is logged as a prediction. When the market settles, the prediction is scored against what the market itself said at that moment. A strategy earns full-size real bets only after enough settled questions show it beats the market price. Quick Learn speeds this up by replaying the models on Kalshi\'s recently settled markets, using only data that existed before each market closed.'),
        h('div', { class: 'kpis' },
          kpi('Predictions logged', String(totalLogged), `${rows.reduce((a, r) => a + r.replay, 0)} of them replayed from history`),
          kpi('Settled & scored', String(totalSettled), `${pend} waiting for their market to settle`, totalSettled ? 'pos' : ''),
          kpi('Strategies cleared', `${passed} / ${rows.length}`, 'for full-size real bets', passed ? 'pos' : ''),
          kpi('Last settlement check', res?.ts ? when(res.ts) : '—', res ? `${res.settled} settled · ${res.waiting} still open` : 'runs every 3 minutes while the bot is on')),
        h('div', { class: 'rowx wrap' }, qlBtn, s.learn?.quickLearn === false ? pill('Quick Learn is off in Settings → Learning', 'warn') : null), prog, lastLine, stageLine,
        e.tune?.ts ? h('p', { class: 'muted' }, e.tune.applied ? `Auto-tune (${when(e.tune.ts)}): minimum edge set to ${(e.tune.minEdge * 100).toFixed(0)}¢ after the held-out half of history confirmed it.` : `Auto-tune (${when(e.tune.ts)}): kept the current settings — ${e.tune.why}.`) : null)),
      card('Progress by strategy', table('learnfam', [
        { k: 'f', label: 'Strategy', r: (r) => h('b', null, FAMILY_LABEL[r.f] || r.f) },
        { k: 'live', label: 'Logged', align: 'r', r: (r) => String(r.live + r.replay), v: (r) => r.live + r.replay },
        { k: 'pending', label: 'Waiting', align: 'r' },
        { k: 'events', label: `Settled events (need ${need})`, r: (r) => h('div', { style: { minWidth: '130px' } }, h('div', { class: 'trustbar' }, h('i', { style: { width: Math.round(r.pct * 100) + '%' } })), h('small', { class: 'muted' }, `${r.events} · ${r.settled} live + ${r.settledReplay} replayed`)), v: (r) => r.events },
        { k: 'pass', label: 'Real money', r: (r) => (r.pass ? pill('full size', 'pos') : h('div', null, pill(s.edge?.probationLive ? 'learning bets' : 'paper', 'warn'), r.why ? h('div', { class: 't2' }, r.why) : null)) },
      ], rows, { empty: 'Start the bot — strategies appear here after the first scan.' }), { sub: '"Learning bets" = small real bets (Settings → Learning) while a strategy proves itself.' }),
      card('Where markets drop out (last full scan)', table('funnel', [
        { k: 'f', label: 'Strategy', r: (r) => FAMILY_LABEL[r.f] || r.f },
        { k: 'seen', label: 'Seen', align: 'r' }, { k: 'priced', label: 'Priced', align: 'r' },
        { k: 'noForecast', label: 'No data', align: 'r' }, { k: 'errors', label: 'Errors', align: 'r' }, { k: 'ready', label: 'Ready', align: 'r' },
        { k: 'lastError', label: 'Last problem', r: (r) => (r.lastError ? h('small', { class: 'muted' }, r.lastError) : '—') },
      ], rows.filter((r) => r.seen), { empty: 'Shown after the next full scan.' }), { sub: '"No data" = the strategy had no trustworthy source for that market, so it stays silent instead of guessing.' + (st.scan?.priority?.series ? ` Temperature, rain, snow, crypto, index and game series are fetched by name every scan: ${st.scan.priority.series} series asked for, ${st.scan.priority.added} markets the general sweep had missed${st.scan.priority.errors ? `, ${st.scan.priority.errors} request(s) failed (${st.scan.priority.lastError})` : ''}.` : '') }),
      totalLogged ? null : note('Nothing logged yet. Press Start on Home: the first full scan logs predictions, and Quick Learn fills the scorecards from settled history within a few minutes.'),
    );
  };
  render();
  return { el: root, update: render };
}
