// Kalshi relay — OPTIONAL. Only needed to trade live from the WEBSITE. The Android app talks to Kalshi directly and never uses this.
//
// Why it exists: Kalshi answers public prices to any web page, but browsers are not allowed to send signed (balance / order)
// requests to Kalshi from another site. This Cloudflare Worker (free tier) forwards requests your phone has ALREADY signed.
// It never sees your private key, stores nothing, and only forwards to Kalshi's own API paths.
//
// Deploy: dash.cloudflare.com → Workers & Pages → Create → Worker → Deploy → Edit code → paste this file → Deploy.
// Then paste the *.workers.dev address in the app: Settings → Account & Kalshi → Connection (it checks <address>/health).
// Paths: <relay>/trade-api/v2/... → production · <relay>/demo/trade-api/v2/... → demo.
const PROD = 'https://external-api.kalshi.com';
const DEMO = 'https://external-api.demo.kalshi.co';
const FORWARD = ['content-type', 'kalshi-access-key', 'kalshi-access-signature', 'kalshi-access-timestamp'];
const cors = (origin) => ({
  'access-control-allow-origin': origin || '*',
  'access-control-allow-methods': 'GET,POST,DELETE,PUT,OPTIONS',
  'access-control-allow-headers': FORWARD.join(','),
  'access-control-expose-headers': 'date,retry-after', // lets the app check its clock against Kalshi and honour rate limits
  'access-control-max-age': '86400',
  vary: 'origin',
});
export default {
  async fetch(req) {
    const origin = req.headers.get('origin');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    const u = new URL(req.url);
    if (u.pathname === '/health') return new Response(JSON.stringify({ relay: 'kalshi', ok: true }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(origin) } });
    let path = u.pathname, base = PROD;
    if (path.startsWith('/demo/')) { base = DEMO; path = path.slice(5); }
    if (!path.startsWith('/trade-api/v2/')) return new Response('not found', { status: 404, headers: cors(origin) });
    const h = new Headers({ accept: 'application/json' });
    for (const k of FORWARD) if (req.headers.get(k)) h.set(k, req.headers.get(k));
    let up;
    try {
      up = await fetch(base + path + u.search, { method: req.method, headers: h, body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.text() });
    } catch (e) {
      return new Response(JSON.stringify({ error: { code: 'relay_upstream', message: 'relay could not reach Kalshi: ' + String(e) } }), { status: 502, headers: { 'content-type': 'application/json', ...cors(origin) } });
    }
    const out = new Headers(up.headers);
    for (const [k, v] of Object.entries(cors(origin))) out.set(k, v);
    return new Response(up.body, { status: up.status, headers: out });
  },
};
