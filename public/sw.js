/* Point service worker. Build step (vite.config.ts) injects the precache list and version below. */
const VERSION = '__VERSION__';
const PRECACHE = ['__PRECACHE__'];
const SHELL_CACHE = `point-shell-${VERSION}`;
const DEM_CACHE = 'point-dem-v1';
const OSM_CACHE = 'point-osm-v1';
const DAY = 86400000;
const DEM = { name: DEM_CACHE, max: 300, ttl: 30 * DAY };
const OSM = { name: OSM_CACHE, max: 200, ttl: 7 * DAY };

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((c) =>
      Promise.all(PRECACHE.map((u) => c.add(new Request(u, { cache: 'reload' })))),
    ),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const k of await caches.keys()) {
        if (k.startsWith('point-shell-') && k !== SHELL_CACHE) await caches.delete(k);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

// Keep a fetch-time stamp in a header so we can expire entries without opaque-response issues.
// Runs off the response path (via event.waitUntil); failures (quota etc.) are swallowed by the caller.
async function put(cfg, req, res) {
  const cache = await caches.open(cfg.name);
  const body = await res.blob();
  const headers = new Headers(res.headers);
  headers.set('x-point-cached', String(Date.now()));
  await cache.put(req, new Response(body, { status: res.status, statusText: res.statusText, headers }));
  const keys = await cache.keys(); // insertion order: oldest first
  for (let i = 0; i < keys.length - cfg.max; i++) await cache.delete(keys[i]);
}
function store(event, cfg, req, res) {
  event.waitUntil(put(cfg, req, res.clone()).catch(() => {}));
}
function fresh(cfg, res) {
  const t = Number(res.headers.get('x-point-cached') || 0);
  return Date.now() - t < cfg.ttl;
}

async function cacheFirst(event, cfg, req) {
  const cache = await caches.open(cfg.name);
  const hit = await cache.match(req);
  if (hit && fresh(cfg, hit)) return hit;
  try {
    const res = await fetch(req);
    if (res.ok) store(event, cfg, req, res);
    return res;
  } catch (err) {
    if (hit) return hit; // stale beats nothing when offline
    throw err;
  }
}

async function networkFirst(event, cfg, req) {
  try {
    const res = await fetch(req);
    if (res.ok) store(event, cfg, req, res);
    return res;
  } catch (err) {
    const hit = await (await caches.open(cfg.name)).match(req);
    if (hit && fresh(cfg, hit)) return hit;
    throw err;
  }
}

const NAV_TIMEOUT_MS = 3000;
async function cachedShell() {
  return (await caches.match('./index.html')) || (await caches.match('./'));
}
// Network-first with a timeout race: slow networks fall back to the cached shell.
async function navigate(event, req) {
  // no-cache: revalidate index.html so a still-fresh HTTP-cached copy (GitHub Pages sends max-age=600)
  // cannot point at hashed assets a newer deploy already removed.
  const net = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then((res) => {
    if (res.ok) event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.put('./index.html', res.clone())).catch(() => {}));
    return res;
  });
  net.catch(() => {}); // avoid unhandled rejection if the timeout wins
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), NAV_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
    return (await cachedShell()) || net; // nothing cached: keep waiting for the network
  } catch {
    return (await cachedShell()) || Response.error();
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // Overpass POST etc: network only
  const url = new URL(req.url);

  if (url.hostname === 's3.amazonaws.com' && url.pathname.startsWith('/elevation-tiles-prod/')) {
    event.respondWith(cacheFirst(event, DEM, req));
    return;
  }
  if (/(^|\.)tile\.openstreetmap\.org$/.test(url.hostname)) {
    event.respondWith(networkFirst(event, OSM, req));
    return;
  }
  if (url.origin !== self.location.origin) return; // everything else cross-origin: network only

  if (req.mode === 'navigate') {
    event.respondWith(navigate(event, req));
    return;
  }
  // Same-origin static: cache-first from the precache, falling back to network (+ runtime fill for /assets/).
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(async (hit) => {
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && url.pathname.includes('/assets/')) {
        const copy = res.clone();
        event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.put(req, copy)).catch(() => {}));
      }
      return res;
    }),
  );
});
