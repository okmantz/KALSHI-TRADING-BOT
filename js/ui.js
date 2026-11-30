// ui.js — dependency-free DOM helpers, tables and SVG charts.

import { fmtUsd, isNum } from './util.js';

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

export const cls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
export const signed = (x, f = (v) => v.toFixed(2)) => (isNum(x) ? (x > 0 ? '+' : '') + f(x) : '—');
export const money = (x) => (isNum(x) ? (x > 0 ? '+' : x < 0 ? '' : '') + fmtUsd(x) : '—');

export function card(title, body, { actions, cls: c = '', sub } = {}) {
  return h('section', { class: 'card ' + c },
    h('header', null, h('div', null, h('h3', null, title), sub ? h('p', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'actions' }, actions) : null),
    h('div', { class: 'body' }, body));
}
export const kpi = (label, value, sub, tone) => h('div', { class: 'kpi' }, h('span', { class: 'lbl' }, label), h('b', { class: tone || '' }, value), sub ? h('small', null, sub) : null);
export const pill = (text, tone = '') => h('span', { class: 'pill ' + tone }, text);
export const btn = (label, onClick, { kind = '', disabled = false, title } = {}) => h('button', { class: 'btn ' + kind, onClick, disabled, title }, label);
export const note = (text, tone = '') => h('div', { class: 'note ' + tone }, text);

const sortState = new Map();
/** cols: [{k, label, r:(row)=>node|string, v:(row)=>sortValue, align}] */
export function table(id, cols, rows, { empty = 'Nothing yet.', onRow, limit = 200, defaultSort } = {}) {
  let st = sortState.get(id) || defaultSort || null;
  let data = rows;
  if (st) {
    const c = cols.find((x) => x.k === st.k);
    if (c) { const f = c.v || ((r) => r[c.k]); data = [...rows].sort((a, b) => { const x = f(a), y = f(b); return (x > y ? 1 : x < y ? -1 : 0) * (st.dir === 'asc' ? 1 : -1); }); }
  }
  const head = h('tr', null, cols.map((c) => h('th', {
    class: (c.align || '') + (c.v || c.sortable ? ' sortable' : ''),
    onClick: () => { const cur = sortState.get(id); sortState.set(id, { k: c.k, dir: cur && cur.k === c.k && cur.dir === 'desc' ? 'asc' : 'desc' }); table.rerender?.(); },
  }, c.label, st && st.k === c.k ? (st.dir === 'asc' ? ' ▲' : ' ▼') : '')));
  const body = data.slice(0, limit).map((r) => h('tr', { class: onRow ? 'clickable' : '', onClick: onRow ? () => onRow(r) : null }, cols.map((c) => h('td', { class: c.align || '' }, c.r ? c.r(r) : r[c.k]))));
  const t = h('table', { class: 'tbl' }, h('thead', null, head), h('tbody', null, body.length ? body : h('tr', null, h('td', { colspan: cols.length, class: 'empty' }, empty))));
  return h('div', { class: 'tblwrap' }, t, data.length > limit ? h('div', { class: 'more' }, `showing ${limit} of ${data.length}`) : null);
}

export function toast(msg, tone = '') {
  let box = document.getElementById('toasts');
  if (!box) { box = h('div', { id: 'toasts' }); document.body.append(box); }
  const t = h('div', { class: 'toast ' + tone }, msg);
  box.append(t);
  setTimeout(() => t.remove(), 6000);
}

export function modal(title, body, actions) {
  const close = () => ov.remove();
  const ov = h('div', { class: 'overlay', onClick: (e) => { if (e.target === ov) close(); } },
    h('div', { class: 'modal' }, h('header', null, h('h3', null, title), h('button', { class: 'x', onClick: close }, '×')), h('div', { class: 'mbody' }, body), actions ? h('footer', null, actions(close)) : null));
  document.body.append(ov);
  return close;
}

// ---------------------------------------------------------------- charts
function niceRange(min, max) {
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.08;
  return [min - pad, max + pad];
}
export function lineChart(series, { w = 720, h: H = 220, yFmt = (v) => v.toFixed(0), xFmt, zero = false, area = true } = {}) {
  const pts = series.flatMap((s) => s.data);
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${H}`, class: 'chart', preserveAspectRatio: 'none' });
  if (pts.length < 2) { const t = svgEl('text', { x: w / 2, y: H / 2, 'text-anchor': 'middle', class: 'axis' }); t.textContent = 'collecting data…'; svg.append(t); return svg; }
  let xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  let [y0, y1] = niceRange(Math.min(...ys, zero ? 0 : Infinity), Math.max(...ys, zero ? 0 : -Infinity));
  const L = 52, R = 8, T = 8, B = 20;
  const X = (x) => L + ((x - x0) / (x1 - x0 || 1)) * (w - L - R);
  const Y = (y) => T + (1 - (y - y0) / (y1 - y0 || 1)) * (H - T - B);
  for (let i = 0; i <= 4; i++) {
    const yv = y0 + ((y1 - y0) * i) / 4;
    svg.append(svgEl('line', { x1: L, x2: w - R, y1: Y(yv), y2: Y(yv), class: 'grid' }));
    const t = svgEl('text', { x: L - 6, y: Y(yv) + 3, 'text-anchor': 'end', class: 'axis' }); t.textContent = yFmt(yv); svg.append(t);
  }
  if (zero && y0 < 0 && y1 > 0) svg.append(svgEl('line', { x1: L, x2: w - R, y1: Y(0), y2: Y(0), class: 'zero' }));
  if (xFmt) for (const [x, anchor] of [[x0, 'start'], [x1, 'end']]) { const t = svgEl('text', { x: X(x), y: H - 5, 'text-anchor': anchor, class: 'axis' }); t.textContent = xFmt(x); svg.append(t); }
  series.forEach((s, i) => {
    if (s.data.length < 2) return;
    const d = s.data.map((p, j) => `${j ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
    if (area && i === 0) svg.append(svgEl('path', { d: `${d}L${X(s.data[s.data.length - 1][0])},${H - B}L${X(s.data[0][0])},${H - B}Z`, class: 'area', style: `fill:${s.color || 'var(--accent)'}` }));
    svg.append(svgEl('path', { d, class: 'line', style: `stroke:${s.color || 'var(--accent)'}` }));
  });
  return svg;
}

export function reliabilityChart(bins, size = 280) {
  const svg = svgEl('svg', { viewBox: `0 0 ${size} ${size}`, class: 'chart sq' });
  const m = 34, s = size - m - 10;
  const X = (v) => m + v * s, Y = (v) => 10 + (1 - v) * s;
  for (let i = 0; i <= 5; i++) {
    const v = i / 5;
    svg.append(svgEl('line', { x1: X(0), x2: X(1), y1: Y(v), y2: Y(v), class: 'grid' }));
    const t = svgEl('text', { x: m - 5, y: Y(v) + 3, 'text-anchor': 'end', class: 'axis' }); t.textContent = (v * 100).toFixed(0); svg.append(t);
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
  return svg;
}

export function bars(items, { fmt = (v) => v.toFixed(2), max } = {}) {
  const m = max ?? Math.max(1e-9, ...items.map((i) => Math.abs(i.value)));
  return h('div', { class: 'bars' }, items.map((i) => h('div', { class: 'bar' },
    h('span', { class: 'bl' }, i.label),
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
