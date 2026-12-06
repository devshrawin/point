import { describe, expect, it } from 'vitest';
import { DEFAULT_ESTIMATE, detectPlatform, estimateHeight, floorToHeight, heightToFloor, HeightTracker, iosDatumSuspect, weightedMedian, type AltitudeSample } from './height';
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
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140, 140], 61) })).toEqual(DEFAULT_ESTIMATE);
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
    expect(estimateHeight({ ...base, samples: mk([108, 108, 108], 30) }).heightM).toBe(1.6); // 8 m < 0.35 × 30 m
  });
  it('clamps to 500 m and caps to building height', () => {
    expect(estimateHeight({ ...base, samples: mk([900, 900, 900]) }).heightM).toBe(500);
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140]), buildingHeightM: 25 }).heightM).toBe(25);
  });
  it('negative heights count as ground', () => {
    expect(estimateHeight({ ...base, samples: mk([80, 80, 80]) }).heightM).toBe(1.6);
  });
});

describe('estimateHeight: indoor rules', () => {
  const at = (alt: number, acc: number, i: number): AltitudeSample => ({ altitude: alt, accuracy: acc, t: T - i * 1000 });
  it('accepts poor indoor accuracy (up to 60 m) as a low-confidence estimate', () => {
    const e = estimateHeight({ ...base, samples: mk([140, 141, 139, 140, 140, 141], 45) });
    expect(e).toMatchObject({ floor: 13, source: 'gps', confidence: 'low', used: 6 });
    expect(e.heightM).toBeCloseTo(40, 0);
  });
  it('weights samples by 1/accuracy²: one precise reading outweighs several vague ones', () => {
    const s = [at(140, 5, 0), at(110, 50, 1), at(112, 50, 2), at(108, 50, 3)];
    expect(estimateHeight({ ...base, samples: s }).heightM).toBeCloseTo(40, 0);
  });
  it('near-ground threshold is max(3 m, 0.35 × accuracy) only', () => {
    // 12 m up with 20 m accuracy: above 7 m, so not ground (the old 0.5 × accuracy rule said ground).
    expect(estimateHeight({ ...base, samples: mk([112, 112, 112], 20) }).heightM).toBeCloseTo(12, 0);
    expect(estimateHeight({ ...base, samples: mk([106, 106, 106], 20) }).floor).toBe(0);
    expect(estimateHeight({ ...base, samples: mk([102.5, 102.5, 102.5], 2) }).floor).toBe(0); // < 3 m
  });
  it('confidence: good needs ≥ 6 samples, weighted accuracy ≤ 12 m and spread ≤ 5 m', () => {
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140, 140, 140, 140], 12) }).confidence).toBe('good');
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140, 140, 140], 5) }).confidence).toBe('low');
    expect(estimateHeight({ ...base, samples: mk([140, 140, 140, 140, 140, 140], 13) }).confidence).toBe('low');
    expect(estimateHeight({ ...base, samples: mk([130, 150, 130, 150, 130, 150], 5) }).confidence).toBe('low');
  });
  it('iOS datum guard: consistently below ground + undulation known → geoid-corrected', () => {
    // Ellipsoidal reading in India: H 140 m MSL, N = -70 → h = 70 m, i.e. 30 m "below" ground.
    const s = mk([70, 71, 69, 70, 70, 71]);
    expect(estimateHeight({ ...base, samples: s }).floor).toBe(0); // without N: looks like ground
    const e = estimateHeight({ ...base, samples: s, undulation: -70 });
    expect(e.heightM).toBeCloseTo(40, 0);
    expect(e.datum).toBe('ellipsoid');
    // A real MSL reading is never "corrected".
    expect(estimateHeight({ ...base, samples: mk([140, 141, 139, 140, 140, 141]), undulation: -70 }).datum).toBe('msl');
    // Correction must land in [0, 500] m.
    expect(estimateHeight({ ...base, samples: s, undulation: 50 }).datum).toBe('msl');
  });
  it('iosDatumSuspect needs at least 5 consistent samples', () => {
    expect(iosDatumSuspect([-20, -20, -20, -20])).toBe(false);
    expect(iosDatumSuspect([-20, -20, -20, -20, 5])).toBe(true);
    expect(iosDatumSuspect([-20, -20, -20, 5, 5])).toBe(false);
  });
  it('caps at the height of the building the user is in', () => {
    expect(estimateHeight({ ...base, samples: mk([160, 160, 160]), buildingHeightM: 42 }).heightM).toBe(42);
  });
  it('weightedMedian', () => {
    expect(weightedMedian([1, 2, 3], [1, 1, 1])).toBe(2);
    expect(weightedMedian([1, 2, 3, 4], [1, 1, 1, 1])).toBe(2.5);
    expect(weightedMedian([1, 2, 3], [10, 1, 1])).toBe(1);
  });
});

describe('HeightTracker', () => {
  it('keeps samples up to 60 m accuracy and reports diagnostics', () => {
    const tr = new HeightTracker('ios');
    expect(tr.add(19, 72.8, 140, 45, T)).toBe(true);
    expect(tr.add(19, 72.8, 140, 65, T)).toBe(false);
    expect(tr.add(19, 72.8, null, null, T)).toBe(false);
    expect(tr.diag()).toMatchObject({ altitude: null, kept: 1, received: 2 });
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
