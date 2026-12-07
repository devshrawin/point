// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeoSensor, WATCH_STALL_MS } from './geo';

interface Mock {
  ok: (c: Partial<GeolocationCoordinates>, ts?: number) => void;
  err: (code: number) => void;
  watches: number;
  cleared: number;
}
function mockGeo(): Mock {
  let ok: PositionCallback | null = null;
  let err: PositionErrorCallback | null = null;
  const m: Mock = {
    watches: 0,
    cleared: 0,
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
});
