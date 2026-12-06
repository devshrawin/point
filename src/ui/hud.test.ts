import { describe, expect, it } from 'vitest';
import { confidenceWords, directionWord, friendlyDistance, nearestPoiName, roughDistance, shortDistance, type UiTarget } from './hud';
import type { Poi } from '../features/ar';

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

describe('nearestPoiName', () => {
  const poi = (name: string, lat: number, lon: number): Poi => ({ id: name, name, kind: 'peak', lat, lon });
  it('names the closest place within reach, else null', () => {
    const pois = [poi('Near', 46.0001, 8), poi('Far', 46.5, 8)];
    expect(nearestPoiName(pois, 46, 8, 3000)).toBe('Near');
    expect(nearestPoiName([poi('Far', 46.5, 8)], 46, 8, 3000)).toBeNull();
  });
});
