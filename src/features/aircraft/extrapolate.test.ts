import { describe, expect, it } from 'vitest';
import { haversine } from '../../geo/math';
import { Extrapolator, extrapolate } from './extrapolate';
import type { Aircraft } from './types';

const base: Aircraft = {
  id: 'a', lat: 45, lon: 7, altM: 5000, trackDeg: 0, speedMps: 200, vertRateMps: -5, onGround: false, lastSeenTs: 0,
};

describe('extrapolate', () => {
  it('moves along track and altitude', () => {
    const e = extrapolate(base, 10_000);
    expect(haversine(base, e)).toBeCloseTo(2000, -1);
    expect(e.lat).toBeGreaterThan(base.lat);
    expect(e.altM).toBeCloseTo(4950, 5);
  });
  it('caps at 30 s', () => {
    expect(haversine(base, extrapolate(base, 300_000))).toBeCloseTo(6000, -1);
  });
  it('leaves ground / unknown-motion aircraft alone', () => {
    expect(extrapolate({ ...base, onGround: true }, 10_000)).toEqual({ ...base, onGround: true });
    const e = extrapolate({ ...base, speedMps: undefined }, 10_000);
    expect(e.lat).toBe(base.lat);
  });
});

describe('Extrapolator smoothing', () => {
  it('blends position jumps between polls', () => {
    const ex = new Extrapolator();
    ex.setData([base], 0);
    // correction: new poll says aircraft is 1 km east of where predicted
    const fixed = { ...base, lon: base.lon + 0.0127, lastSeenTs: 10_000 };
    ex.setData([fixed], 10_000);
    const atArrival = ex.get(10_000)[0]!;
    const predictedOld = extrapolate(base, 10_000);
    expect(haversine(atArrival, predictedOld)).toBeLessThan(5); // no visible jump
    const later = ex.get(12_000)[0]!;
    expect(haversine(later, extrapolate(fixed, 12_000))).toBeLessThan(5); // converged
    expect(ex.get(11_000).length).toBe(1);
  });
  it('drops aircraft absent from new data', () => {
    const ex = new Extrapolator();
    ex.setData([base], 0);
    ex.setData([], 1000);
    expect(ex.get(1000)).toEqual([]);
  });
});

describe('stale expiry', () => {
  it('drops aircraft whose last fix is older than 90 s', () => {
    const ex = new Extrapolator();
    ex.setData([{ ...base, lastSeenTs: 0 }], 0);
    expect(ex.get(60_000)).toHaveLength(1);
    expect(ex.get(95_000)).toHaveLength(0);
  });
});
