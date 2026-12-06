import { describe, expect, it } from 'vitest';
import { bearingTo, curvatureDrop, destination, haversine, angleDiff, norm360 } from './math';

describe('geo math', () => {
  it('haversine: Paris-London ~343.5 km', () => {
    const d = haversine({ lat: 48.8566, lon: 2.3522 }, { lat: 51.5074, lon: -0.1278 });
    expect(d / 1000).toBeGreaterThan(343);
    expect(d / 1000).toBeLessThan(344.5);
  });

  it('haversine: one degree of latitude ~111.19 km', () => {
    expect(haversine({ lat: 0, lon: 0 }, { lat: 1, lon: 0 })).toBeCloseTo(111195, -2);
  });

  it('bearing: cardinal directions', () => {
    const o = { lat: 10, lon: 10 };
    expect(bearingTo(o, { lat: 11, lon: 10 })).toBeCloseTo(0, 5);
    expect(bearingTo(o, { lat: 10, lon: 11 })).toBeCloseTo(90, 0);
    expect(bearingTo(o, { lat: 9, lon: 10 })).toBeCloseTo(180, 5);
    expect(bearingTo(o, { lat: 10, lon: 9 })).toBeCloseTo(270, 0);
  });

  it('destination round-trips through haversine and bearing', () => {
    const o = { lat: 46.5, lon: 8.2 };
    for (const [b, d] of [[0, 1000], [37, 12345], [200, 50000], [315, 800]] as const) {
      const p = destination(o, b, d);
      expect(haversine(o, p)).toBeCloseTo(d, 1);
      expect(Math.abs(angleDiff(bearingTo(o, p), b))).toBeLessThan(1e-6);
    }
  });

  it('curvature drop at 10 km with refraction ~6.83 m', () => {
    expect(curvatureDrop(10000)).toBeCloseTo(6.83, 1);
    expect(curvatureDrop(0)).toBe(0);
  });

  it('angle helpers', () => {
    expect(norm360(-10)).toBe(350);
    expect(angleDiff(350, 10)).toBe(-20);
    expect(angleDiff(10, 350)).toBe(20);
  });
});
