const SHELL_CACHE = 'beamdrop-shell-v17';
const SHARE_CACHE = 'beamdrop-shared-v1';

const APP_SHELL = [
  '/',
  '/index.html',
  '/css/styles.css',
  '/js/app.js',
  '/js/crypto.js',
  '/js/storage.js',
  '/js/webrtc.js',
  '/js/transfer.js',
  '/js/qr.js',
  '/js/zip.js',
  '/vendor/jsQR.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== SHARE_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Handle PWA Web Share Target POST
  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const files = formData.getAll('files').filter((f) => f && typeof f.size === 'number');
          const cache = await caches.open(SHARE_CACHE);
          const meta = [];

          for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const key = `/__shared_file__/${i}/${encodeURIComponent(f.name || `file-${i}`)}`;
            await cache.put(
              key,
              new Response(f, {
                headers: {
                  'Content-Type': f.type || 'application/octet-stream',
                  'X-File-Name': encodeURIComponent(f.name || `file-${i}`),
                },
              })
            );
            meta.push({ key, name: f.name || `file-${i}`, type: f.type || 'application/octet-stream' });
          }

          await cache.put(
            '/__shared_manifest__',
            new Response(JSON.stringify(meta), {
              headers: { 'Content-Type': 'application/json' },
            })
          );
        } catch {
          // Ignore share target errors
        }
        return Response.redirect('/?shared=1', 303);
      })()
    );
    return;
  }

  if (event.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  // Network-first for HTML navigation, stale-while-revalidate for static assets
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const fetchPromise = fetch(event.request)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(event.request, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
