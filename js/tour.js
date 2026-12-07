// tour.js — the 60-second guided walkthrough. Eight short steps; each opens the screen it talks about and rings its menu item.
import { h, btn } from './ui.js';

const OFF = 'kqe.tour.off'; // set on a test or kiosk machine to never auto-start
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
const key = (A) => 'kqe.tour.' + (A.ns || 'main');

export const TOUR_STEPS = [
  { page: 'home', title: 'Welcome. This takes one minute.', text: 'Home is your dashboard. Profit and loss is at the top, then what the bot is doing right now.', spot: 'home' },
  { page: 'home', title: 'Three ways to run it', text: 'Demo is a pretend market. Paper uses real Kalshi prices with pretend money. Live uses your real account. Start in Paper.', spot: '.homeseg' },
  { page: 'settings', title: 'Connect your Kalshi account', text: 'In Settings, create an API key on Kalshi and paste it in. It is encrypted with your password and stays on this device. The history study starts right after.', spot: 'settings' },
  { page: 'home', title: 'Start, and choose how much it trades', text: 'Press Start with Auto-trade on. "Pace" sets how many bets a day it aims for. Faster pace costs more in fees.', spot: '.pacecard' },
  { page: 'trades', title: 'Every bet, explained', text: 'Trades lists what was bought and how it ended. Tap one to see the teams or the event, the price and why it was placed.', spot: 'trades' },
  { page: 'strategies', title: 'Check it is any good', text: 'Bots holds Performance, Model accuracy and Backtest. Look here before adding money.', spot: 'strategies' },
  { page: 'research', title: 'Learning and data', text: 'Learning shows what the bot has learned and whether every data source is answering.', spot: 'research' },
  { page: 'home', title: 'You are set', text: 'The safety controls and kill switch are under Trades → Live & risk controls. The Guide has the full manual. Trading can lose money, so start small.', spot: 'home' },
];

const visible = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
const target = (spot) => (spot.startsWith('.') ? [...document.querySelectorAll(spot)] : [...document.querySelectorAll(`nav a[href="#${spot}"]`)]).find(visible);

export function startTour(A, { onDone } = {}) {
  document.querySelector('.tour')?.remove();
  let i = 0;
  const ring = h('div', { class: 'tourring' });
  const box = h('div', { class: 'tourbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Guided tour' });
  const root = h('div', { class: 'tour' }, ring, box);
  const finish = () => { lsSet(key(A), '1'); root.remove(); window.removeEventListener('resize', place); document.removeEventListener('keydown', onKey); onDone?.(); };
  function place() {
    const el = target(TOUR_STEPS[i].spot);
    if (!el) { ring.style.cssText = 'width:0;height:0;left:50%;top:50%'; box.classList.remove('high'); return; }
    if (TOUR_STEPS[i].spot.startsWith('.')) el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect(), pad = 6;
    ring.style.cssText = `left:${r.left - pad}px;top:${r.top - pad}px;width:${r.width + pad * 2}px;height:${r.height + pad * 2}px`;
    box.classList.toggle('high', r.top > window.innerHeight * 0.52); // never sit on top of the thing being pointed at
  }
  function show() {
    const s = TOUR_STEPS[i];
    A.nav(s.page);
    box.replaceChildren(
      h('div', { class: 'rowx' }, h('span', { class: 'eyebrow' }, `Step ${i + 1} of ${TOUR_STEPS.length}`), h('span', { class: 'sp' }), h('button', { type: 'button', class: 'linkbtn tourskip', onClick: finish }, 'Skip tour')),
      h('h3', null, s.title), h('p', null, s.text),
      h('div', { class: 'tourdots' }, TOUR_STEPS.map((_, n) => h('i', { class: n <= i ? 'on' : '' }))),
      h('div', { class: 'rowx' }, i ? btn('Back', () => { i--; show(); }, { kind: 'ghost' }) : null, h('span', { class: 'sp' }),
        btn(i === TOUR_STEPS.length - 1 ? 'Finish' : 'Next', () => { if (i === TOUR_STEPS.length - 1) return finish(); i++; show(); }, { kind: 'primary tournext' })));
    setTimeout(() => { if (root.isConnected) { place(); box.querySelector('.tournext')?.focus(); } }, 120);
  }
  const onKey = (ev) => { if (ev.key === 'Escape') finish(); };
  window.addEventListener('resize', place);
  document.addEventListener('keydown', onKey);
  document.body.append(root);
  show();
}

/** show it once per account on this device */
export function maybeTour(A, opts) {
  if (lsGet(OFF) === '1' || lsGet(key(A)) === '1') { opts?.onDone?.(); return false; }
  startTour(A, opts);
  return true;
}
