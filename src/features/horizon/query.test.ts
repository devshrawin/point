import { describe, expect, it } from 'vitest';
import type { HorizonProfile } from './profile';
import { horizonAlt, isBelowHorizon, peakOnHorizon, sunriseText, sunsetText, terrainSunrise, terrainSunset, skylinePeaks } from './query';
import { sunTimes } from '../sky';
import { destination } from '../../geo/math';
import type { Poi } from '../ar/pois';

function profile(fn: (az: number) => number, lat = 47, lon = 8, dist = 10000): HorizonProfile {
  const count = 360;
  const angles = new Float32Array(count);
  for (let i = 0; i < count; i++) angles[i] = fn(i);
  return { lat, lon, eyeElev: 500, azStepDeg: 1, count, angles, dists: new Float32Array(count).fill(dist), maxDist: 60000, missing: 0 };
}

describe('query', () => {
  it('interpolates and wraps at 0/360', () => {
    const h = profile((az) => (az === 359 ? 10 : az === 0 ? 20 : 0));
    expect(horizonAlt(h, 359.5)).toBeCloseTo(15, 4);
    expect(horizonAlt(h, -0.5)).toBeCloseTo(15, 4);
    expect(horizonAlt(h, 360.5)).toBeCloseTo(10, 4);
    expect(horizonAlt(h, 719.5)).toBeCloseTo(15, 4);
  });

  it('isBelowHorizon', () => {
    const h = profile(() => 3);
    expect(isBelowHorizon(h, 10, 2)).toBe(true);
    expect(isBelowHorizon(h, 10, 4)).toBe(false);
  });

  it('peakOnHorizon matches the POI at the horizon point', () => {
    const h = profile(() => 2, 47, 8, 8000);
    const p = destination({ lat: 47, lon: 8 }, 90, 8000);
    const pois: Poi[] = [
      { id: 'a', name: 'Far', kind: 'peak', lat: 47.2, lon: 8.2 },
      { id: 'b', name: 'Near', kind: 'peak', lat: p.lat + 0.001, lon: p.lon },
    ];
    expect(peakOnHorizon(h, 90, pois)?.poi.name).toBe('Near');
    expect(peakOnHorizon(h, 180, pois)).toBeNull();
    expect(skylinePeaks(h, pois).map((x) => x.poi.id)).toEqual(['b']);
  });

  it('peak matching tolerance grows with the ray spacing (a far peak is still found between rays)', () => {
    const h = profile(() => 2, 47, 8, 50000); // 1 deg rays are ~870 m apart at 50 km
    const p = destination({ lat: 47, lon: 8 }, 90, 50000);
    const off = destination(p, 0, 600); // 600 m beside the ray
    const pois: Poi[] = [{ id: 'f', name: 'FarPeak', kind: 'peak', lat: off.lat, lon: off.lon }];
    expect(peakOnHorizon(h, 90, pois)?.poi.name).toBe('FarPeak');
    expect(skylinePeaks(h, pois).map((x) => x.poi.id)).toEqual(['f']);
    expect(skylinePeaks(h, pois, 100).length).toBe(1);
  });

  it('visible sunset is earlier with a ridge in the west', () => {
    const date = new Date('2024-06-21T12:00:00Z');
    const flat = profile(() => 0, 47, 8);
    const ridge = profile((az) => (az > 270 && az < 330 ? 8 : 0), 47, 8);
    const sFlat = terrainSunset(flat, date);
    const sRidge = terrainSunset(ridge, date);
    expect(sRidge.time!.getTime()).toBeLessThan(sFlat.time!.getTime());
    expect(sRidge.minutesEarlier!).toBeGreaterThan(10);
    expect(sFlat.flatSunset!.getTime()).toBe(sunTimes(date, 47, 8).sunset!.getTime());
    expect(sunsetText(sRidge)).toMatch(/^Sun sets behind ridge at \d\d:\d\d \(\d+ min early\)$/);
  });

  it('sun that never clears the terrain today', () => {
    const date = new Date('2024-06-21T12:00:00Z');
    const wall = profile(() => 80, 47, 8);
    const s = terrainSunset(wall, date);
    expect(s.time).toBeNull();
    expect(sunsetText(s)).toBe('Sun stays behind terrain today');
    expect(sunriseText(terrainSunrise(wall, date))).toBe('Sun stays behind terrain today');
    expect(sunsetText(terrainSunset(profile(() => 0, 47, 8), date))).toMatch(/^Sun sets at/);
  });
});
