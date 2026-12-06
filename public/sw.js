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
async function put(cfg, req, res) {
  const cache = await caches.open(cfg.name);
  const body = await res.clone().blob();
  const headers = new Headers(res.headers);
  headers.set('x-point-cached', String(Date.now()));
  await cache.put(req, new Response(body, { status: res.status, statusText: res.statusText, headers }));
  const keys = await cache.keys(); // insertion order: oldest first
  for (let i = 0; i < keys.length - cfg.max; i++) await cache.delete(keys[i]);
}
function fresh(cfg, res) {
  const t = Number(res.headers.get('x-point-cached') || 0);
  return Date.now() - t < cfg.ttl;
}

async function cacheFirst(cfg, req) {
  const cache = await caches.open(cfg.name);
  const hit = await cache.match(req);
  if (hit && fresh(cfg, hit)) return hit;
  try {
    const res = await fetch(req);
    if (res.ok) await put(cfg, req, res);
    return res;
  } catch (err) {
    if (hit) return hit; // stale beats nothing when offline
    throw err;
  }
}

async function networkFirst(cfg, req) {
  try {
    const res = await fetch(req);
    if (res.ok) await put(cfg, req, res);
    return res;
  } catch (err) {
    const hit = await (await caches.open(cfg.name)).match(req);
    if (hit && fresh(cfg, hit)) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // Overpass POST etc: network only
  const url = new URL(req.url);

  if (url.hostname === 's3.amazonaws.com' && url.pathname.startsWith('/elevation-tiles-prod/')) {
    event.respondWith(cacheFirst(DEM, req));
    return;
  }
  if (/(^|\.)tile\.openstreetmap\.org$/.test(url.hostname)) {
    event.respondWith(networkFirst(OSM, req));
    return;
  }
  if (url.origin !== self.location.origin) return; // everything else cross-origin: network only

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(async () => (await caches.match('./index.html')) || (await caches.match('./')) || Response.error()),
    );
    return;
  }
  // Same-origin static: cache-first from the precache, falling back to network (+ runtime fill for /assets/).
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(async (hit) => {
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && url.pathname.includes('/assets/')) {
        (await caches.open(SHELL_CACHE)).put(req, res.clone());
      }
      return res;
    }),
  );
});
