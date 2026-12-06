import { describe, expect, it } from 'vitest';
import { sunPosition, sunTimes } from './astro';
import { moonPath, sunAtBearing, sunPath, visibleSunrise, visibleSunset } from './path';

const LAT = 51.4779;
const LON = 0;
const day = new Date('2024-06-21T12:00:00Z');

describe('paths', () => {
  it('sun path: 145 points, 10 min apart, covering the solar day', () => {
    const p = sunPath(day, LAT, LON);
    expect(p).toHaveLength(145);
    expect(p[1]!.time.getTime() - p[0]!.time.getTime()).toBe(600_000);
    expect(p[0]!.time.toISOString()).toBe('2024-06-21T00:00:00.000Z');
    const max = Math.max(...p.map((x) => x.alt));
    expect(max).toBeGreaterThan(61.9);
    expect(max).toBeLessThan(62.1);
    const peak = p.find((x) => x.alt === max)!;
    expect(Math.abs(peak.az - 180)).toBeLessThan(6);
  });

  it('moon path has valid az/alt', () => {
    const p = moonPath(day, LAT, LON);
    expect(p).toHaveLength(145);
    for (const x of p) {
      expect(x.az).toBeGreaterThanOrEqual(0);
      expect(x.az).toBeLessThan(360);
      expect(Math.abs(x.alt)).toBeLessThanOrEqual(90);
    }
  });

  it('custom step', () => {
    expect(sunPath(day, LAT, LON, { stepMin: 60 })).toHaveLength(25);
  });
});

describe('sunAtBearing', () => {
  it('sun passes due south once at solar noon', () => {
    const r = sunAtBearing(day, LAT, LON, 180);
    expect(r).toHaveLength(1);
    const noon = sunTimes(day, LAT, LON).solarNoon;
    expect(Math.abs(r[0]!.time.getTime() - noon.getTime())).toBeLessThan(60_000);
    expect(Math.abs(sunPosition(r[0]!.time, LAT, LON).azimuth - 180)).toBeLessThan(0.01);
  });

  it('bearing 90 happens once above horizon in June at 51N; hidden ones need the flag', () => {
    expect(sunAtBearing(day, LAT, LON, 90)).toHaveLength(1);
    expect(sunAtBearing(day, LAT, LON, 0).length).toBe(0); // due north is below the horizon in the sub-arctic
    expect(sunAtBearing(day, LAT, LON, 0, { includeBelowHorizon: true }).length).toBe(1);
  });
});

describe('terrain sunset', () => {
  const flat = (): number => 0;
  const sun = sunTimes(day, LAT, LON);

  it('flat horizon gives the ordinary sunset within ~1 min', () => {
    const v = visibleSunset(day, LAT, LON, flat);
    expect(Math.abs(v.time!.getTime() - sun.sunset!.getTime()) / 60_000).toBeLessThan(1);
    expect(Math.abs(v.minutesEarlier!)).toBeLessThan(1);
    const r = visibleSunrise(day, LAT, LON, flat);
    expect(Math.abs(r.time!.getTime() - sun.sunrise!.getTime()) / 60_000).toBeLessThan(1);
  });

  it('a 5 deg ridge to the west hides the sun earlier', () => {
    const ridge = (az: number): number => (az > 240 && az < 330 ? 5 : 0);
    const v = visibleSunset(day, LAT, LON, ridge);
    expect(v.time).not.toBeNull();
    expect(v.minutesEarlier!).toBeGreaterThan(15);
    expect(v.alt!).toBeGreaterThan(4);
    expect(v.alt!).toBeLessThan(5.3);
  });

  it('ridge not in the sun direction does not change sunset', () => {
    const ridge = (az: number): number => (az > 100 && az < 200 ? 30 : 0);
    const v = visibleSunset(day, LAT, LON, ridge);
    expect(Math.abs(v.minutesEarlier!)).toBeLessThan(1);
  });

  it('a wall everywhere means no visible sunset/sunrise', () => {
    expect(visibleSunset(day, LAT, LON, () => 89).time).toBeNull();
    expect(visibleSunrise(day, LAT, LON, () => 89).time).toBeNull();
  });
});
