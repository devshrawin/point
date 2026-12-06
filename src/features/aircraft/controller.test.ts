import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import adsblol from './fixtures/adsblol.json';
import opensky from './fixtures/opensky.json';
import { createAircraftController } from './controller';
import { createAircraftSource } from './sources';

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
