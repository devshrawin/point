import { describe, expect, it } from 'vitest';
import { clearHorizonCache, computeHorizon, horizonTiles, marchStep, type ElevationSampler } from './profile';
import { Terrain, TILE_SIZE, type TileFetcher } from '../../geo/terrain';
import { horizonPoint } from './query';
import { destination } from '../../geo/math';

const ORIGIN = { lat: 47, lon: 8 };
const flat: ElevationSampler = () => 0;

/** Gaussian mountain: peak height `h` m at bearing `az`, `dist` m from origin, sigma 1500 m. */
function mountain(az: number, dist: number, h: number): ElevationSampler {
  const c = destination(ORIGIN, az, dist);
  return (lat, lon) => {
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
    const sampler: ElevationSampler = () => {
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
    const s: ElevationSampler = () => (calls++, 0);
    const a = await computeHorizon({ ...ORIGIN, eyeElev: 101, sampler: s, azStepDeg: 30 });
    const n = calls;
    const b = await computeHorizon({ lat: ORIGIN.lat + 0.0001, lon: ORIGIN.lon, eyeElev: 101.4, sampler: s, azStepDeg: 30 });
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

  it('wraps: rays at az 0 and 359 see a mountain at az 0', async () => {
    clearHorizonCache();
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 0, sampler: mountain(0, 8000, 800), azStepDeg: 1, noCache: true });
    expect(r.angles[0]!).toBeGreaterThan(4);
    expect(r.angles[359]!).toBeGreaterThan(3);
    expect(r.angles[1]!).toBeGreaterThan(3);
    expect(r.angles[180]!).toBeLessThan(0.1);
  });

  it('horizonPoint lands on the mountain (great-circle marching)', async () => {
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 0, sampler: mountain(45, 40000, 3000), azStepDeg: 5, noCache: true });
    const p = horizonPoint(r, 9);
    const c = destination(ORIGIN, 45, 40000);
    const dy = (p.lat - c.lat) * 111195;
    const dx = (p.lon - c.lon) * 111195 * Math.cos((c.lat * Math.PI) / 180);
    expect(Math.hypot(dx, dy)).toBeLessThan(2500);
  });

  it('does not cache profiles with missing data, and keys by sampler', async () => {
    clearHorizonCache();
    let calls = 0;
    const holes: ElevationSampler = (lat) => (calls++, lat > ORIGIN.lat ? null : 0);
    await computeHorizon({ ...ORIGIN, eyeElev: 100, sampler: holes, azStepDeg: 30 });
    const n = calls;
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 100, sampler: holes, azStepDeg: 30 });
    expect(r.missing).toBeGreaterThan(0.02);
    expect(calls).toBe(2 * n);
    const a = await computeHorizon({ ...ORIGIN, eyeElev: 100, sampler: flat, azStepDeg: 30 });
    const b = await computeHorizon({ ...ORIGIN, eyeElev: 100, sampler: () => 500, azStepDeg: 30 });
    expect(b).not.toBe(a);
  });

  it('caps the step at ~3 DEM pixels', () => {
    expect(marchStep(1000, 47)).toBeLessThanOrEqual(3 * ((40075016 * Math.cos((47 * Math.PI) / 180)) / (256 * 2 ** 13)) + 1e-9);
    expect(marchStep(50000, 47)).toBeLessThan(200);
  });

  it('computes the prefetch tile set per zoom ring', () => {
    const tiles = horizonTiles(ORIGIN.lat, ORIGIN.lon, 60000);
    const by = (z: number) => tiles.filter((t) => t.z === z);
    expect(by(13).length).toBeGreaterThanOrEqual(4);
    expect(by(13).length).toBeLessThan(25);
    expect(by(12).length).toBeGreaterThan(by(13).length);
    expect(by(11).length).toBeGreaterThan(30);
    expect(by(11).length).toBeLessThan(120);
    expect(new Set(tiles.map((t) => `${t.z}/${t.x}/${t.y}`)).size).toBe(tiles.length);
    expect(horizonTiles(ORIGIN.lat, ORIGIN.lon, 4000).every((t) => t.z === 13)).toBe(true);
  });

  it('prefetches tiles with bounded concurrency, then marches synchronously on Terrain', async () => {
    let inflight = 0;
    let maxInflight = 0;
    let fetched = 0;
    const fetchTile: TileFetcher = async () => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 1));
      inflight--;
      fetched++;
      return new Float32Array(TILE_SIZE * TILE_SIZE); // flat 0 m
    };
    const terrain = new Terrain(fetchTile, { maxTiles: 256 });
    const prog: number[] = [];
    const t0 = performance.now();
    const r = await computeHorizon({ ...ORIGIN, eyeElev: 100, terrain, noCache: true, onProgress: (f) => prog.push(f) });
    console.log(`computeHorizon 360 az incl. ${fetched} tiles (mock fetch): ${(performance.now() - t0).toFixed(0)} ms`);
    expect(maxInflight).toBeLessThanOrEqual(6);
    expect(maxInflight).toBeGreaterThan(1);
    expect(r.missing).toBeLessThan(0.001);
    expect(r.angles[0]!).toBeCloseTo(dipDeg(100), 1);
    expect(prog[prog.length - 1]).toBe(1);
    expect([...prog].sort((a, b) => a - b)).toEqual(prog);
  });

  it('prefetch honours the abort signal', async () => {
    const ctrl = new AbortController();
    let fetched = 0;
    const fetchTile: TileFetcher = async () => {
      if (++fetched === 8) ctrl.abort();
      await new Promise((r) => setTimeout(r, 1));
      return new Float32Array(TILE_SIZE * TILE_SIZE);
    };
    const terrain = new Terrain(fetchTile, { maxTiles: 256 });
    await expect(computeHorizon({ ...ORIGIN, eyeElev: 10, terrain, signal: ctrl.signal, noCache: true })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetched).toBeLessThan(25);
  });
});
