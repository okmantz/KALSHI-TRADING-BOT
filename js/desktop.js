// desktop.js — running inside the Kalshi Quant desktop app (desktop/server.mjs), on the computer itself or on a phone connected to it.
//
// The desktop program adds window.KQE_DESKTOP to the page. When it is there:
//   • signed Kalshi requests go through the program's built-in relay (<page>/kalshi): live trading works with just your key
//   • your encrypted account is mirrored to the program (<page>/sync), so a phone signs in with the same email + password
//   • only one device may trade live at a time (a "lease" kept by the program)
// Safe to import in Node (the 24/7 runner): everything checks for a window first.

export const desktopCfg = () => {
  try { const c = typeof window !== 'undefined' ? window.KQE_DESKTOP : null; return c && typeof c === 'object' ? c : null; } catch { return null; }
};
export const isDesktopHost = () => !!desktopCfg();
/** true on the computer that runs the program (not a phone connected to it) */
export const isDesktopLocal = () => !!desktopCfg()?.local;

/** absolute address of a path served by the desktop program, relative to the page (works behind Tailscale serve too) */
export function desktopUrl(path, loc = typeof location !== 'undefined' ? location : null) {
  if (!loc) return '';
  const base = String(loc.href).replace(/[#?].*$/, '').replace(/[^/]*$/, '');
  return new URL(String(path).replace(/^\/+/, ''), base).href.replace(/\/+$/, '');
}
export const desktopRelayUrl = () => (isDesktopHost() ? desktopUrl(desktopCfg().relay || 'kalshi') : '');
export const desktopSyncUrl = () => (isDesktopHost() ? desktopUrl(desktopCfg().sync || 'sync') : '');
export const desktopApi = (p) => desktopUrl((desktopCfg()?.api || 'desktop/api') + '/' + String(p).replace(/^\/+/, ''));

/** a stable random id for this browser, so the program can tell devices apart */
export function deviceId(storage = globalThis.localStorage) {
  try {
    let id = storage.getItem('kqe.device');
    if (!id) { id = 'd-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); storage.setItem('kqe.device', id); }
    return id;
  } catch { return 'd-unknown'; }
}
export function deviceLabel(cfg = desktopCfg(), ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '') {
  if (cfg?.local) return `the computer (${cfg.computer || 'desktop'})`;
  if (/iPhone/i.test(ua)) return 'an iPhone';
  if (/iPad/i.test(ua)) return 'an iPad';
  if (/Android/i.test(ua)) return 'an Android phone';
  return 'another device';
}

export class LeaseError extends Error { constructor(msg, lease) { super(msg); this.code = 'lease'; this.lease = lease; } }

/**
 * Live-trading lease: claim() before arming, beat() every 15 s while armed, release() on disarm.
 * Throws LeaseError when another device holds it (unless force). Network errors are NOT fatal (the program may be restarting):
 * claim() then throws a plain Error with a fix, beat() just reports false.
 */
export function createLease({ fetchImpl = (...a) => globalThis.fetch(...a), id = deviceId(), label = deviceLabel() } = {}) {
  const call = async (method, body) => {
    const r = await fetchImpl(desktopApi('lease'), { method, headers: { 'content-type': 'application/json', 'x-kqe-desktop': '1' }, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, j };
  };
  return {
    id, label,
    async claim(env, { force = false } = {}) {
      let r;
      try { r = await call('POST', { device: id, label, env, force }); } catch { throw new Error('Could not reach the Kalshi Quant desktop program. Make sure it is still running on your computer, then try again.'); }
      if (r.status === 409) throw new LeaseError(`Live trading is already running on ${r.j.lease?.label || 'another device'}. Only one device may trade live at a time, so the same bet is never placed twice.`, r.j.lease);
      if (r.status !== 200) throw new Error(r.j.error || `The desktop program answered ${r.status}.`);
      return r.j.lease;
    },
    async beat(env) { try { const r = await call('POST', { device: id, label, env }); return r.status === 200 ? true : r.status === 409 ? r.j.lease || { label: 'another device' } : true; } catch { return true; } },
    async release() { try { await call('DELETE', { device: id }); } catch { /* program gone: the lease expires by itself */ } },
    async peek() { try { const r = await call('GET'); return r.j.lease || null; } catch { return null; } },
  };
}

/** the program's status: addresses, Tailscale, who holds the live lease */
export async function desktopInfo({ fresh = false, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const r = await fetchImpl(desktopApi('info') + (fresh ? '?fresh=1' : ''), { cache: 'no-store' });
  if (!r.ok) throw new Error(`desktop program answered ${r.status}`);
  return r.json();
}
export const desktopPost = (p, fetchImpl = (...a) => globalThis.fetch(...a)) => fetchImpl(desktopApi(p), { method: 'POST', headers: { 'x-kqe-desktop': '1' } }).then((r) => r.json());
export const qrUrl = (u, size = 220) => desktopApi('qr.svg') + '?s=' + size + '&u=' + encodeURIComponent(u);
