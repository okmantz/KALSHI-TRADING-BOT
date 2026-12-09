// datapages.js — Sources (where every number comes from), Guide (the user manual) and the Edge Map view.
import { h, card, pill, btn, note, icon, table, toast, kpi } from './ui.js';
import { FEEDS, sourcesFor, withHealth } from './provenance.js';
import { MANUAL, slug } from './manual.js';
import { fmtDur, fmtPct, isNum } from './util.js';

const ago = (ts) => (ts ? fmtDur(Date.now() - ts) + ' ago' : 'not yet');
const FAMS = [['weather', 'Weather'], ['rain', 'Rain'], ['crypto', 'Crypto'], ['finance', 'Indices & commodities'], ['sports', 'Sports'], ['calibration', 'Calibration']];

/** inline **bold** and `code` → DOM */
export function rich(text) {
  const out = []; const re = /(\*\*[^*]+\*\*|`[^`]+`)/g; let last = 0, m;
  while ((m = re.exec(text))) { if (m.index > last) out.push(text.slice(last, m.index)); const tok = m[0]; out.push(tok.startsWith('**') ? h('b', null, tok.slice(2, -2)) : h('code', null, tok.slice(1, -1))); last = m.index + tok.length; }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** compact "where did this come from" list for a candidate (used in the market sheet) */
export function sourceList(c, health = {}) {
  const list = withHealth(sourcesFor(c), health);
  return h('div', { class: 'srclist' }, list.map((s) => h('a', { class: 'src' + (s.used ? '' : ' unused'), href: s.url, target: s.url.startsWith('#') ? '_self' : '_blank', rel: 'noopener' },
    h('span', { class: 'sdot ' + (s.health ? (s.health.ok ? 'ok' : 'bad') : 'na') }),
    h('div', null, h('b', null, s.name), h('small', null, `${s.role} · ${s.used ? 'used for this prediction' : 'not used here'}`), h('p', null, s.detail)),
    s.url.startsWith('#') ? null : icon('external', 14))));
}

// ------------------------------------------------------------------ Sources page
export function sourcesPage(A) {
  const root = h('div', { class: 'stack' });
  let busy = false;
  const checkAll = async (force) => {
    if (busy || !A.engine.probeSources) return;
    busy = true; render();
    try { await A.engine.probeSources({ force }); } catch (err) { console.warn('probe', err); }
    busy = false; if (root.isConnected) render();
  };
  const render = () => {
    const e = A.engine, st = e.getState(), health = st.health || {}, s = e.s;
    const live = FEEDS.map((f) => ({ ...f, h: health[f.key] }));
    const okN = live.filter((f) => f.h?.ok).length, badN = live.filter((f) => f.h && !f.h.ok && !f.h.na).length;
    const dot = (x) => (x?.ok && x.stale ? 'na' : x?.ok ? 'ok' : x && !x.na ? 'bad' : 'na');
    const stat = (f) => {
      if (f.h?.ok && f.h.stale) return `Source down: using its last good answer from ${ago(Date.now() - (f.h.ageMs || 0))} (${String(f.h.err || '').slice(0, 60)})`;
      if (f.h?.ok) return `Working · last answer ${ago(f.h.ts)}${isNum(f.h.ms) ? ` · ${f.h.ms} ms` : ''}`;
      if (f.h?.na) return `Not available here: ${String(f.h.err).slice(0, 120)}`;
      if (f.h) return `Failing: ${String(f.h.err).slice(0, 120)}`;
      if (f.needsKey) return 'Optional: needs your own free key';
      if (f.onDemand) return 'Used only when a market needs it';
      return busy ? 'Checking now…' : 'Not checked yet';
    };
    const top = e.cands.filter((c) => c.status !== 'no-edge').slice(0, 6);
    const odds = h('input', { type: 'text', value: s.sports.oddsApiKey || '', placeholder: 'Paste a free key from the-odds-api.com (optional)', autocomplete: 'off', spellcheck: 'false', onChange: (ev) => { s.sports.oddsApiKey = ev.target.value.trim(); A.save(); e.applySettings(); toast(s.sports.oddsApiKey ? 'Odds key saved — sports now use sportsbook consensus' : 'Odds key removed'); } });
    root.replaceChildren(
      card(null, h('div', { class: 'stack' },
        h('span', { class: 'eyebrow' }, 'Data & sources'),
        h('h2', { class: 'lux' }, 'Every prediction is traceable'),
        h('p', { class: 'muted' }, 'The bot never invents a number. Each prediction is built from the public feeds below — open any link to check the raw data yourself. Tap a market anywhere in the app to see exactly which feeds shaped its price.'),
        h('div', { class: 'kpis' }, kpi('Feeds working', String(okN), `of ${FEEDS.length} catalogued`, okN ? 'pos' : ''), kpi('Feeds failing', String(badN), badN ? 'will be skipped' : 'none', badN ? 'neg' : ''), kpi('Markets priced', String(e.cands.length), `${e.cands.filter((c) => c.status === 'ready').length} ready`))), { cls: 'hero' }),
      card('Live feeds', h('div', { class: 'feedgrid' }, live.map((f) => h('a', { class: 'feed', href: f.url, target: '_blank', rel: 'noopener' },
        h('div', { class: 'rowx' }, h('span', { class: 'sdot ' + dot(f.h) }), h('b', null, f.name), h('span', { class: 'sp' }), pill(f.cost, f.cost === 'Free' ? '' : 'acc')),
        h('small', { class: 'muted' }, f.feeds), h('p', null, f.detail),
        h('div', { class: 'feedstat' }, stat(f))))),
        { sub: 'Green = answering · red = failing (the bot skips markets it cannot price) · grey = not needed or not available on this device.', actions: btn(busy ? 'Checking…' : 'Check all now', () => checkAll(true), { kind: 'sm', ico: 'refresh', disabled: busy }) }),
      card('Sharper sports lines (optional)', h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'With a free The Odds API key the bot averages many sportsbooks (bookmaker margin removed) as the pre-game probability. Without it, sports use ESPN scores and the market price only.'), odds)),
      card('Right now: the best-supported predictions', top.length ? h('div', { class: 'stack' }, top.map((c) => h('details', { class: 'help predsrc' }, h('summary', null, h('b', null, c.title || c.ticker), h('span', { class: 'sp' }), pill(c.family), pill(`${(c.pSide * 100).toFixed(0)}% ${c.side.toUpperCase()}`, c.status === 'ready' ? 'pos' : '')), h('div', { class: 'inner' }, sourceList(c, health))))) : h('p', { class: 'muted' }, e.running ? 'Scanning… predictions appear here.' : 'Press Start to price markets.')),
      card('How each number is made', h('div', { class: 'stack' }, [
        ['Weather', 'Roughly 100 forecast-model runs (GFS, ECMWF, ICON, AIFS) plus NBM, HRRR, GEM, UK Met Office and NWS for the exact day, each weighted by how close it has come to the settled temperature at this lead time. The share landing in each bracket is the probability, shifted by that city\'s measured forecast bias (learned by comparing past forecasts with what Kalshi actually settled), and locked in by temperatures the station has already recorded today. Markets whose rules name a different weather station are skipped.'],
        ['Rain', 'The share of those model runs whose rainfall total reaches the market\'s threshold, widened because raw rain forecasts are over-confident.'],
        ['Crypto', 'Spot price from Coinbase (Kraken as backup) plus realised volatility from recent candles, blended with the options market\'s expected volatility (Deribit DVOL), with fat-tailed returns.'],
        ['Sports', 'Live score, period and clock from ESPN converted to a win probability; pre-game, the average of sportsbook prices with the margin removed when an Odds API key is set.'],
        ['All of them', 'Then shrunk toward the market price, reduced by a safety margin, and trusted only as far as the model has beaten the market on settled results.'],
      ].map(([t, x]) => h('div', { class: 'howrow' }, h('b', null, t), h('p', null, x))))));
  };
  render();
  setTimeout(() => checkAll(false), 50);
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Edge Map (Strategies tab)
const STATUS = { probation: ['On probation', 'warn'], developing: ['Developing', 'acc'], proven: ['Proven', 'pos'], blocked: ['Blocked', 'neg'], 'stood-down': ['Stood down', 'neg'], off: ['Not scaled', ''] };
/** second level of the Edge Map: each city / coin / league / index scored on its own settled predictions */
function subNicheCard(learnedSub) {
  const rows = Object.entries(learnedSub).map(([key, v]) => ({ key, fam: key.split('|')[0], sub: key.split('|')[1], n: v.n, k: v.k })).filter((r) => r.n >= 5).sort((a, b) => b.k - a.k);
  if (!rows.length) return card('Where it is actually right', h('p', { class: 'muted' }, 'Once cities, coins, leagues and indices have settled predictions, each is scored on its own here. Ones that beat the market get more size; ones that do not are cut to zero.'));
  const tone = (r) => (r.n < 15 ? ['Learning', ''] : r.k >= 0.5 ? ['Strong', 'pos'] : r.k < 0.12 && r.n >= 25 ? ['Blocked', 'neg'] : ['Weak', 'warn']);
  return card('Where it is actually right', h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'Each city, coin, league and index is judged on its own settled predictions (trust = how much of its disagreement with the market has been right).'),
    table('subniche', [{ k: 'sub', label: 'Niche', r: (x) => h('span', null, famPillSimple(x.fam), ' ', x.sub) }, { k: 'n', label: 'Settled', align: 'r' }, { k: 'k', label: 'Trust', align: 'r', r: (x) => fmtPct(x.k, 0) }, { k: 's', label: 'Status', r: (x) => pill(...tone(x)) }], rows)));
}
const famPillSimple = (f) => h('small', { class: 'muted' }, (FAMS.find((x) => x[0] === f) || [0, f])[1]);

export function edgeMapView(A) {
  const root = h('div', { class: 'stack' });
  const render = () => {
    const e = A.engine, map = e.getState().niche || {};
    const rows = Object.values(map);
    root.replaceChildren(
      note('The Edge Map decides how big each strategy may bet, from evidence alone. New strategies start small. Size grows only after they beat the market price over enough settled predictions — and drops to zero if they do not.'),
      h('div', { class: 'edgegrid' }, rows.length ? rows.map((r) => {
        const [lab, tone] = STATUS[r.status] || [r.status, ''];
        return h('div', { class: 'edgecard ' + r.status },
          h('div', { class: 'rowx' }, h('b', null, (FAMS.find((f) => f[0] === r.family) || [0, r.family])[1]), h('span', { class: 'sp' }), pill(lab, tone)),
          h('div', { class: 'mult' }, h('span', null, 'Bet size'), h('b', null, `${Math.round((r.effMult ?? r.mult) * 100)}%`), h('small', null, 'of normal')),
          h('div', { class: 'trustbar' }, h('i', { style: { width: Math.min(100, Math.round((r.effMult ?? r.mult) * 80)) + '%' } })),
          h('p', { class: 'hint' }, r.why),
          h('div', { class: 'kv' }, h('span', null, 'Settled predictions'), h('b', null, String(r.n)), h('span', null, 'Trust vs market'), h('b', null, isNum(r.k) ? fmtPct(r.k, 0) : '—'), h('span', null, 'Brier skill'), h('b', null, isNum(r.skill) ? fmtPct(r.skill, 1) : '—'), r.paper ? [h('span', null, 'Paper trades'), h('b', null, `${r.paper.n} · ROI ${fmtPct(r.paper.roi, 1)}`)] : null, r.realism ? [h('span', null, 'Edge that showed up'), h('b', null, `${Math.round(r.realism.rho * 100)}% (${r.realism.n} trades)`)] : null));
      }) : [h('p', { class: 'muted' }, 'Start the engine to build the map.')]),
      subNicheCard(e.getState().learnedSub || {}));
  };
  render();
  return { el: root, update: render };
}

// ------------------------------------------------------------------ Guide page
const GUIDE_META = {
  what: ['info', 'A robot helper that looks for prices on Kalshi that seem wrong.'],
  quick: ['play', 'The fastest way from zero to watching it work.'],
  account: ['user', 'Your email and password keep everything locked on your device.'],
  connect: ['key', 'Link your Kalshi account with a key — step by step.'],
  app: ['download', 'Trade live from your Android phone.'],
  desktop: ['swap', 'Run it on your computer and watch it from your phone.'],
  fix: ['refresh', 'Every error comes with a "How to fix" button.'],
  styles: ['sliders', 'Safe, Balanced or Active: how bold it is.'],
  turbo: ['bolt', 'How small accounts can still place bets.'],
  selfcheck: ['check', 'The bot tests itself before you trust it.'],
  markets: ['markets', 'Weather, crypto, sports, elections, economics and more.'],
  decide: ['cpu', 'How a guess becomes a bet (or not).'],
  learning: ['chart', 'It checks its guesses and gets better — fast.'],
  accuracy: ['shield', 'How it keeps its numbers honest.'],
  research: ['chart', 'The scorecards that show if it is actually good.'],
  live: ['bolt', 'Real money, with safety belts on.'],
  always: ['refresh', 'Keep it trading while you sleep.'],
  screens: ['layers', 'What every screen shows.'],
  trouble: ['warn', 'Quick answers when something looks wrong.'],
  glossary: ['book', 'Words like "edge" and "Kelly" in plain English.'],
  honest: ['shield', 'What it cannot do — read this one.'],
};
const GUIDE_GROUPS = [
  ['Start here', ['what', 'quick', 'account', 'connect']],
  ['How it makes decisions', ['markets', 'decide', 'learning', 'styles', 'turbo']],
  ['Phone & computer', ['desktop', 'app', 'always']],
  ['Trust & safety', ['live', 'accuracy', 'selfcheck', 'research', 'honest']],
  ['Help', ['fix', 'trouble', 'screens', 'glossary']],
];
const GUIDE_STEPS = [
  ['key', 'Connect', 'Link your Kalshi account (or try the demo first — no account needed).'],
  ['chart', 'It learns', 'It replays recently settled markets and scores every guess. Minutes, not weeks.'],
  ['bolt', 'It trades', 'Small learning bets first. Bigger bets only after it beats the market.'],
  ['eye', 'You watch', 'Every trade, outcome and dollar — on your computer or your phone.'],
];

export function guidePage(A) {
  const root = h('div', { class: 'guide' });
  const byId = Object.fromEntries(MANUAL.map((s) => [s.id, s]));
  const order = GUIDE_GROUPS.flatMap((g) => g[1]).filter((id) => byId[id]).concat(MANUAL.map((s) => s.id).filter((id) => !GUIDE_GROUPS.some((g) => g[1].includes(id))));
  const search = h('input', { type: 'search', placeholder: 'Ask the guide… (try “learning”, “phone”, “fees”)', onInput: () => paint() });
  const content = h('div', { class: 'stack' });
  let cur = A.tab.guide || null;
  const renderBlock = (b) => {
    switch (b.t) {
      case 'p': return h('p', null, rich(b.x));
      case 'ul': return h('ul', null, b.items.map((x) => h('li', null, rich(x))));
      case 'ol': return h('ol', { class: 'gsteps' }, b.items.map((x) => h('li', null, rich(x))));
      case 'tip': return h('div', { class: 'note good' }, icon('info', 18), h('div', null, rich(b.x)));
      case 'warn': return h('div', { class: 'note warn' }, icon('warn', 18), h('div', null, rich(b.x)));
      case 'table': return h('div', { class: 'tablewrap' }, h('table', { class: 'tbl guidetbl' }, h('thead', null, h('tr', null, b.head.map((x) => h('th', null, x)))), h('tbody', null, b.rows.map((r) => h('tr', null, r.map((c, i) => h(i ? 'td' : 'th', { scope: i ? undefined : 'row' }, rich(String(c)))))))));
      default: return null;
    }
  };
  const blockText = (b) => [b.x, ...(b.items || []), ...(b.head || []), ...(b.rows || []).flat()].filter(Boolean).join(' ').toLowerCase();
  const open = (id) => { cur = id; A.tab.guide = id; search.value = ''; paint(); window.scrollTo?.({ top: 0, behavior: 'smooth' }); };
  const topicCard = (id) => { const s = byId[id], m = GUIDE_META[id] || ['book', '']; return h('button', { type: 'button', class: 'gtopic', onClick: () => open(id) }, h('span', { class: 'ic' }, icon(m[0], 20)), h('b', null, s.title), h('small', null, m[1])); };
  function home() {
    return [
      h('section', { class: 'ghero' },
        h('span', { class: 'eyebrow' }, 'Guide'),
        h('h1', null, 'How Kalshi Quant works'),
        h('p', null, 'Four steps. No jargon. Tap any topic below to read more.'),
        h('div', null, btn('Take the 60-second tour', () => A.tour?.(), { kind: 'primary', ico: 'play' })),
        h('ol', { class: 'gpath' }, GUIDE_STEPS.map(([ic, t, x], i) => h('li', null, h('span', { class: 'n' }, String(i + 1)), h('span', { class: 'ic' }, icon(ic, 22)), h('b', null, t), h('small', null, x))))),
      h('div', { class: 'note warn' }, icon('warn', 18), h('div', null, 'Trading can lose money. The bot never promises a profit — it shows you its real track record so you can decide.')),
      ...GUIDE_GROUPS.map(([g, ids]) => h('section', { class: 'ggroup' }, h('h2', null, g), h('div', { class: 'gtopics' }, ids.filter((id) => byId[id]).map(topicCard)))),
    ];
  }
  function reader(id) {
    const s = byId[id], i = order.indexOf(id), prev = order[i - 1], next = order[i + 1], m = GUIDE_META[id] || ['book', ''];
    return [
      h('div', { class: 'rowx' }, btn('All topics', () => { cur = null; A.tab.guide = null; paint(); }, { kind: 'sm ghost', ico: 'arrow' })),
      h('article', { class: 'garticle' },
        h('div', { class: 'sethead' }, h('span', { class: 'ic' }, icon(m[0], 22)), h('div', null, h('h2', null, s.title), m[1] ? h('p', null, m[1]) : null)),
        h('div', { class: 'prose' }, s.blocks.map(renderBlock))),
      h('div', { class: 'gnext' },
        prev ? h('button', { type: 'button', onClick: () => open(prev) }, h('small', null, '← Previous'), h('b', null, byId[prev].title)) : h('span'),
        next ? h('button', { type: 'button', class: 'r', onClick: () => open(next) }, h('small', null, 'Next →'), h('b', null, byId[next].title)) : h('span')),
    ];
  }
  function paint() {
    const q = search.value.trim().toLowerCase();
    if (q) {
      const hits = order.map((id) => byId[id]).filter((s) => s.title.toLowerCase().includes(q) || (GUIDE_META[s.id]?.[1] || '').toLowerCase().includes(q) || s.blocks.some((b) => blockText(b).includes(q)));
      content.replaceChildren(hits.length ? h('div', { class: 'gtopics' }, hits.map((s) => topicCard(s.id))) : h('p', { class: 'muted' }, 'Nothing matches. Try another word, or ask the coach.'));
      return;
    }
    content.replaceChildren(...(cur && byId[cur] ? reader(cur) : home()));
  }
  paint();
  root.append(
    h('div', { class: 'rowx' }, h('div', { class: 'searchbox grow' }, icon('search', 18), search), btn('Download', async () => { const { manualMarkdown } = await import('./manual.js'); const { download } = await import('./ui.js'); download('Kalshi-Quant-User-Manual.md', manualMarkdown(), 'text/markdown'); }, { ico: 'download', kind: 'sm', title: 'Download the whole guide as a Markdown file' })),
    content);
  return { el: root };
}
