// ui.js — dependency-free DOM helpers, responsive tables and SVG charts.
// All colour/spacing lives in css/style.css; this file only builds elements.

import { fmtUsd, isNum } from './util.js';

// DOM append/replaceChildren stringify null/false as text — make them skip empty children everywhere (incl. older views).
if (typeof Element !== 'undefined' && !Element.prototype.__kqePatched) {
  for (const m of ['replaceChildren', 'append', 'prepend']) {
    const orig = Element.prototype[m];
    Element.prototype[m] = function (...k) { return orig.apply(this, k.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false)); };
  }
  Element.prototype.__kqePatched = true;
}

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else if (k === 'disabled') el.disabled = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  const add = (k) => {
    if (k === null || k === undefined || k === false) return;
    if (Array.isArray(k)) k.forEach(add);
    else el.append(k.nodeType ? k : document.createTextNode(String(k)));
  };
  kids.forEach(add);
  return el;
}
export const svgEl = (tag, attrs = {}) => {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

// ---------------------------------------------------------------- icons (24px stroke set)
const ICONS = {
  home: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/><path d="M10 19.5v-5h4v5"/>',
  markets: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/><path d="M8.5 12.5 10.5 10l1.5 1.5 2-2.5"/>',
  trade: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
  portfolio: '<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H19v14H6.5A2.5 2.5 0 0 1 4 16.5z"/><path d="M4 8.5h15"/><circle cx="15.5" cy="13" r="1.1"/>',
  strategies: '<path d="M9.5 3.5h5"/><path d="M10.5 3.5v5.2L5.2 17.6A2 2 0 0 0 6.9 20.5h10.2a2 2 0 0 0 1.7-2.9l-5.3-8.9V3.5"/><path d="M8.5 14.5h7"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 14.5a1.6 1.6 0 0 0 .3 1.8l.1.1a1.9 1.9 0 1 1-2.7 2.7l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5v.2a1.9 1.9 0 1 1-3.8 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a1.9 1.9 0 1 1-2.7-2.7l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1h-.2a1.9 1.9 0 1 1 0-3.8h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a1.9 1.9 0 1 1 2.7-2.7l.1.1a1.6 1.6 0 0 0 1.8.3h0a1.6 1.6 0 0 0 1-1.5v-.2a1.9 1.9 0 1 1 3.8 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a1.9 1.9 0 1 1 2.7 2.7l-.1.1a1.6 1.6 0 0 0-.3 1.8v0a1.6 1.6 0 0 0 1.5 1h.2a1.9 1.9 0 1 1 0 3.8h-.1a1.6 1.6 0 0 0-1.5 1z"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>', stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', x: '<path d="M6 6l12 12M18 6 6 18"/>', info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.6" r=".6" fill="currentColor"/>',
  warn: '<path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 10v4.5"/><circle cx="12" cy="17" r=".6" fill="currentColor"/>', shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3 8 7.5 9.5 4.5-1.5 7.5-5 7.5-9.5V6z"/><path d="m8.8 12 2.4 2.4 4-4.4"/>',
  flask: '<path d="M9.5 3.5h5"/><path d="M10.5 3.5v5.2L5.2 17.6A2 2 0 0 0 6.9 20.5h10.2a2 2 0 0 0 1.7-2.9l-5.3-8.9V3.5"/>', key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5M16 6.5 18.5 9M14 8.5l2 2"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>', sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>', arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>', cloud: '<path d="M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 10a4 4 0 0 1-.5 8z"/>',
  coin: '<circle cx="12" cy="12" r="8.5"/><path d="M14.8 9.2c-.5-1-1.5-1.5-2.8-1.5-1.6 0-2.8.8-2.8 2 0 3 5.8 1.3 5.8 4.3 0 1.2-1.2 2-2.9 2-1.4 0-2.5-.6-3-1.6M12 6v1.7M12 16.3V18"/>',
  ball: '<circle cx="12" cy="12" r="8.5"/><path d="M3.8 10.5c3.5.6 6.5 3 8.2 6.5M20.2 13.5c-3.5-.6-6.5-3-8.2-6.5M12 3.5v17"/>', cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>', chart: '<path d="M4 20V4"/><path d="M4 20h16"/><path d="m7.5 15 3.5-4.5 3 2.5 4.5-6"/>', swap: '<path d="M7 7h12l-3-3M17 17H5l3 3"/>',
  trades: '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>', coach: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.6A8 8 0 1 1 21 12z"/><path d="M9 10.5c.3-1.2 1.4-2 2.8-2 1.6 0 2.7.9 2.7 2.2 0 1.8-2.2 1.9-2.2 3.3M12.3 16.4v.1"/>', search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>', sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.2 6.3C3.6 8 2 12 2 12s3.6 7 10 7c1.6 0 3-.4 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c.8-3.6 3.8-5.4 7.5-5.4s6.7 1.8 7.5 5.4"/>',
  book: '<path d="M5 4.5h10a3 3 0 0 1 3 3V20H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h10"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  logout: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  download: '<path d="M12 4v11M7.5 11 12 15.5 16.5 11M5 20h14"/>', upload: '<path d="M12 16V5M7.5 9 12 4.5 16.5 9M5 20h14"/>', refresh: '<path d="M20 11a8 8 0 0 0-14.5-4M4 4v4h4M4 13a8 8 0 0 0 14.5 4M20 20v-4h-4"/>', bolt: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
};
export const icon = (name, size = 20) => h('span', { html: `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`, style: { display: 'inline-flex' } }).firstChild;

export const cls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
export const signed = (x, f = (v) => v.toFixed(2)) => (isNum(x) ? (x > 0 ? '+' : '') + f(x) : '—');
export const money = (x) => (isNum(x) ? (x > 0 ? '+' : '') + fmtUsd(x) : '—');

// ---------------------------------------------------------------- building blocks
export function card(title, body, { actions, cls: c = '', sub } = {}) {
  return h('section', { class: 'card ' + c },
    title ? h('header', null, h('div', null, h('h3', null, title), sub ? h('p', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'actions' }, actions) : null) : null,
    h('div', { class: 'body' }, body));
}
export const kpi = (label, value, sub, tone) => h('div', { class: 'kpi' }, h('span', { class: 'lbl' }, label), h('b', { class: tone || '' }, value), sub ? h('small', null, sub) : null);
export const pill = (text, tone = '') => h('span', { class: 'pill ' + tone }, text);
export const btn = (label, onClick, { kind = '', disabled = false, title, ico } = {}) => h('button', { class: 'btn ' + kind, onClick, disabled, title, type: 'button' }, ico ? icon(ico, 18) : null, label);
export const note = (text, tone = '') => h('div', { class: 'note ' + tone }, icon(tone === 'good' ? 'check' : tone === 'bad' ? 'warn' : tone === 'warn' ? 'warn' : 'info', 18), h('div', null, text));
export const help = (summary, ...body) => h('details', { class: 'help' }, h('summary', null, icon('info', 16), summary), h('div', { class: 'inner' }, body));
export const empty = (title, text, action, ico = 'info') => h('div', { class: 'empty' }, icon(ico, 34), h('b', null, title), text ? h('p', null, text) : null, action || null);
export const field = (label, input, hint) => h('label', { class: 'f' }, label, input, hint ? h('small', null, hint) : null);
export function toggle(checked, onChange, label) {
  const sw = h('span', { class: 'switch' }, h('input', { type: 'checkbox', checked, onChange: (e) => onChange(e.target.checked) }), h('i'));
  return label ? h('label', { class: 'f row' }, sw, label) : sw;
}
/** segmented control: options = [[value, label, icon?]] */
export function segmented(options, value, onChange, { full = false } = {}) {
  const box = h('div', { class: 'seg' + (full ? ' full' : ''), role: 'tablist' });
  const paint = (v) => box.replaceChildren(...options.map(([val, label, ic]) => h('button', { type: 'button', class: val === v ? 'on' : '', onClick: () => { paint(val); onChange(val); } }, ic ? icon(ic, 17) : null, label)));
  paint(value);
  return box;
}
/** tab strip + body. items: [{id,label,render:()=>({el,update?})}]. Returns {el, update, show}. */
export function tabbed(items, activeId, onChange) {
  let cur = null, curId = null;
  const body = h('div', { class: 'stack' });
  const strip = h('div', { class: 'tabs', role: 'tablist' });
  const show = (id) => {
    const it = items.find((x) => x.id === id) || items[0];
    curId = it.id; cur = it.render();
    body.replaceChildren(cur.el);
    strip.replaceChildren(...items.map((x) => h('button', { type: 'button', class: x.id === curId ? 'on' : '', onClick: () => { show(x.id); onChange?.(x.id); } }, x.label)));
  };
  show(activeId);
  return { el: h('div', { class: 'stack' }, strip, body), update: () => cur?.update?.(), show, get id() { return curId; } };
}

const sortState = new Map();
/** cols: [{k,label,r:(row)=>node|string,v:(row)=>sortValue,align,wide,hideLabel}] — stacks into cards on phones */
export function table(id, cols, rows, { empty: emptyText = 'Nothing yet.', onRow, limit = 200, defaultSort } = {}) {
  const wrap = h('div', { class: 'tblwrap' });
  const paint = () => {
    const st = sortState.get(id) || defaultSort || null;
    let data = rows;
    if (st) {
      const c = cols.find((x) => x.k === st.k);
      if (c) { const f = c.v || ((r) => r[c.k]); data = [...rows].sort((a, b) => { const x = f(a), y = f(b); return ((x > y) - (x < y)) * (st.dir === 'asc' ? 1 : -1); }); }
    }
    const head = h('tr', null, cols.map((c) => h('th', {
      class: (c.align || '') + (c.v || c.sortable ? ' sortable' : ''),
      onClick: (c.v || c.sortable) ? () => { const cur = sortState.get(id) || defaultSort; sortState.set(id, { k: c.k, dir: cur && cur.k === c.k && cur.dir === 'desc' ? 'asc' : 'desc' }); paint(); } : null,
    }, c.label, st && st.k === c.k ? (st.dir === 'asc' ? ' ▲' : ' ▼') : '')));
    const body = data.slice(0, limit).map((r) => h('tr', { class: onRow ? 'clickable' : '', onClick: onRow ? () => onRow(r) : null }, cols.map((c) => h('td', { class: (c.align || '') + (c.wide ? ' wide' : '') + (c.hideLabel ? ' nolabel' : ''), 'data-label': c.label || '' }, c.r ? c.r(r) : r[c.k]))));
    wrap.replaceChildren(
      h('table', { class: 'tbl' }, h('thead', null, head), h('tbody', null, body.length ? body : h('tr', null, h('td', { colspan: cols.length, class: 'empty' }, emptyText)))),
      data.length > limit ? h('div', { class: 'more' }, `showing ${limit} of ${data.length}`) : null);
  };
  paint();
  return wrap;
}

/**
 * Short notice at the bottom. A red one ('bad') always carries a "How to fix" button (fixui.js sets toast.onFix): tapping it opens
 * the exact steps for that error. `err` is the original error when there is one (better diagnosis than the text alone).
 */
export function toast(msg, tone = '', err = null) {
  let box = document.getElementById('toasts');
  if (!box) { box = h('div', { id: 'toasts' }); document.body.append(box); }
  const fixable = tone === 'bad' && typeof toast.onFix === 'function' && (!toast.canFix || toast.canFix(err || msg)); // a plain "do this first" notice is its own fix
  const t = h('div', { class: 'toast ' + tone + (fixable ? ' fixable' : ''), role: tone === 'bad' ? 'alert' : 'status', onClick: () => { t.remove(); if (fixable) toast.onFix(err || msg); } },
    h('span', null, msg), fixable ? h('span', { class: 'fixlink' }, 'How to fix ›') : null);
  while (box.children.length >= 3) box.firstChild.remove(); // never stack a wall of notices over the page
  box.append(t);
  setTimeout(() => t.remove(), tone === 'bad' ? 12000 : 3800);
}

export function modal(title, body, actions, { wide = false } = {}) {
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); if (!document.querySelector('.overlay')) document.documentElement.classList.remove('modal-open'); };
  document.documentElement.classList.add('modal-open'); // the page behind must not scroll while a sheet is open (phones)
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const ov = h('div', { class: 'overlay', onClick: (e) => { if (e.target === ov) close(); } },
    h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true' }, h('header', null, h('h3', null, title), h('button', { class: 'x', onClick: close, 'aria-label': 'Close' }, '×')), h('div', { class: 'mbody' }, body), actions ? h('footer', null, actions(close)) : null));
  document.body.append(ov);
  document.addEventListener('keydown', onKey);
  return close;
}

// ---------------------------------------------------------------- charts (responsive: redrawn at the container's real width)
function niceRange(min, max) {
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.08;
  return [min - pad, max + pad];
}
function buildLine(series, w, H, { yFmt, xFmt, zero, area, tipFmt }) {
  const pts = series.flatMap((s) => s.data);
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${H}`, width: w, height: H, class: 'chart' });
  if (pts.length < 2) { const t = svgEl('text', { x: w / 2, y: H / 2, 'text-anchor': 'middle', class: 'axis' }); t.textContent = 'Collecting data…'; svg.append(t); return svg; }
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const [y0, y1] = niceRange(Math.min(...ys, zero ? 0 : Infinity), Math.max(...ys, zero ? 0 : -Infinity));
  const L = w < 420 ? 44 : 52, R = 10, T = 10, B = xFmt ? 22 : 8;
  const X = (x) => L + ((x - x0) / (x1 - x0 || 1)) * (w - L - R);
  const Y = (y) => T + (1 - (y - y0) / (y1 - y0 || 1)) * (H - T - B);
  for (let i = 0; i <= 4; i++) {
    const yv = y0 + ((y1 - y0) * i) / 4;
    svg.append(svgEl('line', { x1: L, x2: w - R, y1: Y(yv), y2: Y(yv), class: 'grid' }));
    const t = svgEl('text', { x: L - 7, y: Y(yv) + 4, 'text-anchor': 'end', class: 'axis' }); t.textContent = yFmt(yv); svg.append(t);
  }
  if (zero && y0 < 0 && y1 > 0) svg.append(svgEl('line', { x1: L, x2: w - R, y1: Y(0), y2: Y(0), class: 'zero' }));
  if (xFmt) for (const [x, anchor] of [[x0, 'start'], [x1, 'end']]) { const t = svgEl('text', { x: X(x), y: H - 5, 'text-anchor': anchor, class: 'axis' }); t.textContent = xFmt(x); svg.append(t); }
  series.forEach((s, i) => {
    if (s.data.length < 2) return;
    const col = s.color || 'var(--accent)';
    const d = s.data.map((p, j) => `${j ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
    if (area && i === 0) svg.append(svgEl('path', { d: `${d}L${X(s.data[s.data.length - 1][0]).toFixed(1)},${H - B}L${X(s.data[0][0]).toFixed(1)},${H - B}Z`, class: 'area', style: `fill:${col}` }));
    svg.append(svgEl('path', { d, class: 'line', style: `stroke:${col}` }));
  });
  // hover read-out on the first series
  const s0 = series[0].data, col0 = series[0].color || 'var(--accent)';
  const cross = svgEl('line', { y1: T, y2: H - B, class: 'cross', visibility: 'hidden' }), dot = svgEl('circle', { r: 4.5, class: 'tipdot', style: `stroke:${col0}`, visibility: 'hidden' });
  const hit = svgEl('rect', { x: L, y: T, width: Math.max(1, w - L - R), height: H - T - B, fill: 'transparent' });
  svg.append(cross, dot, hit);
  const onMove = (ev) => {
    const r = svg.getBoundingClientRect(), px = ((ev.clientX - r.left) / r.width) * w;
    let best = 0, bd = Infinity;
    for (let i = 0; i < s0.length; i++) { const dd = Math.abs(X(s0[i][0]) - px); if (dd < bd) { bd = dd; best = i; } }
    const [px0, py0] = s0[best], cx = X(px0), cy = Y(py0);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); dot.setAttribute('cx', cx); dot.setAttribute('cy', cy);
    cross.setAttribute('visibility', 'visible'); dot.setAttribute('visibility', 'visible');
    const box = svg.parentNode;
    let tip = box.querySelector('.charttip');
    if (!tip) { tip = h('div', { class: 'charttip' }); box.append(tip); }
    tip.textContent = (tipFmt || ((x, y) => `${xFmt ? xFmt(x) + ' · ' : ''}${yFmt(y)}`))(px0, py0);
    tip.style.left = Math.min(Math.max(cx, 50), w - 50) + 'px'; tip.style.top = cy + 'px';
  };
  const off = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); svg.parentNode?.querySelector('.charttip')?.remove(); };
  hit.addEventListener('pointermove', onMove); hit.addEventListener('pointerleave', off); hit.addEventListener('pointerdown', onMove);
  return svg;
}
export function lineChart(series, { h: H = 220, yFmt = (v) => v.toFixed(0), xFmt, zero = false, area = true, tipFmt } = {}) {
  const box = h('div', { class: 'chartbox', style: { height: H + 'px' } });
  const opts = { yFmt, xFmt, zero, area, tipFmt };
  let lastW = 0;
  const draw = () => { const w = Math.max(240, Math.round(box.clientWidth || 640)); lastW = w; box.replaceChildren(buildLine(series, w, H, opts)); };
  draw();
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { const w = Math.round(box.clientWidth); if (w && Math.abs(w - lastW) > 6) draw(); }).observe(box);
  return box;
}
export function sparkline(values, { color = 'var(--accent)', h: H = 56 } = {}) {
  const w = 300, svg = svgEl('svg', { viewBox: `0 0 ${w} ${H}`, class: 'spark', preserveAspectRatio: 'none' });
  if (!values || values.length < 2) return svg;
  const mn = Math.min(...values), mx = Math.max(...values), rng = mx - mn || 1;
  const X = (i) => (i / (values.length - 1)) * w, Y = (v) => 4 + (1 - (v - mn) / rng) * (H - 8);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('');
  svg.append(svgEl('path', { d: `${d}L${w},${H}L0,${H}Z`, style: `fill:${color};opacity:.13` }), svgEl('path', { d, fill: 'none', style: `stroke:${color}`, 'stroke-width': 2.2, 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }));
  return svg;
}

export function reliabilityChart(bins, size = 300) {
  const box = h('div', { class: 'chartbox', style: { maxWidth: size + 'px', margin: '0 auto', aspectRatio: '1 / 1' } });
  const svg = svgEl('svg', { viewBox: `0 0 ${size} ${size}`, class: 'chart' });
  const m = 34, s = size - m - 10;
  const X = (v) => m + v * s, Y = (v) => 10 + (1 - v) * s;
  for (let i = 0; i <= 5; i++) {
    const v = i / 5;
    svg.append(svgEl('line', { x1: X(0), x2: X(1), y1: Y(v), y2: Y(v), class: 'grid' }));
    const t = svgEl('text', { x: m - 6, y: Y(v) + 4, 'text-anchor': 'end', class: 'axis' }); t.textContent = (v * 100).toFixed(0); svg.append(t);
    const t2 = svgEl('text', { x: X(v), y: size - 1, 'text-anchor': 'middle', class: 'axis' }); t2.textContent = (v * 100).toFixed(0); svg.append(t2);
  }
  svg.append(svgEl('line', { x1: X(0), y1: Y(0), x2: X(1), y2: Y(1), class: 'diag' }));
  const maxN = Math.max(1, ...bins.map((b) => b.n));
  const pts = bins.filter((b) => b.n > 0);
  svg.append(svgEl('path', { d: pts.map((b, i) => `${i ? 'L' : 'M'}${X(b.meanP)},${Y(b.freq)}`).join(''), class: 'line', style: 'stroke:var(--accent)' }));
  for (const b of pts) {
    const c = svgEl('circle', { cx: X(b.meanP), cy: Y(b.freq), r: 3 + 5 * Math.sqrt(b.n / maxN), class: 'dot' });
    const t = svgEl('title'); t.textContent = `predicted ${(b.meanP * 100).toFixed(0)}% → realised ${(b.freq * 100).toFixed(0)}% (n=${b.n})`; c.append(t); svg.append(c);
  }
  box.append(svg);
  return box;
}

export function bars(items, { fmt = (v) => v.toFixed(2), max } = {}) {
  const m = max ?? Math.max(1e-9, ...items.map((i) => Math.abs(i.value)));
  return h('div', { class: 'bars' }, items.map((i) => h('div', { class: 'bar' },
    h('span', { class: 'bl', title: i.label }, i.label),
    h('span', { class: 'bt' }, h('i', { class: i.value < 0 ? 'neg' : 'pos', style: { width: Math.min(100, (Math.abs(i.value) / m) * 100) + '%' } })),
    h('span', { class: 'bv ' + cls(i.value) }, fmt(i.value)))));
}

export function download(name, text, type = 'text/plain') {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
}
export function toCsv(rows) {
  if (!rows.length) return '';
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const esc = (v) => { const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [keys.join(','), ...rows.map((r) => keys.map((k) => esc(r[k])).join(','))].join('\n');
}
