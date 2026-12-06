// Point — aircraft helper, single file, no dependencies.
// Paste this whole file into a Cloudflare Worker ("Create Worker" → "Edit code" → replace → "Deploy").
// Free ADS-B APIs (adsb.lol, adsb.fi) send no CORS headers, so the Point web app can't call them
// directly from the phone. This worker forwards one validated query and adds CORS.
// Then in Point: More → Settings → Advanced → Helper address → paste https://<name>.<you>.workers.dev
//
// Only GET /?lat=..&lon=..&nm=.. is served. Your location goes only to adsb.lol / adsb.fi.

const ALLOWED_ORIGINS = ['https://devshrawin.github.io', 'http://localhost:5173', 'http://localhost:4173'];

const UPSTREAMS = [
  (lat, lon, nm) => `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${nm}`,
  (lat, lon, nm) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${nm}`,
];

function num(v, min, max) {
  const n = Number(v);
  return v !== null && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);
    const h = cors(allowed ? origin : ALLOWED_ORIGINS[0]);
    if (request.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: h });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: h });
    if (origin && !allowed) return new Response('Origin not allowed', { status: 403, headers: h });

    const q = new URL(request.url).searchParams;
    const lat = num(q.get('lat'), -90, 90);
    const lon = num(q.get('lon'), -180, 180);
    const nm = num(q.get('nm'), 1, 100);
    if (lat === null || lon === null || nm === null) {
      return new Response(JSON.stringify({ error: 'lat, lon, nm required' }), { status: 400, headers: { ...h, 'Content-Type': 'application/json' } });
    }
    const la = lat.toFixed(4);
    const lo = lon.toFixed(4);
    const n = Math.round(nm);
    for (const build of UPSTREAMS) {
      try {
        const r = await fetch(build(la, lo, n), { headers: { 'User-Agent': 'point-aircraft-helper' }, cf: { cacheTtl: 5 } });
        if (!r.ok) continue;
        const body = await r.text();
        return new Response(body, { status: 200, headers: { ...h, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=5' } });
      } catch {
        /* try next upstream */
      }
    }
    return new Response(JSON.stringify({ error: 'upstreams unavailable' }), { status: 502, headers: { ...h, 'Content-Type': 'application/json' } });
  },
};
