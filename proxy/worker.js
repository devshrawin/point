// Point aircraft proxy — Cloudflare Worker.
// Free ADS-B APIs (adsb.lol, adsb.fi) send no CORS headers, so browsers can't
// call them directly. This worker forwards a single, validated query and adds CORS.
// Deploy: `npx wrangler deploy` (free tier), then set VITE_AIRCRAFT_PROXY to the URL.

const UPSTREAMS = [
  (lat, lon, nm) => `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${nm}`,
  (lat, lon, nm) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${nm}`,
];

function corsFor(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
    ...(origin === '*' ? {} : { Vary: 'Origin' }),
  };
}

function num(v, min, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

export default {
  async fetch(req, env) {
    // Optional allowlist: ALLOWED_ORIGINS="https://a.example,https://b.example". Unset → '*'.
    const allowed = (env?.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    let CORS = corsFor('*');
    if (allowed.length) {
      const origin = req.headers.get('Origin');
      if (!origin || !allowed.includes(origin)) {
        return new Response('origin not allowed', { status: 403, headers: { Vary: 'Origin' } });
      }
      CORS = corsFor(origin);
    }
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (req.method !== 'GET') return new Response('method not allowed', { status: 405, headers: CORS });

    const q = new URL(req.url).searchParams;
    const lat = num(q.get('lat'), -90, 90);
    const lon = num(q.get('lon'), -180, 180);
    const nm = num(q.get('nm') ?? 25, 1, 100);
    if (lat === null || lon === null || nm === null) {
      return new Response('bad params: lat, lon, nm(1-100)', { status: 400, headers: CORS });
    }
    // Round to ~1 km so nearby users share the edge cache.
    const la = lat.toFixed(2), lo = lon.toFixed(2), d = Math.round(nm);

    let retryAfter = null;
    let all429 = true;
    for (const build of UPSTREAMS) {
      try {
        const r = await fetch(build(la, lo, d), { cf: { cacheTtl: 5, cacheEverything: true } });
        if (r.ok) {
          return new Response(r.body, {
            headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'max-age=5' },
          });
        }
        if (r.status === 429) retryAfter ??= r.headers.get('Retry-After');
        else all429 = false;
      } catch {
        all429 = false;
        /* try next upstream */
      }
    }
    if (all429) {
      return new Response('upstream rate limited', {
        status: 429,
        headers: { ...CORS, 'Retry-After': retryAfter ?? '10' },
      });
    }
    return new Response('upstream error', { status: 502, headers: CORS });
  },
};
