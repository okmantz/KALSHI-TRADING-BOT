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
  const render = () => {
    const e = A.engine, st = e.getState(), health = st.health || {}, s = e.s;
    const live = FEEDS.map((f) => ({ ...f, h: health[f.key] }));
    const okN = live.filter((f) => f.h?.ok).length, badN = live.filter((f) => f.h && !f.h.ok).length;
    const top = e.cands.filter((c) => c.status !== 'no-edge').slice(0, 6);
    const odds = h('input', { type: 'text', value: s.sports.oddsApiKey || '', placeholder: 'Paste a free key from the-odds-api.com (optional)', autocomplete: 'off', spellcheck: 'false', onChange: (ev) => { s.sports.oddsApiKey = ev.target.value.trim(); A.save(); e.applySettings(); toast(s.sports.oddsApiKey ? 'Odds key saved — sports now use sportsbook consensus' : 'Odds key removed'); } });
    root.replaceChildren(
      card(null, h('div', { class: 'stack' },
        h('span', { class: 'eyebrow' }, 'Data & sources'),
        h('h2', { class: 'lux' }, 'Every prediction is traceable'),
        h('p', { class: 'muted' }, 'The bot never invents a number. Each prediction is built from the public feeds below — open any link to check the raw data yourself. Tap a market anywhere in the app to see exactly which feeds shaped its price.'),
        h('div', { class: 'kpis' }, kpi('Feeds working', String(okN), `of ${FEEDS.length} catalogued`, okN ? 'pos' : ''), kpi('Feeds failing', String(badN), badN ? 'will be skipped' : 'none', badN ? 'neg' : ''), kpi('Markets priced', String(e.cands.length), `${e.cands.filter((c) => c.status === 'ready').length} ready`))), { cls: 'hero' }),
      card('Live feeds', h('div', { class: 'feedgrid' }, live.map((f) => h('a', { class: 'feed', href: f.url, target: '_blank', rel: 'noopener' },
        h('div', { class: 'rowx' }, h('span', { class: 'sdot ' + (f.h ? (f.h.ok ? 'ok' : 'bad') : 'na') }), h('b', null, f.name), h('span', { class: 'sp' }), pill(f.cost, f.cost === 'Free' ? '' : 'acc')),
        h('small', { class: 'muted' }, f.feeds), h('p', null, f.detail),
        h('div', { class: 'feedstat' }, f.h ? (f.h.ok ? `Last success ${ago(f.h.ts)} · ${f.h.ms} ms` : `Failing: ${String(f.h.err).slice(0, 90)}`) : 'Not called yet — start the engine'))))),
        { sub: 'Green = answered recently · red = failing (the bot skips markets it cannot price) · grey = not used yet.' }),
      card('Sharper sports lines (optional)', h('div', { class: 'stack' }, h('p', { class: 'muted' }, 'With a free The Odds API key the bot averages many sportsbooks (bookmaker margin removed) as the pre-game probability. Without it, sports use ESPN scores and the market price only.'), odds)),
      card('Right now: the best-supported predictions', top.length ? h('div', { class: 'stack' }, top.map((c) => h('details', { class: 'help predsrc' }, h('summary', null, h('b', null, c.title || c.ticker), h('span', { class: 'sp' }), pill(c.family), pill(`${(c.pSide * 100).toFixed(0)}% ${c.side.toUpperCase()}`, c.status === 'ready' ? 'pos' : '')), h('div', { class: 'inner' }, sourceList(c, health))))) : h('p', { class: 'muted' }, e.running ? 'Scanning… predictions appear here.' : 'Press Start to price markets.')),
      card('How each number is made', h('div', { class: 'stack' }, [
        ['Weather', 'Roughly 100 forecast-model runs (GFS, ECMWF, ICON) for the exact day. The share landing in each bracket is the probability, shifted by that city\'s measured forecast bias (learned by comparing past forecasts with what Kalshi actually settled), and locked in by temperatures the station has already recorded today. Markets whose rules name a different weather station are skipped.'],
        ['Rain', 'The share of those model runs whose rainfall total reaches the market\'s threshold, widened because raw rain forecasts are over-confident.'],
        ['Crypto', 'Spot price from Coinbase (Kraken as backup) plus realised volatility from recent candles, blended with the options market\'s expected volatility (Deribit DVOL), with fat-tailed returns.'],
        ['Sports', 'Live score, period and clock from ESPN converted to a win probability; pre-game, the average of sportsbook prices with the margin removed when an Odds API key is set.'],
        ['All of them', 'Then shrunk toward the market price, reduced by a safety margin, and trusted only as far as the model has beaten the market on settled results.'],
      ].map(([t, x]) => h('div', { class: 'howrow' }, h('b', null, t), h('p', null, x)))));
  };
  render();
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
export function guidePage(A) {
  const root = h('div', { class: 'guide' });
  const search = h('input', { type: 'search', placeholder: 'Search the guide…', onInput: () => paint() });
  const nav = h('nav', { class: 'setnav guidenav' });
  const content = h('div', { class: 'stack' });
  const renderBlock = (b) => {
    switch (b.t) {
      case 'p': return h('p', null, rich(b.x));
      case 'ul': return h('ul', null, b.items.map((x) => h('li', null, rich(x))));
      case 'ol': return h('ol', null, b.items.map((x) => h('li', null, rich(x))));
      case 'tip': return h('div', { class: 'note good' }, icon('info', 18), h('div', null, rich(b.x)));
      case 'warn': return h('div', { class: 'note warn' }, icon('warn', 18), h('div', null, rich(b.x)));
      case 'table': return h('div', { class: 'tablewrap' }, h('table', { class: 'tbl guidetbl' }, h('thead', null, h('tr', null, b.head.map((x) => h('th', null, x)))), h('tbody', null, b.rows.map((r) => h('tr', null, r.map((c, i) => h(i ? 'td' : 'th', { scope: i ? undefined : 'row' }, rich(String(c)))))))));
      default: return null;
    }
  };
  const blockText = (b) => [b.x, ...(b.items || []), ...(b.head || []), ...(b.rows || []).flat()].filter(Boolean).join(' ').toLowerCase();
  function paint() {
    const q = search.value.trim().toLowerCase();
    const secs = MANUAL.filter((s) => !q || s.title.toLowerCase().includes(q) || s.blocks.some((b) => blockText(b).includes(q)));
    nav.replaceChildren(...secs.map((s) => h('button', { type: 'button', onClick: () => document.getElementById('g-' + s.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, s.title)));
    content.replaceChildren(...(secs.length ? secs.map((s, i) => h('section', { class: 'setsec', id: 'g-' + s.id }, card(`${i + 1}. ${s.title}`, h('div', { class: 'prose' }, s.blocks.map(renderBlock))))) : [h('p', { class: 'muted' }, 'Nothing matches. Try another word.')]));
  }
  paint();
  root.append(
    h('div', { class: 'rowx' }, h('div', { class: 'searchbox grow' }, icon('search', 18), search), btn('Download as Markdown', async () => { const { manualMarkdown } = await import('./manual.js'); const { download } = await import('./ui.js'); download('Kalshi-Quant-User-Manual.md', manualMarkdown(), 'text/markdown'); }, { ico: 'download' })),
    h('div', { class: 'setlayout' }, nav, content));
  return { el: root };
}
