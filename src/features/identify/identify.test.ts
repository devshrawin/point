import { describe, expect, it, vi } from 'vitest';
import { coverCrop, fitMax, identifyTarget, identifyUrl, IdentifyError } from './identify';
import type { IdentifyContext } from './context';

const context: IdentifyContext = { user: { lat: 1, lon: 2 }, pois: [], localTime: 'now' };
const ok = { name: 'X', kind: 'tower', confidence: 0.7, summary: 's', facts: ['f'], usedContext: ['heading'] };
const run = (fetch: typeof globalThis.fetch, extra = {}) =>
  identifyTarget({ proxyUrl: 'https://w.dev/', image: 'QUJD', context, fetch, ...extra });
const kind = async (p: Promise<unknown>) => p.then(() => null, (e: IdentifyError) => e);

describe('geometry', () => {
  it('coverCrop centres and crops the long axis', () => {
    // 1600x1200 video in a tall 300x600 pane: height fits, width is cropped
    const c = coverCrop(1600, 1200, { width: 300, height: 600 });
    expect(c.sh).toBeCloseTo(1200);
    expect(c.sw).toBeCloseTo(600);
    expect(c.sx).toBeCloseTo(500);
    expect(c.sy).toBeCloseTo(0);
  });
  it('fitMax caps the long side without upscaling', () => {
    expect(fitMax(2000, 1000)).toEqual({ width: 1024, height: 512 });
    expect(fitMax(500, 300)).toEqual({ width: 500, height: 300 });
  });
  it('identifyUrl', () => {
    expect(identifyUrl('https://w.dev/')).toBe('https://w.dev/identify');
    expect(identifyUrl('https://w.dev/identify')).toBe('https://w.dev/identify');
  });
  it('identifyUrl cleans a pasted helper address (scheme, spaces, http, query)', () => {
    expect(identifyUrl(' w.dev ')).toBe('https://w.dev/identify');
    expect(identifyUrl('http://w.dev/?lat=1')).toBe('https://w.dev/identify');
  });
});

describe('identifyTarget', () => {
  it('posts JSON and returns the typed result', async () => {
    const f = vi.fn(async () => Response.json(ok));
    expect(await run(f as never)).toEqual(ok);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://w.dev/identify');
    expect(JSON.parse(init.body as string)).toEqual({ image: 'QUJD', context });
  });
  it('no-proxy', async () => {
    const e = await kind(identifyTarget({ proxyUrl: '', image: 'x', context }));
    expect(e?.kind).toBe('no-proxy');
  });
  it('network', async () => {
    const e = await kind(run((async () => { throw new TypeError('fail'); }) as never));
    expect(e?.kind).toBe('network');
  });
  it('aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const e = await kind(run((async () => { throw new DOMException('x', 'AbortError'); }) as never, { signal: ac.signal }));
    expect(e?.kind).toBe('aborted');
  });
  it('rate-limited with Retry-After', async () => {
    const e = await kind(run((async () => new Response('{}', { status: 429, headers: { 'Retry-After': '7' } })) as never));
    expect(e?.kind).toBe('rate-limited');
    expect(e?.retryAfterSec).toBe(7);
  });
  it('upstream with message and status', async () => {
    const e = await kind(run((async () => Response.json({ error: 'upstream timeout' }, { status: 502 })) as never));
    expect(e).toMatchObject({ kind: 'upstream', status: 502, message: 'upstream timeout' });
  });
  it('upstream on malformed success body', async () => {
    const e = await kind(run((async () => Response.json({ nope: 1 })) as never));
    expect(e?.kind).toBe('upstream');
  });
  it('times out with a network error "Timed out"', async () => {
    vi.useFakeTimers();
    try {
      const hang = ((_u: string, init: RequestInit) =>
        new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as never;
      const p = kind(run(hang));
      await vi.advanceTimersByTimeAsync(45_000);
      const e = await p;
      expect(e).toMatchObject({ kind: 'network', message: 'Timed out' });
    } finally {
      vi.useRealTimers();
    }
  });
  it('caller abort stays aborted, not timed out', async () => {
    const ac = new AbortController();
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as never;
    const p = kind(run(hang, { signal: ac.signal }));
    ac.abort();
    expect((await p)?.kind).toBe('aborted');
  });
  it('a cancel while the body is being read is "aborted", not an invalid response', async () => {
    const ac = new AbortController();
    const f = (async () =>
      ({ ok: true, status: 200, headers: new Headers(), json: () => { ac.abort(); return Promise.reject(new DOMException('x', 'AbortError')); } })) as never;
    expect((await kind(run(f, { signal: ac.signal })))?.kind).toBe('aborted');
  });
  it('capture errors carry a specific message', async () => {
    const e = await kind(identifyTarget({ proxyUrl: 'https://w.dev', context, video: { videoWidth: 0, videoHeight: 0 } as HTMLVideoElement }));
    expect(e).toMatchObject({ kind: 'capture', message: 'camera not ready' });
  });
});

describe('provider-aware consent', () => {
  it('consent is bound to the provider it was given for', async () => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const { CONSENT_KEY, consentValue, hasConsent } = await import('./ui');
    expect(hasConsent('claude')).toBe(false);
    store.set(CONSENT_KEY, consentValue('claude'));
    expect(hasConsent('claude')).toBe(true);
    expect(hasConsent('gemini-key')).toBe(false);
    expect(hasConsent('gemini')).toBe(false);
    store.set(CONSENT_KEY, '1'); // legacy boolean: re-ask once
    expect(hasConsent('claude')).toBe(false);
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });
});
