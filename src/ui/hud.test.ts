import { describe, expect, it } from 'vitest';
import { confidenceWords, directionWord, friendlyDistance, poiOnAimName, roughDistance, shortDistance, type UiTarget } from './hud';
import type { Poi } from '../features/ar';
import { destination } from '../geo/math';
import { formatDistance } from './dom';

describe('friendlyDistance', () => {
  it('speaks in plain words', () => {
    expect(friendlyDistance(92)).toBe('about 90 m away');
    expect(friendlyDistance(347)).toBe('about 350 m away');
    expect(friendlyDistance(2412)).toBe('2.4 km away');
    expect(friendlyDistance(12_600)).toBe('13 km away');
  });
});

describe('roughDistance', () => {
  it('rounds coarsely and always says about', () => {
    expect(roughDistance(12_400)).toBe('about 12 km away');
    expect(roughDistance(3_140)).toBe('about 3 km away');
    expect(roughDistance(2_700)).toBe('about 2.5 km away');
    expect(roughDistance(430)).toBe('about 450 m away');
    expect(roughDistance(3)).toBe('about 10 m away');
  });
});

describe('shortDistance', () => {
  it('is compact for map pills', () => {
    expect(shortDistance(347)).toBe('350 m');
    expect(shortDistance(3000)).toBe('3.0 km');
    expect(shortDistance(12_440)).toBe('12.4 km');
    expect(shortDistance(134_200)).toBe('134 km');
  });
});

describe('one unit boundary for every formatter', () => {
  it('switches m -> km at the same distance everywhere', () => {
    for (const m of [994, 994.9, 995, 995.1, 999.4, 999.6]) {
      const km = [formatDistance(m), shortDistance(m), friendlyDistance(m)].map((t) => /km/.test(t));
      expect(new Set(km).size, `m=${m}`).toBe(1);
      expect(km[0]).toBe(m >= 995);
    }
  });
});

describe('distance unit boundaries', () => {
  it('never says "1000 m" or "10.0 km"', () => {
    expect(friendlyDistance(996)).toBe('1.0 km away');
    expect(friendlyDistance(999.6)).toBe('1.0 km away');
    expect(friendlyDistance(994)).toBe('about 990 m away');
    expect(friendlyDistance(9999)).toBe('10 km away');
    expect(roughDistance(990)).toBe('about 1 km away');
    expect(roughDistance(9800)).toBe('about 10 km away');
    expect(shortDistance(996)).toBe('1.0 km');
    expect(shortDistance(99_999)).toBe('100 km');
    expect(formatDistance(999.6)).toBe('1.00 km');
    expect(formatDistance(9999)).toBe('10.0 km');
  });
  it('survives junk', () => {
    expect(friendlyDistance(NaN)).toBe('distance unknown');
    expect(friendlyDistance(-5)).toBe('about 5 m away');
    expect(shortDistance(Infinity)).toBe('?');
  });
});

describe('poiOnAim with a bad distance', () => {
  it('returns null for NaN distance', () => {
    const obs = { lat: 46.5, lon: 8 };
    const p = destination(obs, 0, 3000);
    const poi = { id: 'x', name: 'Peak', lat: p.lat, lon: p.lon, kind: 'peak' } as unknown as Poi;
    expect(poiOnAimName([poi], obs, { lat: p.lat, lon: p.lon, distance: NaN })).toBeNull();
    expect(poiOnAimName([poi], obs, { lat: p.lat, lon: p.lon, distance: 3000 })).toBe('Peak');
  });
});

describe('directionWord', () => {
  it('names all 16 points and wraps', () => {
    expect(directionWord(0)).toBe('north');
    expect(directionWord(225)).toBe('southwest');
    expect(directionWord(22.5)).toBe('north-northeast');
    expect(directionWord(359)).toBe('north');
    expect(directionWord(-90)).toBe('west');
    expect(directionWord(101)).toBe('east');
    expect(directionWord(292.5)).toBe('west-northwest');
  });
});

describe('confidenceWords', () => {
  const t = (nearDist: number, farDist: number, farOpen = false) =>
    ({ method: 'terrain', distance: 1000, lat: 0, lon: 0, elevation: 0, uncertainty: { nearDist, farDist, farOpen } }) as unknown as UiTarget;
  it('is pretty sure for a tight range and a good compass', () => expect(confidenceWords(t(900, 1100), 5)).toBe('Pretty sure'));
  it('is a rough guess for a wide or open range', () => {
    expect(confidenceWords(t(300, 1900), 5)).toBe('Rough guess');
    expect(confidenceWords(t(900, 1100, true), 5)).toBe('Rough guess');
  });
  it('is a rough guess when the compass is poor', () => expect(confidenceWords(t(900, 1100), 40)).toBe('Rough guess'));
});

describe('poiOnAim (naming what you aim at)', () => {
  const poi = (name: string, p: { lat: number; lon: number }, kind: Poi['kind'] = 'peak'): Poi => ({ id: name, name, kind, ...p });
  const obs = { lat: 19.07, lon: 72.87 };
  const at = (brg: number, d: number) => destination(obs, brg, d);
  const target = (brg: number, d: number) => ({ ...at(brg, d), distance: d });

  it('ignores the place the user is at, even when the hit is right next to it', () => {
    const home = poi('My Tower', at(0, 60), 'building');
    expect(poiOnAimName([home], obs, target(0, 80))).toBeNull();
    expect(poiOnAimName([home], obs, target(90, 300))).toBeNull();
  });
  it('names a far peak on the bearing', () => {
    expect(poiOnAimName([poi('Far Peak', at(45, 20_000))], obs, target(45, 19_400))).toBe('Far Peak');
    expect(poiOnAimName([poi('Far Peak', at(45.8, 20_000))], obs, target(45, 19_400))).toBe('Far Peak'); // within 1.5°
  });
  it('does not name a place hidden behind a nearer hit', () => {
    expect(poiOnAimName([poi('Far Peak', at(45, 20_000))], obs, target(45, 3000))).toBeNull();
  });
  it('does not name a place well in front of the hit', () => {
    expect(poiOnAimName([poi('Mast', at(45, 1000), 'tower')], obs, target(45, 5000))).toBeNull();
  });
  it('does not name an off-bearing place', () => {
    expect(poiOnAimName([poi('Side Peak', at(50, 20_000))], obs, target(45, 20_000))).toBeNull();
    // Near places get lateral slack (80 m at 500 m ≈ 9°)…
    expect(poiOnAimName([poi('Temple', at(52, 500), 'landmark')], obs, target(45, 520))).toBe('Temple');
    // …but not beyond it.
    expect(poiOnAimName([poi('Temple', at(60, 500), 'landmark')], obs, target(45, 520))).toBeNull();
  });
  it('picks the smallest angular error, and nothing without an observer', () => {
    const pois = [poi('A', at(44, 10_000)), poi('B', at(45.2, 10_500))];
    expect(poiOnAimName(pois, obs, target(45, 10_000))).toBe('B');
    expect(poiOnAimName(pois, null, target(45, 10_000))).toBeNull();
  });
});
