const CACHE_NAME = 'smartbms-cache-v17';
// These are served from the /static mount, not /uploads (which holds
// uploaded floorplan images). Pointing at /uploads made every fetch 404, and
// because cache.addAll() rejects as a whole on any failure, the service
// worker never finished installing.
const STATIC_ASSETS = [
  '/static/vendor/chart.js-4.5.1/chart.umd.min.js',
  '/static/vendor/intro.js-7.2.0/intro.min.js',
  '/static/vendor/intro.js-7.2.0/introjs.min.css',
  '/static/vendor/fonts.css',
  '/static/icon.svg',
  '/static/vendor/dm-sans-5.3.0/files/dm-sans-latin-ext-wght-normal.woff2',
  '/static/vendor/dm-sans-5.3.0/files/dm-sans-latin-wght-normal.woff2',
  '/static/vendor/manrope-5.3.0/files/manrope-cyrillic-ext-wght-normal.woff2',
  '/static/vendor/manrope-5.3.0/files/manrope-cyrillic-wght-normal.woff2',
  '/static/vendor/manrope-5.3.0/files/manrope-greek-wght-normal.woff2',
  '/static/vendor/manrope-5.3.0/files/manrope-latin-ext-wght-normal.woff2',
  '/static/vendor/manrope-5.3.0/files/manrope-latin-wght-normal.woff2',
  '/static/vendor/manrope-5.3.0/files/manrope-vietnamese-wght-normal.woff2',
  '/static/bright_theme.css',
  '/static/admin_dashboard.css?v=6',
  '/static/admin_dashboard.js?v=1',
  '/static/workspace.css?v=8',
  '/static/workspace.js?v=5',
  '/static/device_enrollment.js?v=3',
  '/static/device_downlinks.js?v=1',
  '/static/device_configuration.js?v=1',
  '/static/device_map.js?v=1',
  '/static/device_map.css?v=1',
  '/static/management_tools.js?v=1',
  '/static/signin.css?v=4',
  '/static/signin.js?v=1',
  '/static/search.css?v=1',
  '/static/graphs.js?v=3',
  '/static/help_system.js?v=2',
  '/static/search_system.js?v=2',
  '/static/realtime_toasts.js',
  '/static/analytics_widget.js',
  '/static/bulk_import.js',
  '/static/onboarding_tour.js',
  '/static/generate_firmware.js?v=3'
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
        .catch(() => new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Offline | Smart Building</title><style>body{font:1rem/1.6 system-ui,sans-serif;background:#f3f6fb;color:#17253b;margin:15vh auto;padding:24px;max-width:480px}a{color:#245bdb}h1{line-height:1.2}</style><main><h1>You are offline</h1><p>Connect to the building network to view current readings and manage your workspace.</p><p>Live data is unavailable while you are offline.</p><a href="/">Try reconnecting</a></main></html>`, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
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
