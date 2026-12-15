/* Screen Room service worker — makes the app installable and opens fast/offline.
   Bump VERSION whenever you change files in /public so installed apps update. */
const VERSION = 'sr-v6.0.0';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/logo-256.png', '/icons/favicon-64.png', '/home.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (['/signal', '/config', '/health', '/android', '/app.apk', '/api'].some((p) => url.pathname.startsWith(p))) return;

  // Network first (always get the newest version when online), cache as fallback.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: e.request.mode === 'navigate' })
        .then((hit) => hit || (e.request.mode === 'navigate' ? caches.match('/') : undefined)))
  );
});
