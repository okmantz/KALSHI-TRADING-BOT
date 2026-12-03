// health.js — the 24/7 runner's self-care, kept small and pure so it can be tested without a network or a clock.

/** how long the bot may go without completing ANY scan before the runner restarts itself (never under 15 minutes) */
export const watchdogLimitMs = (settings) => Math.max(15 * 60_000, 8 * (settings?.scan?.fullEverySec ?? 150) * 1000);

/** true when the engine is supposed to be running but nothing has completed for longer than `limitMs` (a hung scan looks exactly like this) */
export function isStalled({ running, lastFull = 0, lastHot = 0, startedAt = 0, now = Date.now(), limitMs }) {
  return !!running && now - Math.max(lastFull || 0, lastHot || 0, startedAt || 0) > limitMs;
}

/** URL to ping when the bot is NOT healthy (healthchecks.io convention: …/fail, inserted before any query string) */
export function failUrl(url) {
  const [base, qs] = String(url).split('?');
  return base.replace(/\/+$/, '') + '/fail' + (qs ? '?' + qs : '');
}

/**
 * Dead-man's switch: tell an external monitor we are alive (or, if `ok` is false, that we are not). The monitor alerts the OWNER when the
 * pings stop — the one failure a bot cannot report itself (server down, no internet, process frozen). Never throws.
 */
export async function pingHeartbeat(url, ok, fetchImpl = (...a) => globalThis.fetch(...a)) {
  if (!url) return false;
  try {
    const r = await fetchImpl(ok ? url : failUrl(url), { signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10_000) : undefined });
    return !!r && r.ok !== false;
  } catch { return false; }
}
