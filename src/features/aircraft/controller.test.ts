import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import adsblol from './fixtures/adsblol.json';
import opensky from './fixtures/opensky.json';
import { createAircraftController } from './controller';
import { createAircraftSource } from './sources';

vi.mock('./msl', async (orig) => ({ ...(await orig<typeof import('./msl')>()), loadGeoid: async () => null }));

const obs = { lat: 40.64, lon: -73.78, eyeElev: 2 };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});
afterEach(() => vi.useRealTimers());

describe('polling, rate limit and backoff', () => {
  it('polls at >= 10 s spacing', async () => {
    const fetchImpl = vi.fn(async () => ok(adsblol));
    const c = createAircraftController({ getObserver: () => obs, fetchImpl, minIntervalMs: 1000, isHidden: () => false });
    const updates: number[] = [];
    c.onUpdate((u) => updates.push(u.ts));
    c.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // min interval clamped to 10 s
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(updates.length).toBe(2);
    expect(c.getAircraft().length).toBeGreaterThan(0);
    c.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('backs off exponentially on 429 and falls back, then recovers primary', async () => {
    const calls: string[] = [];
    let primaryDown = true;
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(new URL(url).host);
      if (url.includes('adsb.lol')) return primaryDown ? new Response('', { status: 429 }) : ok(adsblol);
      if (url.includes('airplanes.live')) return new Response('', { status: 503 });
      return ok(opensky);
    });
    const source = createAircraftSource({ fetchImpl });
    const r1 = await source.fetchNearby(40, -73, 40);
    expect(r1.provider).toBe('opensky');
    expect(calls).toEqual(['api.adsb.lol', 'api.airplanes.live', 'opensky-network.org']);
    // providers blocked for 10 s => immediate re-poll skips them
    expect(source.nextAllowedAt()).toBe(Date.now() + 10_000);
    vi.advanceTimersByTime(10_000);
    calls.length = 0;
    await source.fetchNearby(40, -73, 40);
    expect(calls).toEqual(['api.adsb.lol', 'api.airplanes.live', 'opensky-network.org']);
    // second failure doubles backoff to 20 s: primary skipped at +10 s
    vi.advanceTimersByTime(10_000);
    calls.length = 0;
    await source.fetchNearby(40, -73, 40);
    expect(calls).toEqual(['opensky-network.org']);
    primaryDown = false;
    vi.advanceTimersByTime(10_000);
    calls.length = 0;
    const r = await source.fetchNearby(40, -73, 40);
    expect(r.provider).toBe('adsb.lol');
    expect(calls).toEqual(['api.adsb.lol']);
  });

  it('honours Retry-After and surfaces errors', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '60' } }));
    const s2 = createAircraftSource({
      fetchImpl,
      providers: [{ id: 'x', name: 'x', buildUrl: () => 'https://x/', parse: () => [] }],
    });
    await expect(s2.fetchNearby(0, 0, 10)).rejects.toThrow('429');
    expect(s2.nextAllowedAt()).toBe(Date.now() + 60_000);
  });

  it('pauses while hidden and resumes', async () => {
    let hidden = true;
    const doc = new EventTarget();
    vi.stubGlobal('document', doc);
    const fetchImpl = vi.fn(async () => ok(adsblol));
    const c = createAircraftController({ getObserver: () => obs, fetchImpl, isHidden: () => hidden });
    c.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).not.toHaveBeenCalled();
    hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    c.stop();
    vi.unstubAllGlobals();
  });

  it('waits for an observer', async () => {
    let o: typeof obs | null = null;
    const fetchImpl = vi.fn(async () => ok(adsblol));
    const c = createAircraftController({ getObserver: () => o, fetchImpl, isHidden: () => false });
    c.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchImpl).not.toHaveBeenCalled();
    o = obs;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    c.stop();
  });
});

describe('stop() with a fetch in flight', () => {
  it('drops late results and errors', async () => {
    let resolve!: (r: Response) => void;
    let reject!: (e: unknown) => void;
    const mk = (kind: 'ok' | 'err') =>
      vi.fn(
        () =>
          new Promise<Response>((res, rej) => {
            resolve = res;
            reject = rej;
            void kind;
          }),
      );
    for (const kind of ['ok', 'err'] as const) {
      const fetchImpl = mk(kind);
      const c = createAircraftController({ getObserver: () => obs, fetchImpl, isHidden: () => false });
      const updates: unknown[] = [];
      const errs: unknown[] = [];
      c.onUpdate((u) => updates.push(u));
      c.onError((e) => errs.push(e));
      c.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      c.stop();
      if (kind === 'ok') resolve(ok(adsblol));
      else reject(new Error('late'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(updates).toEqual([]);
      expect(errs).toEqual([]);
      expect(c.getAircraft()).toEqual([]);
      // (the source may try its next provider after a failure; the controller must not poll again)
      expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(kind === 'ok' ? 1 : 3);
    }
  });
});

describe('MSL conversion and count', () => {
  const airborne = (over = {}) => ({ id: 'abc123', lat: 47.4, lon: 8.5, altM: 1000, onGround: false, lastSeenTs: Date.now(), altEllipsoidal: true, ...over });
  it('subtracts geoid undulation from ellipsoidal altitudes and exposes the airborne count', async () => {
    const source = {
      nextAllowedAt: () => 0,
      fetchNearby: vi.fn(async () => ({ provider: 'x', aircraft: [airborne(), airborne({ id: 'b', onGround: true, altM: 0, altEllipsoidal: false }), airborne({ id: 'c', altEllipsoidal: false })] })),
    } as never;
    const n = vi.fn(() => 48);
    const c = createAircraftController({ getObserver: () => obs, source, isHidden: () => false, loadGeoid: async () => n });
    const counts: number[] = [];
    c.onCount((k) => counts.push(k));
    expect(c.count).toBe(0);
    c.start();
    await vi.advanceTimersByTimeAsync(5);
    const a = c.getAircraft();
    expect(a.find((x) => x.id === 'abc123')!.altM).toBe(952);
    expect(a.find((x) => x.id === 'abc123')!.altEllipsoidal).toBeUndefined();
    expect(a.find((x) => x.id === 'c')!.altM).toBe(1000); // baro-only: untouched
    expect(c.count).toBe(2);
    expect(counts).toEqual([2]);
    c.stop();
  });
  it('negative undulation raises MSL; geoid load failure leaves data usable', async () => {
    const mk = (load: () => Promise<((a: number, b: number) => number) | null>) => {
      const source = { nextAllowedAt: () => 0, fetchNearby: async () => ({ provider: 'x', aircraft: [airborne({ lat: 19, lon: 73 })] }) } as never;
      return createAircraftController({ getObserver: () => obs, source, isHidden: () => false, loadGeoid: load });
    };
    const c1 = mk(async () => () => -60);
    c1.start();
    await vi.advanceTimersByTimeAsync(5);
    expect(c1.getAircraft()[0]!.altM).toBe(1060);
    c1.stop();
    const c2 = mk(async () => { throw new Error('chunk'); });
    c2.start();
    await vi.advanceTimersByTimeAsync(5);
    expect(c2.getAircraft()[0]!.altM).toBe(1000);
    c2.stop();
  });
});
