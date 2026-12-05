// mirror.js — watch (and steer) the trading device from your phone.
//
// The device that trades (the computer running the desktop app, or whichever device holds the live lease) publishes a small
// snapshot every few seconds: balance, P&L, open bets, recent trades, status. A phone signed in to the SAME account reads it.
// Everything is sealed with the account's own key (AES-GCM, the key that opens the account vault), so the desktop program only
// relays ciphertext: another device on your Wi-Fi can neither read the snapshot nor send a command (a command that does not
// decrypt with the account key is ignored). Commands: pause / resume auto-trading, stop the bot. Taking over live trading
// uses the existing lease (fixui.js action:takeover).
import { tradeRows } from './trades.js';
import { isNum } from './util.js';

const te = new TextEncoder(), td = new TextDecoder();
const b64 = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const MIRROR_STALE_MS = 60_000;
export const CMD_MAX_AGE_MS = 120_000;
export const MIRROR_CMDS = ['pause', 'resume', 'stop'];

export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode('kqe-mirror-v1') }, key, te.encode(JSON.stringify(obj))));
  return b64(iv) + '.' + b64(ct);
}
export async function unseal(key, box) {
  const [iv, ct] = String(box || '').split('.');
  if (!iv || !ct) throw new Error('bad box');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: te.encode('kqe-mirror-v1') }, key, unb64(ct));
  return JSON.parse(td.decode(pt));
}

const r2 = (x) => (isNum(x) ? Math.round(x * 100) / 100 : null);
/** what the phone needs to see — numbers only, no keys, no secrets */
export function buildSnapshot(engine, { mode, label, env, armed } = {}) {
  const st = engine.getState(), snap = st.snap || engine.ledger.snapshot(engine.markets, engine.now());
  const rows = tradeRows(engine);
  const day = snap.dayPnl ?? null;
  const closed = rows.filter((r) => r.status === 'won' || r.status === 'lost');
  return {
    v: 1, at: engine.now(), label, mode, env: env || '', armed: !!armed, running: !!engine.running, autoTrade: !!engine.s.autoTrade,
    cash: r2(snap.cash ?? engine.ledger.cash), equity: r2(snap.equity), dayPnl: r2(day),
    realised: r2(closed.reduce((a, r) => a + (r.pnl || 0), 0)), wins: closed.filter((r) => r.status === 'won').length, losses: closed.filter((r) => r.status === 'lost').length,
    halted: !!(st.kill || st.dayHalt || st.pause), haltWhy: st.kill ? 'kill switch' : st.dayHalt ? 'daily loss limit' : st.pause ? 'paused' : '',
    open: rows.filter((r) => r.status === 'open').slice(0, 60).map((r) => ({ t: r.title || r.ticker, k: r.ticker, f: r.family, s: r.side, q: r.qty, e: r2(r.entry), c: r2(r.cost), u: r2(r.unrealBid), tag: r.tag || '', o: r.openedAt, x: r.closeMs })),
    recent: closed.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)).slice(0, 60).map((r) => ({ t: r.title || r.ticker, k: r.ticker, f: r.family, s: r.side, q: r.qty, e: r2(r.entry), c: r2(r.cost), p: r2(r.pnl), st: r.status, how: r.how || '', tag: r.tag || '', o: r.openedAt, d: r.closedAt })),
    log: (engine.logs || []).slice(-15).map((l) => ({ ts: l.ts, lv: l.level, tx: String(l.text || '').slice(0, 200) })),
  };
}

/**
 * The relay on the desktop program. `key` = the signed-in account's AES-GCM key (accounts session.key).
 *  publish(snapshot) → returns the decrypted, fresh commands waiting for this device
 *  read()            → the latest snapshot (decrypted) or null
 *  send(cmd)         → queue a command for the trading device
 */
export function createMirror({ key, url, device, fetchImpl = (...a) => globalThis.fetch(...a), now = () => Date.now() }) {
  const H = { 'content-type': 'application/json', 'x-kqe-desktop': '1' };
  const seen = new Set();
  return {
    async publish(snapshot) {
      const box = await seal(key, snapshot);
      const r = await fetchImpl(url, { method: 'POST', headers: H, body: JSON.stringify({ device, box }), cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      const out = [];
      for (const c of j.cmds || []) {
        try {
          const m = await unseal(key, c);
          if (!MIRROR_CMDS.includes(m.cmd) || !m.id || seen.has(m.id) || Math.abs(now() - m.at) > CMD_MAX_AGE_MS) continue;
          seen.add(m.id); out.push(m);
        } catch { /* not sealed with this account's key: ignore */ }
      }
      return out;
    },
    async read() {
      const r = await fetchImpl(url, { headers: H, cache: 'no-store' });
      if (!r.ok) return null;
      const j = await r.json().catch(() => ({}));
      if (!j.box) return null;
      try { const s = await unseal(key, j.box); s.from = j.device; s.relayAt = j.at; return s; } catch { return { foreign: true }; }
    },
    async send(cmd) {
      if (!MIRROR_CMDS.includes(cmd)) throw new Error('unknown command');
      const box = await seal(key, { cmd, at: now(), id: Math.random().toString(36).slice(2) + now().toString(36), by: device });
      const r = await fetchImpl(url + '/cmd', { method: 'POST', headers: H, body: JSON.stringify({ device, box }), cache: 'no-store' });
      if (!r.ok) throw new Error(`desktop program answered ${r.status}`);
      return true;
    },
  };
}
