// Kioku service worker (classic script, no imports).
// - App shell only: navigations, /assets/*, /manifest.webmanifest and /api/preview/theme.css are
//   network-first with a cache fallback; offline navigations get the cached /index.html.
// - Everything else (all other /api/*, /r/*, downloads, Range requests, non-GET) passes straight
//   through and is never cached: no API data and no file contents end up in a cache.
// - POST /share-target (Web Share Target): shared files go into a dedicated cache that the app
//   reads (and empties) on /files?shared=1; what it never collects expires after a day.
'use strict';

const SHELL_CACHE = 'kioku-shell-v1';
const SHARE_CACHE = 'kioku-share-target';
const SHARE_MAX_AGE = 24 * 3600 * 1000;
const INDEX = '/index.html';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== SHARE_CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
      await pruneShares();
    })(),
  );
});

/** Drop shares the app never collected (sign-in abandoned, tab closed); entries are `/share-target/<stamp>-<n>`. */
async function pruneShares() {
  if (!(await caches.has(SHARE_CACHE))) return;
  const cache = await caches.open(SHARE_CACHE);
  const cutoff = Date.now() - SHARE_MAX_AGE;
  for (const request of await cache.keys()) {
    const stamp = parseInt(new URL(request.url).pathname.slice('/share-target/'.length), 10);
    if (stamp < cutoff) await cache.delete(request);
  }
}

function isShellRequest(request, url) {
  if (request.mode === 'navigate') {
    // Downloads, raw links and the API are navigations too: never treat them as the shell.
    return !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/r/') && url.pathname !== '/share-target';
  }
  return url.pathname.startsWith('/assets/') || url.pathname === '/manifest.webmanifest' || url.pathname === '/api/preview/theme.css';
}

async function networkFirst(event, navigation) {
  const request = event.request;
  const cache = await caches.open(SHELL_CACHE);
  const key = navigation ? INDEX : request;
  let response;
  try {
    // Assets always revalidate (ETag → 304), even when a proxy stretched their max-age: an old
    // module next to a newer server breaks forms. Navigation requests cannot take an init.
    response = await fetch(request, navigation ? undefined : { cache: 'no-cache' });
  } catch (err) {
    const cached = await cache.match(key);
    if (cached) return cached;
    return Response.error();
  }
  const type = response.headers.get('content-type') || '';
  const storable = response.ok && response.type === 'basic' && !response.redirected && (!navigation || type.startsWith('text/html'));
  // The copy is written behind the response: a failed write (quota) must not cost the page its answer.
  if (storable) event.waitUntil(cache.put(key, response.clone()).catch(() => {}));
  return response;
}

async function receiveShare(request) {
  try {
    const data = await request.formData();
    // `activate` is rare: stale shares must not ride along with this one either.
    await pruneShares();
    const cache = await caches.open(SHARE_CACHE);
    const stamp = Date.now();
    let n = 0;
    const files = data.getAll('files').filter((f) => f && typeof f === 'object' && typeof f.arrayBuffer === 'function');
    for (const file of files) {
      const name = file.name || `shared-${stamp}-${n + 1}`;
      await cache.put(
        `/share-target/${stamp}-${n}`,
        new Response(file, {
          headers: {
            'content-type': file.type || 'application/octet-stream',
            'x-file-name': encodeURIComponent(name),
            'x-last-modified': String(file.lastModified || stamp),
          },
        }),
      );
      n += 1;
    }
    if (!files.length) {
      // Shared text/links without files become one small text file.
      const parts = ['title', 'text', 'url'].map((k) => data.get(k)).filter((v) => typeof v === 'string' && v.trim());
      if (parts.length) {
        const name = `shared-${new Date(stamp).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`;
        await cache.put(
          `/share-target/${stamp}-0`,
          new Response(`${parts.join('\n')}\n`, {
            headers: { 'content-type': 'text/plain;charset=utf-8', 'x-file-name': encodeURIComponent(name), 'x-last-modified': String(stamp) },
          }),
        );
      }
    }
  } catch (err) {
    // A malformed share must never strand the user on an error page.
  }
  return Response.redirect('/files?shared=1', 303);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET' || request.headers.has('range')) return;
  if (!isShellRequest(request, url)) return;
  event.respondWith(networkFirst(event, request.mode === 'navigate'));
});
