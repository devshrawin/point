// Deploy/PWA/proxy guards: aircraft routes of both Workers, standalone paste worker, SW + manifest + head sanity.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorker } from '../proxy/worker.js';
import paste from '../proxy/aircraft-paste.js';
import pasteSrc from '../proxy/aircraft-paste.js?raw';
import swSrc from '../public/sw.js?raw';
import manifestSrc from '../public/manifest.webmanifest?raw';
import indexHtml from '../index.html?raw';

const publicFiles = Object.keys(import.meta.glob('../public/**/*', { query: '?url' }));
const ORIGIN = 'https://devshrawin.github.io';
const get = (w: { fetch: (r: Request, e?: Record<string, unknown>) => Promise<Response> }, qs: string, origin: string | null = ORIGIN, env = {}) =>
  w.fetch(new Request(`https://w.dev/${qs}`, { headers: origin ? { Origin: origin } : {} }), env);

afterEach(() => vi.unstubAllGlobals());

describe.each([
  ['worker.js', createWorker()],
  ['aircraft-paste.js', paste],
])('%s aircraft route', (_n, w) => {
  it.each(['', '?', '?lat=&lon=&nm=5', '?lat=19&nm=5', '?lat=abc&lon=1&nm=5', '?lat=91&lon=1&nm=5', '?lat=1&lon=181&nm=5', '?lat=1&lon=1&nm=0', '?lat=1&lon=1&nm=101'])(
    'rejects %j with 400 and never calls upstream',
    async (qs) => {
      const f = vi.fn();
      vi.stubGlobal('fetch', f);
      const r = await get(w, qs);
      expect(r.status).toBe(400);
      expect(f).not.toHaveBeenCalled();
    },
  );
  it('forwards a valid query only to the whitelisted ADS-B hosts', async () => {
    const f = vi.fn().mockResolvedValue(new Response('{"ac":[]}', { status: 200 }));
    vi.stubGlobal('fetch', f);
    const r = await get(w, '?lat=19.07&lon=72.87&nm=30');
    expect(r.status).toBe(200);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
    expect(new URL(f.mock.calls[0][0]).hostname).toBe('api.adsb.lol');
  });
  it('falls over to adsb.fi, then 502 without leaking upstream detail', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('secret upstream detail')).mockResolvedValueOnce(new Response('x', { status: 500 }));
    vi.stubGlobal('fetch', f);
    const r = await get(w, '?lat=1&lon=1&nm=5');
    expect(new URL(f.mock.calls[1][0]).hostname).toBe('opendata.adsb.fi');
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('secret');
  });
  it('answers preflight for an allowed origin', async () => {
    const r = await w.fetch(new Request('https://w.dev/', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), {});
    expect(r.status).toBeLessThan(300);
    expect(r.headers.get('Access-Control-Allow-Methods')).toContain('GET');
  });
});

describe('aircraft-paste.js', () => {
  const src = pasteSrc;
  it('is standalone (no import/require) so it can be pasted into the dashboard', () => {
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\brequire\(/);
  });
  it('refuses foreign origins and non-GET methods', async () => {
    expect((await get(paste, '?lat=1&lon=1&nm=5', 'https://evil.example')).status).toBe(403);
    const r = await (paste as { fetch: (r: Request) => Promise<Response> }).fetch(new Request('https://w.dev/', { method: 'POST', headers: { Origin: ORIGIN } }));
    expect(r.status).toBe(405);
  });
  it('allows a direct browser visit (no Origin) so the README test URL works', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')));
    expect((await get(paste, '?lat=19.07&lon=72.87&nm=30', null)).status).toBe(200);
  });
});

describe('worker.js origin allowlist', () => {
  it('403 for missing/foreign Origin once ALLOWED_ORIGINS is set', async () => {
    const w = createWorker();
    const env = { ALLOWED_ORIGINS: ORIGIN };
    expect((await get(w, '?lat=1&lon=1&nm=5', 'https://evil.example', env)).status).toBe(403);
    expect((await get(w, '?lat=1&lon=1&nm=5', null, env)).status).toBe(403);
  });
});

describe('service worker + manifest + head', () => {
  const sw = swSrc;
  it('keeps the placeholders the build plugin replaces', () => {
    expect(sw).toContain("['__PRECACHE__']");
    expect(sw).toContain("'__VERSION__'");
  });
  it('revalidates index.html on navigation (no stale HTTP-cached shell after a deploy)', () => {
    expect(sw).toMatch(/fetch\(req\.url, \{ cache: 'no-cache'/);
  });
  it('manifest paths are relative and every icon exists', () => {
    const m = JSON.parse(manifestSrc);
    expect(m.start_url).toBe('./');
    expect(m.scope).toBe('./');
    expect(m.display).toBe('standalone');
    for (const i of m.icons) {
      expect(i.src.startsWith('/')).toBe(false);
      expect(publicFiles).toContain(`../public/${i.src}`);
    }
    expect(m.icons.some((i: { purpose: string }) => i.purpose === 'maskable')).toBe(true);
  });
  it('index.html head has iOS PWA tags and no absolute-root URLs', () => {
    const html = indexHtml;
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain('apple-mobile-web-app-capable');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).not.toMatch(/(href|src)="\/(?!src\/)/);
  });
});
