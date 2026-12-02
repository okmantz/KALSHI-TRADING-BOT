// Cloudflare Worker: optional account sync so the SAME email + password works on every device. Free tier is plenty.
//
// What it stores: one encrypted account backup per account (the same file as Settings → Account → "Download account backup"):
// your Kalshi key and settings, already sealed with AES-256-GCM under a key derived from your password ON YOUR DEVICE.
// What it never sees: your password, your Kalshi key, or the key that opens the backup. It also stores a hash of a separate
// sign-in token (derived from email + password with a different salt) so only you can read or replace the backup.
//
// Deploy: dash.cloudflare.com → Workers & Pages → Create → paste this file → Settings → Bindings → KV namespace → variable name KQE_ACCOUNTS.
// Then put the *.workers.dev URL in Settings → Account → Sync server. Nothing else is needed. Delete the KV namespace to erase everything.
//
// API (JSON):  PUT /v1/account   headers x-kqe-id (sha-256 of the lower-cased email, hex), x-kqe-auth (token), optional if-match (revision)
//              GET /v1/account   → { rev, updated, backup }        DELETE /v1/account
const MAX_BODY = 96 * 1024; // an account backup is a few KB; this just stops abuse
const FAIL_LIMIT = 6, FAIL_WINDOW_S = 900, RATE_PER_MIN = 30;
const HEX = /^[0-9a-f]{64}$/, TOKEN = /^[A-Za-z0-9_-]{40,64}$/;

const cors = (origin) => ({ 'access-control-allow-origin': origin || '*', 'access-control-allow-methods': 'GET,PUT,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type,x-kqe-id,x-kqe-auth,if-match', 'access-control-max-age': '86400', vary: 'origin' });
const json = (obj, status, origin) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(origin) } });

async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) { // constant-time string compare
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const randHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');

export default {
  async fetch(req, env) {
    const origin = req.headers.get('origin');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    const u = new URL(req.url);
    if (u.pathname !== '/v1/account') return json({ error: 'not found' }, 404, origin);
    const kv = env.KQE_ACCOUNTS;
    if (!kv) return json({ error: 'KV namespace KQE_ACCOUNTS is not bound' }, 500, origin);
    const id = req.headers.get('x-kqe-id') || '', auth = req.headers.get('x-kqe-auth') || '';
    if (!HEX.test(id) || !TOKEN.test(auth)) return json({ error: 'bad credentials format' }, 400, origin);

    // per-account throttle: too many wrong tokens in a window locks the account for the rest of the window
    const failKey = `fail:${id}`, rateKey = `rate:${id}:${Math.floor(Date.now() / 60_000)}`;
    const fails = +((await kv.get(failKey)) || 0);
    if (fails >= FAIL_LIMIT) return json({ error: 'too many wrong attempts — try again later' }, 429, origin);
    const rate = +((await kv.get(rateKey)) || 0);
    if (rate >= RATE_PER_MIN) return json({ error: 'slow down' }, 429, origin);
    await kv.put(rateKey, String(rate + 1), { expirationTtl: 120 });

    const rec = await kv.get(`acct:${id}`, 'json'); // { salt, hash, rev, updated, backup }
    const authOk = async () => !!rec && safeEqual(await sha256Hex(rec.salt + auth), rec.hash);
    const bad = async () => { await kv.put(failKey, String(fails + 1), { expirationTtl: FAIL_WINDOW_S }); return json({ error: 'email or password is incorrect' }, 401, origin); };

    if (req.method === 'GET') {
      if (!rec) return json({ error: 'no account on the sync server' }, 404, origin);
      if (!(await authOk())) return bad();
      return json({ rev: rec.rev, updated: rec.updated, backup: rec.backup }, 200, origin);
    }
    if (req.method === 'PUT') {
      const text = await req.text();
      if (text.length > MAX_BODY) return json({ error: 'backup too large' }, 413, origin);
      let body; try { body = JSON.parse(text); } catch { return json({ error: 'body must be JSON' }, 400, origin); }
      if (body?.kqe !== 'account-backup' || !body.user?.salt || !body.vault) return json({ error: 'not an account backup' }, 400, origin);
      if (rec) {
        if (!(await authOk())) return bad();
        const im = req.headers.get('if-match');
        if (im !== null && +im !== rec.rev) return json({ error: 'newer version on the server — pull first', rev: rec.rev }, 409, origin);
      }
      const salt = rec?.salt || randHex(16);
      const next = { salt, hash: rec?.hash || (await sha256Hex(salt + auth)), rev: (rec?.rev || 0) + 1, updated: Date.now(), backup: text };
      await kv.put(`acct:${id}`, JSON.stringify(next));
      return json({ rev: next.rev, updated: next.updated, created: !rec }, rec ? 200 : 201, origin);
    }
    if (req.method === 'DELETE') {
      if (!rec) return json({ ok: true }, 200, origin);
      if (!(await authOk())) return bad();
      await kv.delete(`acct:${id}`);
      return json({ ok: true }, 200, origin);
    }
    return json({ error: 'method not allowed' }, 405, origin);
  },
};
