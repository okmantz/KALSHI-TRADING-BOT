// uikit.js — small layout pieces shared by the redesigned pages.
import { h, icon } from './ui.js';

/** a collapsible section whose open/closed state survives the page re-drawing itself every few seconds */
export function fold(A, id, title, body, { sub = '', open = false } = {}) {
  const key = 'fold.' + id;
  const isOpen = A.tab[key] ?? open;
  const el = h('details', { class: 'fold', open: isOpen },
    h('summary', null, h('span', { class: 'ft' }, h('b', null, title), sub ? h('small', null, sub) : null), icon('arrow', 16)),
    h('div', { class: 'fbody stack' }, body));
  el.addEventListener('toggle', () => { A.tab[key] = el.open; });
  return el;
}

/** progress bar with a caption */
export const meter = (frac, text) => h('div', { class: 'meterbox' }, h('div', { class: 'progress' }, h('i', { style: { width: Math.max(3, Math.min(100, Math.round(frac * 100))) + '%' } })), text ? h('small', { class: 'muted' }, text) : null);

/** a short page introduction: what this screen is for, in one or two sentences */
export const intro = (title, text, actions = null) => h('div', { class: 'pageintro' }, h('div', null, h('h2', null, title), h('p', null, text)), actions ? h('div', { class: 'rowx wrap' }, actions) : null);

export const when = (ts) => (ts ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
export const nInt = (n) => Number(n || 0).toLocaleString('en-US');
