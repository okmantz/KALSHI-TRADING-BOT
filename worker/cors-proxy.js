// Cloudflare Worker: thin CORS pass-through for the Kalshi API (free tier is plenty).
// Deploy: dash.cloudflare.com → Workers → Create → paste → Deploy. Put the *.workers.dev URL in Settings → CORS proxy.
// Paths: <proxy>/trade-api/v2/...  → production;  <proxy>/demo/trade-api/v2/... → demo.
// The worker never sees your private key — only already-signed headers.
const PROD = 'https://external-api.kalshi.com';
const DEMO = 'https://external-api.demo.kalshi.co';
const cors = (origin) => ({
  'access-control-allow-origin': origin || '*',
  'access-control-allow-methods': 'GET,POST,DELETE,PUT,OPTIONS',
  'access-control-allow-headers': 'content-type,kalshi-access-key,kalshi-access-signature,kalshi-access-timestamp',
  'access-control-max-age': '86400',
  vary: 'origin',
});
export default {
  async fetch(req) {
    const origin = req.headers.get('origin');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    const u = new URL(req.url);
    let path = u.pathname, base = PROD;
    if (path.startsWith('/demo/')) { base = DEMO; path = path.slice(5); }
    if (!path.startsWith('/trade-api/v2/')) return new Response('not found', { status: 404, headers: cors(origin) });
    const h = new Headers();
    for (const k of ['content-type', 'kalshi-access-key', 'kalshi-access-signature', 'kalshi-access-timestamp']) if (req.headers.get(k)) h.set(k, req.headers.get(k));
    const up = await fetch(base + path + u.search, { method: req.method, headers: h, body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.text() });
    const out = new Headers(up.headers);
    for (const [k, v] of Object.entries(cors(origin))) out.set(k, v);
    return new Response(up.body, { status: up.status, headers: out });
  },
};
