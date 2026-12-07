// trades.js — one unified, exportable trade log (open + closed + resting) with the data behind every trade.

import { isNum } from './util.js';
import { isOutside } from './portfolio.js';

const iso = (ms) => (isNum(ms) ? new Date(ms).toISOString() : '');
const r4 = (x) => (isNum(x) ? Math.round(x * 10000) / 10000 : '');

/** rows for every trade the ledger knows about, newest first */
export function tradeRows(engine) {
  const L = engine.ledger, mk = engine.markets, rows = [];
  for (const p of L.positions.values()) {
    const m = mk.get(p.ticker);
    const bid = m ? (p.side === 'yes' ? m.bid : isNum(m.ask) ? 1 - m.ask : null) : null;
    const pr = engine.predByTicker?.get(p.ticker);
    const fair = pr ? (p.side === 'yes' ? pr.p : 1 - pr.p) : null;
    rows.push({
      id: `open:${p.ticker}|${p.side}`, status: 'open', mode: L.mode, family: p.family, category: p.category, ticker: p.ticker, event: p.event, title: p.title,
      side: p.side, qty: p.count, entry: p.cost / p.count, price: p.count ? (p.cost - (p.fees || 0)) / p.count : null, cost: p.cost, exit: null, proceeds: null, fees: p.fees, pnl: null,
      unrealBid: isNum(bid) ? p.count * bid - p.cost : null, unrealFair: isNum(fair) ? p.count * fair - p.cost : null, fair,
      openedAt: p.openedAt, closedAt: null, closeMs: p.closeMs, how: 'open', why: p.why || null, legs: 1, basket: p.basket || null, tag: isOutside(p) ? 'outside' : p.tag || '', yesSub: p.yesSub || '', eventTitle: p.eventTitle || '',
    });
  }
  for (const o of L.resting || []) rows.push({ id: `rest:${o.id}`, status: 'pending', mode: L.mode, family: o.meta?.family, category: o.meta?.category, ticker: o.ticker, event: o.meta?.event, title: o.meta?.title, side: o.side, qty: o.count, entry: o.price, cost: o.count * o.price, openedAt: o.ts, closeMs: o.meta?.closeMs, how: 'resting limit order', why: o.meta?.why || null, legs: 1 });
  for (const c of L.closedTrades()) {
    rows.push({
      id: `closed:${c.id}`, status: c.pnl > 0 ? 'won' : 'lost', mode: c.mode, family: c.family, category: c.category, ticker: c.ticker, event: c.event, title: c.title,
      side: c.side, qty: c.count, entry: c.count ? c.cost / c.count : null, price: c.count && isNum(c.entryFee) ? (c.cost - c.entryFee) / c.count : null, entryFee: c.entryFee, cost: c.cost, exit: c.count ? c.proceeds / c.count : null, proceeds: c.proceeds, fees: c.fee, pnl: c.pnl, roi: c.roi,
      openedAt: c.openedAt, closedAt: c.closedAt, closeMs: c.closeMs, how: String(c.reason || '').startsWith('settle') ? 'settled' : 'sold early', why: c.why || null, legs: c.legs || 1, basket: c.basket || null, tag: isOutside(c) ? 'outside' : c.tag || '', result: c.result || '', yesSub: c.yesSub || '', eventTitle: c.eventTitle || '',
    });
  }
  return rows.sort((a, b) => (b.closedAt || b.openedAt || 0) - (a.closedAt || a.openedAt || 0));
}

/** flat object for CSV / spreadsheet export — one column per fact */
export function flattenTrade(r) {
  const w = r.why || {};
  return {
    status: r.status, opened: iso(r.openedAt), closed: iso(r.closedAt), market_closes: iso(r.closeMs), mode: r.mode, category: r.category, model: r.family,
    market: r.title || r.ticker, ticker: r.ticker, side: r.side, contracts: r.qty, entry_price: r.entry === null ? '' : r4(r.entry), exit_price: isNum(r.exit) ? r4(r.exit) : '',
    cost_usd: r4(r.cost), proceeds_usd: isNum(r.proceeds) ? r4(r.proceeds) : '', fees_usd: r4(r.fees), pnl_usd: isNum(r.pnl) ? r4(r.pnl) : '',
    roi_pct: isNum(r.roi) ? r4(r.roi * 100) : '', unrealised_if_sold_now_usd: isNum(r.unrealBid) ? r4(r.unrealBid) : '', unrealised_at_model_fair_usd: isNum(r.unrealFair) ? r4(r.unrealFair) : '',
    how_it_ended: r.how, market_result: r.result ? String(r.result).toUpperCase() : '', bet_type: r.tag === 'activity' ? 'small activity bet (keeps the bot trading; capped size)' : r.tag === 'explore' ? 'small exploration bet (the bot is finding out)' : r.tag === 'learning' ? 'learning bet (strategy still proving itself)' : r.tag === 'manual' ? 'manual' : r.tag === 'outside' ? 'placed outside the app' : 'bot', model_win_chance_pct: isNum(w.modelWinProb) ? r4(w.modelWinProb * 100) : '', market_mid_pct: isNum(w.marketMid) ? r4(w.marketMid * 100) : '',
    edge_cents: isNum(w.edgePoint) ? r4(w.edgePoint * 100) : '', safe_edge_cents: isNum(w.edgeSafe) ? r4(w.edgeSafe * 100) : '',
    why: w.text || '', data_json: w.features ? JSON.stringify(w.features) : '',
  };
}

/** profit and loss split by kind of bet and by strategy, so it is obvious where the money is made or lost */
export function tradeBreakdown(rows) {
  const closed = rows.filter((r) => r.status === 'won' || r.status === 'lost');
  const group = (keyFn, labelFn) => {
    const m = new Map();
    for (const r of closed) { const k = keyFn(r); const o = m.get(k) || { key: k, label: labelFn(k), n: 0, wins: 0, cost: 0, pnl: 0 }; o.n++; o.wins += r.pnl > 0 ? 1 : 0; o.cost += r.cost || 0; o.pnl += r.pnl || 0; m.set(k, o); }
    return [...m.values()].map((o) => ({ ...o, winRate: o.n ? o.wins / o.n : NaN, roi: o.cost ? o.pnl / o.cost : NaN })).sort((a, b) => b.pnl - a.pnl);
  };
  const kind = (r) => (r.tag === 'activity' ? 'activity' : r.tag === 'explore' ? 'explore' : r.tag === 'learning' ? 'learning' : r.tag === 'manual' ? 'manual' : r.tag === 'outside' ? 'outside' : 'bot');
  const KIND = { activity: 'Small activity bets', explore: 'Small exploration bets', learning: 'Learning bets', manual: 'Placed by you', outside: 'Your own bets (outside the app)', bot: 'Full-size bot bets' };
  return { byKind: group(kind, (k) => KIND[k] || k), byFamily: group((r) => r.family || 'other', (k) => k), byCategory: group((r) => r.category || 'Other', (k) => k) };
}

export function tradeSummary(rows) {
  const closed = rows.filter((r) => r.status === 'won' || r.status === 'lost');
  const wins = closed.filter((r) => r.status === 'won');
  const pnl = closed.reduce((s, r) => s + r.pnl, 0), cost = closed.reduce((s, r) => s + r.cost, 0);
  const gp = wins.reduce((s, r) => s + r.pnl, 0), gl = closed.filter((r) => r.status === 'lost').reduce((s, r) => s - r.pnl, 0);
  return {
    total: rows.length, open: rows.filter((r) => r.status === 'open').length, closed: closed.length, wins: wins.length, losses: closed.length - wins.length,
    winRate: closed.length ? wins.length / closed.length : NaN, pnl, roi: cost ? pnl / cost : NaN, avgWin: wins.length ? gp / wins.length : NaN,
    avgLoss: closed.length - wins.length ? -gl / (closed.length - wins.length) : NaN, profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
  };
}
