import { describe, expect, it } from 'vitest';
import { clearHorizonCache, computeHorizon, type ElevationSampler } from './profile';
import { destination } from '../../geo/math';

const ORIGIN = { lat: 47, lon: 8 };
const flat: ElevationSampler = async () => 0;

/** Gaussian mountain: peak height `h` m at bearing `az`, `dist` m from origin, sigma 1500 m. */
function mountain(az: number, dist: number, h: number): ElevationSampler {
  const c = destination(ORIGIN, az, dist);
  return async (lat, lon) => {
    const dy = (lat - c.lat) * 111195;
    const dx = (lon - c.lon) * 111195 * Math.cos((lat * Math.PI) / 180);
    return h * Math.exp(-(dx * dx + dy * dy) / (2 * 1500 * 1500));
  };
}

const dipDeg = (h: number): number => -(Math.sqrt((2 * h * 0.87) / 6371000) * 180) / Math.PI;

describe('computeHorizon', () => {
  it('flat world gives the geometric dip', async () => {
    clearHorizonCache();
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 100, sampler: flat, azStepDeg: 10 });
    expect(r.count).toBe(36);
    for (const a of r.angles) {
      expect(a).toBeLessThan(0);
      expect(a).toBeCloseTo(dipDeg(100), 1);
    }
  });

  it('single mountain at az 90', async () => {
    clearHorizonCache();
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 0, sampler: mountain(90, 10000, 1000), azStepDeg: 5 });
    expect(r.angles[18]!).toBeGreaterThan(5.3);
    expect(r.angles[18]!).toBeLessThan(5.9);
    expect(Math.abs(r.dists[18]! - 10000)).toBeLessThan(600);
    expect(r.angles[54]!).toBeLessThan(0.1); // west: nothing
    expect(r.angles[36]!).toBeLessThan(0.1);
  });

  it('abort works', async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const sampler: ElevationSampler = async () => {
      if (++calls === 2000) ctrl.abort();
      return 0;
    };
    await expect(
      computeHorizon({ ...ORIGIN, eyeElev: 10, sampler, signal: ctrl.signal, noCache: true }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBeLessThan(5000);
  });

  it('caches by rounded position and eye height', async () => {
    clearHorizonCache();
    let calls = 0;
    const s: ElevationSampler = async () => (calls++, 0);
    const a = await computeHorizon({ ...ORIGIN, eyeElev: 101, sampler: s, azStepDeg: 30 });
    const n = calls;
    const b = await computeHorizon({ lat: ORIGIN.lat + 0.0001, lon: ORIGIN.lon, eyeElev: 103, sampler: s, azStepDeg: 30 });
    expect(b).toBe(a);
    expect(calls).toBe(n);
  });

  it('reports progress and timing', async () => {
    const prog: number[] = [];
    const t0 = performance.now();
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 50, sampler: flat, noCache: true, onProgress: (f) => prog.push(f) });
    const ms = performance.now() - t0;
    console.log(`computeHorizon 360 az synthetic: ${ms.toFixed(0)} ms`);
    expect(r.count).toBe(360);
    expect(prog[prog.length - 1]).toBe(1);
  });
});
