const CACHE_NAME = 'smartbms-cache-v19';
// Explicit static-asset allowlist for offline caching.
const STATIC_ASSETS = [
  '/static/vendor/fonts.css',
  '/static/icon.svg',
  '/static/vendor/dm-sans-5.3.0/files/dm-sans-latin-ext-wght-normal.woff2',
  '/static/vendor/dm-sans-5.3.0/files/dm-sans-latin-wght-normal.woff2'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      // Cache each asset independently so one bad entry cannot abort the
      // whole install the way addAll() does.
      .then(cache => Promise.all(
        STATIC_ASSETS.map(url =>
          cache.add(url).catch(err =>
            console.warn('[sw] skipped precache for', url, err)
          )
        )
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(key => key.startsWith('smartbms-cache-') && key !== CACHE_NAME)
            .map(key => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Network-first for HTML pages (always get fresh content)
  if (event.request.mode === 'navigate' || event.request.headers.get('accept')?.includes('text/html')) {
    event.respondWith(
      fetch(event.request)
        .catch(() => new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Offline | Smart Building</title><style>body{font:1rem/1.6 system-ui,sans-serif;background:#f6f7f9;color:#1c2029;margin:15vh auto;padding:24px;max-width:480px}a{color:#0043ce}h1{line-height:1.2}</style><main><h1>You are offline</h1><p>Connect to the building network to view current readings and manage your workspace.</p><p>Live data is unavailable while you are offline.</p><a href="/">Try reconnecting</a></main></html>`, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
    );
    return;
  }
  
  // Never cache API responses, uploaded maps or authenticated HTML.
  if (!STATIC_ASSETS.some(asset => url.pathname === new URL(asset, self.location.origin).pathname)) return;
  // Cache-first for the explicit, local static-asset allowlist only.
  event.respondWith(
    caches.match(event.request)
      .then(cached => cached || fetch(event.request).then(response => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      }))
      .catch(() => new Response('Offline', { status: 503 }))
  );
});
