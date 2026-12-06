import { describe, expect, it } from 'vitest';
import { destination } from '../../geo/math';
import { sunPosition } from './astro';
import { calibrateOnKnownPoint, calibrateOnSun, calibrateOnSunAt, SUN_SAFETY_WARNING } from './calibrate';

describe('calibrateOnSun', () => {
  it('returns additive heading/pitch offsets', () => {
    const r = calibrateOnSun({ heading: 200, pitch: 28 }, { az: 215, alt: 30 });
    expect(r).toEqual({ ok: true, headingOffset: 15, pitchOffset: 2 });
  });

  it('wraps across north', () => {
    const r = calibrateOnSun({ heading: 355, pitch: 30 }, { az: 5, alt: 30 });
    expect(r.ok && r.headingOffset).toBe(10);
    const r2 = calibrateOnSun({ heading: 5, pitch: 30 }, { az: 355, alt: 30 });
    expect(r2.ok && r2.headingOffset).toBe(-10);
  });

  it('rejects a low sun', () => {
    const r = calibrateOnSun({ heading: 90, pitch: 1 }, { az: 90, alt: 2 });
    expect(r).toMatchObject({ ok: false, reason: 'sun-too-low' });
    expect(calibrateOnSun({ heading: 90, pitch: 3 }, { az: 90, alt: 2.5 }).ok).toBe(true);
  });

  it('rejects pitch mismatch > 10 deg, accepts exactly 10', () => {
    expect(calibrateOnSun({ heading: 90, pitch: 10 }, { az: 90, alt: 40 })).toMatchObject({
      ok: false,
      reason: 'pitch-mismatch',
    });
    expect(calibrateOnSun({ heading: 90, pitch: 30, }, { az: 90, alt: 40 }).ok).toBe(true);
  });

  it('rejects NaN', () => {
    expect(calibrateOnSun({ heading: NaN, pitch: 0 }, { az: 0, alt: 30 })).toMatchObject({ reason: 'invalid-input' });
  });

  it('calibrateOnSunAt: sensor with +12 deg error is recovered', () => {
    const user = { lat: 48.85, lon: 2.35 };
    const date = new Date('2024-06-21T10:00:00Z');
    const s = sunPosition(date, user.lat, user.lon);
    const r = calibrateOnSunAt(date, user, { heading: (s.azimuth - 12 + 360) % 360, pitch: s.altitude + 1 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.headingOffset).toBeCloseTo(12, 6);
      expect(r.pitchOffset).toBeCloseTo(-1, 6);
    }
  });

  it('safety text never invites staring at the sun', () => {
    expect(SUN_SAFETY_WARNING).toMatch(/never look directly/i);
    expect(SUN_SAFETY_WARNING).toMatch(/glow/i);
    expect(SUN_SAFETY_WARNING).toMatch(/screen/i);
  });
});

describe('calibrateOnKnownPoint', () => {
  const user = { lat: 47, lon: 8 };
  it('computes offset from the geodesic bearing', () => {
    const target = destination(user, 75, 5000);
    const r = calibrateOnKnownPoint(user, 70, target);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.headingOffset).toBeCloseTo(5, 1);
      expect(r.bearing).toBeCloseTo(75, 1);
      expect(r.distance).toBeCloseTo(5000, -1);
    }
  });
  it('negative offset and wrap', () => {
    const target = destination(user, 355, 3000);
    const r = calibrateOnKnownPoint(user, 5, target);
    expect(r.ok && r.headingOffset).toBeCloseTo(-10, 1);
  });
  it('rejects a landmark that is too close', () => {
    expect(calibrateOnKnownPoint(user, 0, destination(user, 0, 20))).toMatchObject({
      ok: false,
      reason: 'point-too-close',
    });
  });
});
