// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeoSensor, POLL_AFTER_MS, WATCH_STALL_MS } from './geo';

interface Mock {
  ok: (c: Partial<GeolocationCoordinates>, ts?: number) => void;
  err: (code: number) => void;
  watches: number;
  cleared: number;
  polls: number;
  /** Resolves / rejects the outstanding poll. */
  pollOk: (c: Partial<GeolocationCoordinates>, ts?: number) => void;
  pollErr: (code: number) => void;
}
function mockGeo(): Mock {
  let ok: PositionCallback | null = null;
  let err: PositionErrorCallback | null = null;
  let pOk: PositionCallback | null = null;
  let pErr: PositionErrorCallback | null = null;
  const coords = (c: Partial<GeolocationCoordinates>): GeolocationCoordinates => ({ latitude: 1, longitude: 2, altitude: null, altitudeAccuracy: null, accuracy: 10, heading: null, speed: null, ...c }) as GeolocationCoordinates;
  const m: Mock = {
    watches: 0,
    cleared: 0,
    polls: 0,
    pollOk: (c, ts = 1) => pOk?.({ coords: coords(c), timestamp: ts } as GeolocationPosition),
    pollErr: (code) => pErr?.({ code, message: 'x', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError),
    ok: (c, ts = 1) => ok?.({ coords: { latitude: 1, longitude: 2, altitude: null, altitudeAccuracy: null, accuracy: 10, heading: null, speed: null, ...c }, timestamp: ts } as GeolocationPosition),
    err: (code) => err?.({ code, message: 'x', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError),
  };
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: {
      watchPosition: (s: PositionCallback, e: PositionErrorCallback) => {
        ok = s;
        err = e;
        return ++m.watches;
      },
      clearWatch: () => void m.cleared++,
      getCurrentPosition: (s: PositionCallback, e: PositionErrorCallback) => {
        pOk = s;
        pErr = e;
        m.polls++;
      },
    },
  });
  return m;
}

afterEach(() => vi.useRealTimers());

describe('GeoSensor', () => {
  it('plumbs altitude, altitudeAccuracy and timestamp; maps NaN to null', () => {
    const m = mockGeo();
    const g = new GeoSensor();
    const got: unknown[] = [];
    g.onPosition((p) => got.push(p));
    g.start();
    m.ok({ altitude: 12.5, altitudeAccuracy: 3 }, 777);
    m.ok({ altitude: NaN, altitudeAccuracy: NaN, accuracy: NaN });
    expect(got[0]).toMatchObject({ lat: 1, lon: 2, altitude: 12.5, altitudeAccuracy: 3, accuracy: 10, timestamp: 777 });
    expect(got[1]).toMatchObject({ altitude: null, altitudeAccuracy: null, accuracy: 100 });
    g.stop();
  });

  it('drops fixes without finite coordinates', () => {
    const m = mockGeo();
    const g = new GeoSensor();
    g.start();
    m.ok({ latitude: NaN });
    expect(g.position).toBeNull();
    g.stop();
  });

  it('reports unsupported geolocation through the error channel instead of staying silent', () => {
    const g = new GeoSensor();
    const errs: number[] = [];
    g.onError((e) => errs.push(e.code));
    const desc = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: undefined });
    g.start();
    expect(errs).toEqual([2]);
    if (desc) Object.defineProperty(navigator, 'geolocation', desc);
  });

  it('restarts a stalled watch, but not after permission was denied; stop() clears the timer', () => {
    vi.useFakeTimers();
    const m = mockGeo();
    const g = new GeoSensor();
    let t = 0;
    g.now = () => t;
    g.start();
    t += WATCH_STALL_MS + 1000;
    vi.advanceTimersByTime(5000);
    expect(m.watches).toBe(2);
    expect(m.cleared).toBe(1);
    m.err(1);
    t += WATCH_STALL_MS * 3;
    vi.advanceTimersByTime(20_000);
    expect(m.watches).toBe(2);
    g.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a TIMEOUT error counts as activity and does not trigger a restart', () => {
    vi.useFakeTimers();
    const m = mockGeo();
    const g = new GeoSensor();
    let t = 0;
    g.now = () => t;
    g.start();
    t += WATCH_STALL_MS - 1000;
    m.err(3);
    t += 10_000;
    vi.advanceTimersByTime(5000);
    expect(m.watches).toBe(1);
    g.stop();
  });

  it('double start does not create a second watch', () => {
    const m = mockGeo();
    const g = new GeoSensor();
    g.start();
    g.start();
    expect(m.watches).toBe(1);
    g.stop();
  });

  describe('stationary poll', () => {
    const setup = (): { m: Mock; g: GeoSensor; got: unknown[]; adv: (ms: number) => void } => {
      vi.useFakeTimers();
      const m = mockGeo();
      const g = new GeoSensor();
      let t = 0;
      g.now = () => t;
      const got: unknown[] = [];
      g.onPosition((p) => got.push(p));
      g.start();
      return { m, g, got, adv: (ms) => { for (let i = 0; i < ms / 5000; i++) { t += 5000; vi.advanceTimersByTime(5000); } } };
    };

    it('polls getCurrentPosition once after 20 s without a fix, then every 20 s while silent; not while the watch delivers', () => {
      const { m, g, adv } = setup();
      adv(POLL_AFTER_MS - 5000);
      expect(m.polls).toBe(0);
      m.ok({}, 10); // watch delivered at t=15 s
      adv(15_000);
      expect(m.polls).toBe(0);
      adv(10_000); // 20+ s since the last fix
      expect(m.polls).toBe(1);
      m.pollOk({ latitude: 5 }, 11);
      expect(g.position?.lat).toBe(5);
      adv(15_000);
      expect(m.polls).toBe(1);
      adv(5000);
      expect(m.polls).toBe(2);
      g.stop();
    });

    it('never overlaps polls, and ignores a poll timeout (watch restart stays at 45 s)', () => {
      const { m, g, adv } = setup();
      adv(60_000);
      expect(m.polls).toBe(1); // still outstanding: no second one
      m.pollErr(3);
      adv(5000);
      expect(m.polls).toBe(2);
      expect(m.watches).toBeGreaterThanOrEqual(2); // 45 s restart still happens
      g.stop();
    });

    it('de-duplicates a poll that repeats the watch fix; forwards a denial', () => {
      const { m, g, got, adv } = setup();
      const errs: number[] = [];
      g.onError((e) => errs.push(e.code));
      m.ok({}, 77);
      adv(25_000);
      expect(m.polls).toBe(1);
      m.pollOk({}, 77);
      expect(got).toHaveLength(1);
      adv(20_000);
      m.pollErr(1);
      expect(errs).toEqual([1]);
      g.stop();
    });

    it('does not poll while hidden, and stop() leaves no timers', () => {
      const { m, g, adv } = setup();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      adv(60_000);
      expect(m.polls).toBe(0);
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      adv(5000);
      expect(m.polls).toBe(1);
      g.stop();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
