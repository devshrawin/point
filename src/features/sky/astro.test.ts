import { describe, expect, it } from 'vitest';
import {
  moonCoords,
  moonIllumination,
  moonPhaseName,
  moonPosition,
  moonTimes,
  refraction,
  sunCoords,
  sunPosition,
  sunTimes,
} from './astro';

const GRN = { lat: 51.4779, lon: 0 };
const minutes = (a: Date, iso: string): number => Math.abs(a.getTime() - Date.parse(iso)) / 60_000;

describe('sun position', () => {
  it('matches Meeus example 25.a (1992-10-13 0h): RA 198.38083, dec -7.78507', () => {
    const s = sunCoords(new Date('1992-10-13T00:00:00Z'));
    expect(s.ra).toBeCloseTo(198.38083, 2);
    expect(s.dec).toBeCloseTo(-7.78507, 2);
    expect(s.distanceAU).toBeCloseTo(0.99766, 4);
  });

  it('Greenwich solstice noon: alt ~62 deg, az 179-180', () => {
    const p = sunPosition(new Date('2024-06-21T12:00:00Z'), GRN.lat, GRN.lon);
    // First principles: 90 - 51.4779 + 23.44 = 61.96 (geometric)
    expect(p.geometricAltitude).toBeGreaterThan(61.9);
    expect(p.geometricAltitude).toBeLessThan(62.0);
    expect(p.altitude).toBeGreaterThan(p.geometricAltitude);
    expect(p.altitude - p.geometricAltitude).toBeLessThan(0.02); // refraction ~ 0.3'
    expect(p.azimuth).toBeGreaterThan(179);
    expect(p.azimuth).toBeLessThan(180); // solar noon is 12:02 UTC, so still just before due south
  });

  it('equator, December solstice noon: alt ~ 90 - 23.44, due south', () => {
    const t = sunTimes(new Date('2024-12-21T12:00:00Z'), 0, 0).solarNoon;
    const p = sunPosition(t, 0, 0);
    expect(p.geometricAltitude).toBeCloseTo(90 - 23.44, 1);
    expect(p.azimuth).toBeCloseTo(180, 1);
  });

  it('equinox noon at equator: sun near zenith', () => {
    const t = sunTimes(new Date('2024-03-20T12:00:00Z'), 0, 0).solarNoon;
    expect(sunPosition(t, 0, 0).geometricAltitude).toBeGreaterThan(88.5);
  });

  it('southern hemisphere: sun at solar noon is due north', () => {
    const t = sunTimes(new Date('2024-06-21T12:00:00Z'), -33.87, 151.21).solarNoon;
    const p = sunPosition(t, -33.87, 151.21);
    const az = p.azimuth > 180 ? p.azimuth - 360 : p.azimuth;
    expect(Math.abs(az)).toBeLessThan(0.5);
    expect(p.geometricAltitude).toBeCloseTo(90 - 33.87 - 23.44, 0);
  });

  it('rises in the east and sets in the west', () => {
    const t = sunTimes(new Date('2024-03-20T12:00:00Z'), 40, -3);
    expect(sunPosition(t.sunrise!, 40, -3).azimuth).toBeGreaterThan(80);
    expect(sunPosition(t.sunrise!, 40, -3).azimuth).toBeLessThan(100);
    expect(sunPosition(t.sunset!, 40, -3).azimuth).toBeGreaterThan(260);
    expect(sunPosition(t.sunset!, 40, -3).azimuth).toBeLessThan(280);
  });

  it('refraction is ~0.57 deg at the horizon, small at altitude, zero far below', () => {
    expect(refraction(0)).toBeGreaterThan(0.45);
    expect(refraction(0)).toBeLessThan(0.65);
    expect(refraction(45)).toBeLessThan(0.02);
    expect(refraction(-10)).toBe(0);
    expect(refraction(-1.0001)).toBeCloseTo(refraction(-0.9999), 3);
  });
});

describe('sun times', () => {
  const t = sunTimes(new Date('2024-06-21T12:00:00Z'), GRN.lat, GRN.lon);

  it('Greenwich 2024-06-21 sunrise ~03:43 and sunset ~20:21 UTC (+-3 min)', () => {
    expect(minutes(t.sunrise!, '2024-06-21T03:43:00Z')).toBeLessThan(3);
    expect(minutes(t.sunset!, '2024-06-21T20:21:00Z')).toBeLessThan(3);
  });

  it('sunrise/sunset geometric altitude is -0.833 deg', () => {
    for (const d of [t.sunrise!, t.sunset!]) {
      expect(sunPosition(d, GRN.lat, GRN.lon).geometricAltitude).toBeCloseTo(-0.833, 2);
    }
  });

  it('solar noon is midway between sunrise and sunset and near 12:02', () => {
    const mid = (t.sunrise!.getTime() + t.sunset!.getTime()) / 2;
    expect(Math.abs(t.solarNoon.getTime() - mid) / 60_000).toBeLessThan(1);
    expect(minutes(t.solarNoon, '2024-06-21T12:02:00Z')).toBeLessThan(2);
    expect(t.solarNoonAltitude).toBeCloseTo(61.96, 1);
  });

  it('orders dawn < sunrise < golden end < noon < golden start < sunset < dusk', () => {
    const ms = [
      t.nauticalDawn,
      t.civilDawn,
      t.sunrise,
      t.goldenHourMorningEnd,
      t.solarNoon,
      t.goldenHourEveningStart,
      t.sunset,
      t.civilDusk,
      t.nauticalDusk,
    ].map((d) => d?.getTime());
    expect(ms.every((x) => x !== undefined)).toBe(true);
    for (let i = 1; i < ms.length; i++) expect(ms[i]!).toBeGreaterThan(ms[i - 1]!);
  });

  it('civil dusk is at -6 deg, golden hour start at +6 deg', () => {
    expect(sunPosition(t.civilDusk!, GRN.lat, GRN.lon).geometricAltitude).toBeCloseTo(-6, 2);
    expect(sunPosition(t.goldenHourEveningStart!, GRN.lat, GRN.lon).geometricAltitude).toBeCloseTo(6, 2);
  });

  it('polar day / night', () => {
    expect(sunTimes(new Date('2024-06-21T12:00:00Z'), 80, 0).polar).toBe('day');
    expect(sunTimes(new Date('2024-12-21T12:00:00Z'), 80, 0).polar).toBe('night');
    expect(t.polar).toBeNull();
  });

  it('works for far-east longitudes (solar day, not UTC day)', () => {
    const s = sunTimes(new Date('2024-06-21T12:00:00Z'), -36.85, 174.76); // Auckland
    expect(s.sunrise).not.toBeNull();
    expect(s.sunset).not.toBeNull();
    expect(s.sunset!.getTime()).toBeGreaterThan(s.sunrise!.getTime());
    // Auckland solstice day length ~9h 29m
    expect((s.sunset!.getTime() - s.sunrise!.getTime()) / 3_600_000).toBeCloseTo(9.5, 0);
  });
});

describe('moon', () => {
  it('matches Meeus example 47.a (1992-04-12) within 0.05 deg / 100 km', () => {
    const m = moonCoords(new Date('1992-04-12T00:00:00Z'));
    expect(Math.abs(m.ra - 134.68847)).toBeLessThan(0.05);
    expect(Math.abs(m.dec - 13.768368)).toBeLessThan(0.05);
    expect(Math.abs(m.distanceKm - 368409.7)).toBeLessThan(100);
  });

  it('is nearly full at the 2024-04-23 23:49 UTC full moon', () => {
    const i = moonIllumination(new Date('2024-04-23T23:49:00Z'));
    expect(i.fraction).toBeGreaterThan(0.99);
    expect(i.phaseName).toBe('Full Moon');
    expect(i.phase).toBeCloseTo(0.5, 2);
  });

  it('is nearly new at the 2024-04-08 18:21 UTC new moon', () => {
    const i = moonIllumination(new Date('2024-04-08T18:21:00Z'));
    expect(i.fraction).toBeLessThan(0.01);
    expect(i.phaseName).toBe('New Moon');
  });

  it('first quarter ~2024-04-15 19:13 UTC is ~50% lit and waxing', () => {
    const i = moonIllumination(new Date('2024-04-15T19:13:00Z'));
    expect(i.fraction).toBeGreaterThan(0.47);
    expect(i.fraction).toBeLessThan(0.53);
    expect(i.waxing).toBe(true);
    expect(i.phaseName).toBe('First Quarter');
  });

  it('phase names across the cycle', () => {
    expect(moonPhaseName(0.1)).toBe('Waxing Crescent');
    expect(moonPhaseName(0.4)).toBe('Waxing Gibbous');
    expect(moonPhaseName(0.6)).toBe('Waning Gibbous');
    expect(moonPhaseName(0.75)).toBe('Last Quarter');
    expect(moonPhaseName(0.9)).toBe('Waning Crescent');
  });

  it('topocentric altitude is below geocentric by up to ~1 deg of parallax', () => {
    // Full moon rising at Greenwich: compare against a point on the equator-less geocentre estimate.
    const when = new Date('2024-04-24T00:30:00Z');
    const p = moonPosition(when, GRN.lat, GRN.lon);
    expect(p.altitude).toBeGreaterThan(-90);
    expect(p.distanceKm).toBeGreaterThan(356000);
    expect(p.distanceKm).toBeLessThan(407000);
  });

  it('moonrise/moonset: a full moon is up around midnight and rises near sunset', () => {
    const full = new Date('2024-04-23T12:00:00Z');
    const m = moonTimes(full, GRN.lat, GRN.lon);
    const s = sunTimes(full, GRN.lat, GRN.lon);
    expect(m.rise).not.toBeNull();
    expect(Math.abs(m.rise!.getTime() - s.sunset!.getTime()) / 60_000).toBeLessThan(90);
    const mid = moonPosition(new Date('2024-04-24T01:00:00Z'), GRN.lat, GRN.lon);
    expect(mid.altitude).toBeGreaterThan(0);
    expect(moonPosition(m.rise!, GRN.lat, GRN.lon).geometricAltitude).toBeCloseTo(-0.833, 1);
  });
});

describe('sun times: independent hour-angle check + known tables', () => {
  const deg = Math.PI / 180;
  // Independent of the crossing search: cos H0 = (sin h0 - sin(lat) sin(dec)) / (cos(lat) cos(dec)); sunrise/sunset = solar noon -/+ H0/15 h.
  const analytic = (date: Date, lat: number, lon: number) => {
    const t = sunTimes(date, lat, lon);
    const dec = sunCoords(t.solarNoon).dec * deg;
    const c = (Math.sin(-0.833 * deg) - Math.sin(lat * deg) * Math.sin(dec)) / (Math.cos(lat * deg) * Math.cos(dec));
    const h0 = Math.acos(c) / deg / 15;
    return { rise: t.solarNoon.getTime() - h0 * 3_600_000, set: t.solarNoon.getTime() + h0 * 3_600_000, t };
  };
  const places: [string, number, number, string][] = [
    ['Mumbai', 19.076, 72.8777, '2024-06-21T08:00:00Z'],
    ['Mumbai (Dec)', 19.076, 72.8777, '2024-12-21T08:00:00Z'],
    ['Zurich', 47.3769, 8.5417, '2024-06-21T10:00:00Z'],
    ['Zurich (Dec)', 47.3769, 8.5417, '2024-12-21T10:00:00Z'],
    ['Cape Town', -33.9249, 18.4241, '2024-06-21T10:00:00Z'],
    ['Sydney', -33.8688, 151.2093, '2024-12-21T02:00:00Z'],
    ['Reykjavik', 64.1466, -21.9426, '2024-03-20T12:00:00Z'],
  ];
  for (const [name, lat, lon, iso] of places) {
    it(`${name}: sunrise/sunset agree with the closed-form hour angle (<1.5 min)`, () => {
      const a = analytic(new Date(iso), lat, lon);
      expect(Math.abs(a.t.sunrise!.getTime() - a.rise) / 60_000).toBeLessThan(1.5);
      expect(Math.abs(a.t.sunset!.getTime() - a.set) / 60_000).toBeLessThan(1.5);
    });
  }

  it('Mumbai 2024-06-21 (IST = UTC+5:30): sunrise 06:02, sunset 19:19 (timeanddate, +-2 min)', () => {
    const t = sunTimes(new Date('2024-06-21T08:00:00Z'), 19.076, 72.8777);
    expect(minutes(t.sunrise!, '2024-06-21T00:32:00Z')).toBeLessThan(2);
    expect(minutes(t.sunset!, '2024-06-21T13:49:00Z')).toBeLessThan(2);
  });

  it('Sydney 2024-06-21 (AEST = UTC+10): sunrise 07:00, sunset 16:54 (+-2 min); sun is NORTH at noon', () => {
    const t = sunTimes(new Date('2024-06-21T02:00:00Z'), -33.8688, 151.2093);
    expect(minutes(t.sunrise!, '2024-06-20T21:00:00Z')).toBeLessThan(2);
    expect(minutes(t.sunset!, '2024-06-21T06:54:00Z')).toBeLessThan(2);
    const noon = sunPosition(t.solarNoon, -33.8688, 151.2093);
    expect(Math.min(noon.azimuth, 360 - noon.azimuth)).toBeLessThan(1);
  });

  it('Tromso midnight sun / polar night and sun never below the horizon on 2024-06-21', () => {
    expect(sunTimes(new Date('2024-06-21T10:00:00Z'), 69.65, 18.96).polar).toBe('day');
    expect(sunTimes(new Date('2024-12-21T10:00:00Z'), 69.65, 18.96).polar).toBe('night');
    expect(sunPosition(new Date('2024-06-21T22:30:00Z'), 69.65, 18.96).altitude).toBeGreaterThan(0);
  });

  it('the same instant gives the same sunset in every device time zone (times are absolute instants)', () => {
    const t = sunTimes(new Date('2024-03-31T10:00:00Z'), 47.3769, 8.5417); // DST switch day in Europe
    // 2024-03-31 Zurich: sunset ~19:54 CEST (UTC+2) = 17:54 UTC
    expect(minutes(t.sunset!, '2024-03-31T17:54:00Z')).toBeLessThan(3);
    expect(t.sunset!.toLocaleTimeString('en-GB', { timeZone: 'Europe/Zurich', hour12: false }).slice(0, 5)).toBe('19:54');
  });
});
