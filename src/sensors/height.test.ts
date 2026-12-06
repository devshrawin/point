import { describe, expect, it } from 'vitest';
import { DEFAULT_ESTIMATE, detectPlatform, estimateHeight, floorToHeight, heightToFloor, type AltitudeSample } from './height';
import { geoidUndulation } from './geoid';

const T = 1_000_000;
const mk = (alts: number[], acc = 5): AltitudeSample[] => alts.map((altitude, i) => ({ altitude, accuracy: acc, t: T - i * 1000 }));
const base = { groundElev: 100, undulation: null, platform: 'ios' as const, now: T };

describe('estimateHeight', () => {
  it('needs min samples and ground elevation', () => {
    expect(estimateHeight({ ...base, samples: mk([140, 140]) })).toEqual(DEFAULT_ESTIMATE);
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140]), groundElev: null })).toEqual(DEFAULT_ESTIMATE);
  });
  it('iOS: altitude is MSL', () => {
    const e = estimateHeight({ ...base, samples: mk([140, 141, 139, 140, 140, 141]) });
    expect(e.heightM).toBeCloseTo(40, 0);
    expect(e.floor).toBe(13);
    expect(e.confidence).toBe('good');
    expect(e.source).toBe('gps');
  });
  it('Android: subtracts geoid undulation, and waits for it', () => {
    const s = mk([190, 191, 189, 190, 190, 191]); // ellipsoid; N = 50 -> MSL 140
    expect(estimateHeight({ ...base, platform: 'other', samples: s })).toEqual(DEFAULT_ESTIMATE);
    expect(estimateHeight({ ...base, platform: 'other', undulation: 50, samples: s }).heightM).toBeCloseTo(40, 0);
  });
  it('drops samples with bad accuracy and stale samples', () => {
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140, 140], 31) })).toEqual(DEFAULT_ESTIMATE);
    const stale = mk([140, 140, 140]).map((s) => ({ ...s, t: T - 200_000 }));
    expect(estimateHeight({ ...base, samples: stale })).toEqual(DEFAULT_ESTIMATE);
  });
  it('is robust to an outlier (median)', () => {
    const e = estimateHeight({ ...base, samples: mk([140, 140, 300, 141, 139]) });
    expect(e.heightM).toBeCloseTo(40, 0);
    expect(e.confidence).toBe('low');
  });
  it('treats small heights as ground at default eye height', () => {
    const e = estimateHeight({ ...base, samples: mk([102, 103, 101, 102]) });
    expect(e).toMatchObject({ heightM: 1.6, floor: 0, source: 'gps' });
  });
  it('treats heights within GPS noise as ground', () => {
    expect(estimateHeight({ ...base, samples: mk([108, 108, 108], 20) }).heightM).toBe(1.6);
  });
  it('clamps to 500 m and caps to building height', () => {
    expect(estimateHeight({ ...base, samples: mk([900, 900, 900]) }).heightM).toBe(500);
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140]), buildingHeightM: 25 }).heightM).toBe(25);
  });
  it('negative heights count as ground', () => {
    expect(estimateHeight({ ...base, samples: mk([80, 80, 80]) }).heightM).toBe(1.6);
  });
});

describe('helpers', () => {
  it('floor <-> height', () => {
    expect(floorToHeight(13)).toBe(40.5);
    expect(floorToHeight(0)).toBe(1.6);
    expect(heightToFloor(40.5)).toBe(13);
    expect(heightToFloor(1.6)).toBe(0);
  });
  it('detects platform', () => {
    expect(detectPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe('ios');
    expect(detectPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120')).toBe('other');
  });
});

describe('geoid', () => {
  it('matches EGM96 within ~2 m at known places', () => {
    expect(geoidUndulation(47.37, 8.54)).toBeGreaterThan(46);
    expect(geoidUndulation(47.37, 8.54)).toBeLessThan(49);
    expect(geoidUndulation(40.7, -74)).toBeGreaterThan(-35);
    expect(geoidUndulation(40.7, -74)).toBeLessThan(-31);
    expect(geoidUndulation(0, 0)).toBeCloseTo(17, 0);
    expect(geoidUndulation(10, 179.9)).toBeTypeOf('number'); // wraps
    expect(geoidUndulation(-90, 0)).toBeTypeOf('number');
  });
});
