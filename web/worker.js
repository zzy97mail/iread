// Only build-time public resources are eligible. Account data lives in IndexedDB, never here.
const version = 'iread-web-__VERSION__';
const paths = /*ASSETS*/[];
const allowed = new Set(paths);
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(version);
    const shell = paths.filter(path => !path.startsWith('/foliate/vendor/pdfjs/'));
    await cache.addAll(shell.map(path => new Request(path, { cache: 'reload' })));
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('iread-web-') && name !== version) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') void self.skipWaiting();
});
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || request.headers.has('Authorization')) return;
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!allowed.has(path)) return;
  event.respondWith((async () => {
    const cache = await caches.open(version);
    const hit = await cache.match(path);
    if (hit) return hit;
    const response = await fetch(request);
    if (response.status === 200 && !response.redirected) {
      await cache.put(path, response.clone()).catch(() => {});
    }
    return response;
  })());
});
