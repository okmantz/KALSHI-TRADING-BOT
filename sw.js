// sw.js — makes the site installable ("Add to Home screen" / "Install app") and lets it open without a connection.
// Network-first for the app's own files, so a new version on GitHub Pages is picked up on the next open; the cached copy
// is used only when the network is unavailable. Requests to Kalshi and data feeds (other origins) are never touched.
const CACHE = 'kqe-shell-v6.10.0';
const SHELL = ['./', './index.html', './manifest.webmanifest', './css/style.css', './css/theme.css', './css/luxe.css', './css/app.css', './js/app.js', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => { /* first load offline: nothing to cache yet */ }).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('kqe-shell-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Kalshi, weather, exchanges: straight to the network, never cached
  if (/\/(kalshi|sync|desktop)\//.test(url.pathname) || url.pathname.endsWith('/phone')) return; // desktop app: relay, account sync and status are live, never cached
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error()))),
  );
});
