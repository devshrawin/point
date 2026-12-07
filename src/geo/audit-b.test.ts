import { describe, expect, it, vi } from 'vitest';
import { BuildingStore, OverpassError, buildingHeight, buildingLevels, postOverpass, type Building } from './buildings';
import { changedEnough } from './estimator';
import { estimateTarget } from './raycast';
import { Terrain, TILE_SIZE, type TileFetcher } from './terrain';
import { rememberFloor, rememberedFloor } from '../state/floors';
import { parseOverpass, createPoiService } from '../features/ar/pois';
import { HeightTracker } from '../sensors/height';
import { destination } from './math';

const origin = { lat: 46.5, lon: 8.0 };
const tiles = (elev: (lat: number, lon: number) => number): TileFetcher => async (z, x, y) => {
  const n = 2 ** z * TILE_SIZE;
  const t = new Float32Array(TILE_SIZE * TILE_SIZE);
  for (let py = 0; py < TILE_SIZE; py++) {
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y * TILE_SIZE + py + 0.5)) / n))) * 180) / Math.PI;
    for (let px = 0; px < TILE_SIZE; px++) t[py * TILE_SIZE + px] = elev(lat, ((x * TILE_SIZE + px + 0.5) / n) * 360 - 180);
  }
  return t;
};

describe('raycast robustness', () => {
  it('NaN / Infinity inputs give "none" and never fetch tiles', async () => {
    const f = vi.fn(tiles(() => 0));
    const terrain = new Terrain(f);
    for (const bad of [{ bearing: NaN }, { pitch: NaN }, { eyeHeight: NaN }, { lat: NaN }, { lon: Infinity }]) {
      const r = await estimateTarget({ ...origin, eyeHeight: 10, bearing: 0, pitch: 0, ...bad }, { terrain });
      expect(r.method).toBe('none');
      expect(r.distance).toBe(0);
    }
    expect(f).not.toHaveBeenCalled();
  });
  it('terrain sampling at NaN coordinates never fetches', async () => {
    const f = vi.fn(tiles(() => 0));
    const t = new Terrain(f);
    await expect(t.getElevation(NaN, 0, 12)).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });
  it('pitch near +90 does not flip the perturbed ray downwards (no spurious near hit)', async () => {
    const r = await estimateTarget({ ...origin, eyeHeight: 40, bearing: 0, pitch: 89.8 }, { terrain: new Terrain(tiles(() => 0)) });
    expect(r.method).toBe('none');
    const up = await estimateTarget({ ...origin, eyeHeight: 40, bearing: 0, pitch: 120 }, { terrain: new Terrain(tiles(() => 0)) });
    expect(up.method).toBe('none');
  });
  it('negative eye height (observer below DEM) is clamped; flat-ground hit stays positive and sane', async () => {
    const r = await estimateTarget({ ...origin, eyeHeight: -30, bearing: 0, pitch: -1 }, { terrain: new Terrain(tiles(() => 0)) });
    expect(r.method).toBe('terrain');
    expect(r.distance).toBeGreaterThan(0);
    expect(r.distance).toBeLessThan(100);
  });
  it('eye 40 m up over flat ground looking at the horizon: first hit is not at 0', async () => {
    const r = await estimateTarget({ ...origin, eyeHeight: 40, bearing: 90, pitch: -0.5 }, { terrain: new Terrain(tiles(() => 100)) });
    expect(r.method).toBe('terrain');
    expect(r.distance).toBeGreaterThan(1000);
  });
  it('a hanging Overpass does not block the terrain answer', async () => {
    vi.useFakeTimers();
    try {
      const store = new BuildingStore(() => new Promise(() => undefined));
      const warn = vi.fn();
      const p = estimateTarget({ ...origin, eyeHeight: 10, bearing: 0, pitch: -2, useBuildings: true }, { terrain: new Terrain(tiles(() => 0)), buildings: store, onWarning: warn });
      await vi.advanceTimersByTimeAsync(7000);
      const r = await p;
      expect(r.method).toBe('terrain');
      expect(warn).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('terrain ground helper', () => {
  it('getGroundElevation takes the lowest nearby sample (roof-inflated centre)', async () => {
    const t = new Terrain(tiles((lat, lon) => (Math.abs(lat - 46.5) < 0.00005 && Math.abs(lon - 8) < 0.00007 ? 60 : 40)));
    expect(await t.getElevation(46.5, 8, 14)).toBeGreaterThan(41);
    expect(await t.getGroundElevation(46.5, 8, 14)).toBeCloseTo(40, 0);
  });
});

describe('estimator', () => {
  it('maxDist changes trigger a recompute', () => {
    const a = { ...origin, eyeHeight: 2, bearing: 0, pitch: 0, maxDist: 1000 };
    expect(changedEnough(a, { ...a, maxDist: 5000 })).toBe(true);
    expect(changedEnough(a, { ...a })).toBe(false);
  });
});

describe('buildings', () => {
  it('parses OSM heights and levels', () => {
    expect(buildingHeight({ height: '12 m' })).toBe(12);
    expect(buildingHeight({ height: '12,5' })).toBe(12.5);
    expect(buildingHeight({ height: '40 ft' })).toBeCloseTo(12.19, 1);
    expect(buildingHeight({ 'building:levels': '3;4' })).toBeCloseTo(12.8);
    expect(buildingHeight({ height: 'yes', 'building:levels': '5' })).toBeCloseTo(16);
    expect(buildingHeight({ building: 'yes' })).toBe(10);
    expect(buildingLevels({ 'building:levels': '3;4' })).toBe(4);
    expect(buildingLevels({ height: '-5' })).toBeUndefined();
  });
  it('falls back to a mirror on 5xx/network errors, but not on a 400', async () => {
    const calls: string[] = [];
    const ok = { ok: true, status: 200, headers: new Headers(), json: async () => ({ elements: [] }) } as unknown as Response;
    const resp = (status: number, h: Record<string, string> = {}) => ({ ok: false, status, headers: new Headers(h) }) as unknown as Response;
    const r = await postOverpass('q', ['a', 'b', 'c'], async (u) => {
      calls.push(u);
      if (u === 'a') throw new Error('network');
      if (u === 'b') return resp(504);
      return ok;
    });
    expect(r.elements).toEqual([]);
    expect(calls).toEqual(['a', 'b', 'c']);
    const bad: string[] = [];
    await expect(postOverpass('q', ['x', 'y'], async (u) => (bad.push(u), resp(400)))).rejects.toThrow(/400/);
    expect(bad).toHaveLength(1);
    await expect(postOverpass('q', ['x', 'y'], async () => resp(429, { 'Retry-After': '30' }))).rejects.toMatchObject({ retryAfterMs: 30000 });
  });
  it('re-fetches a cell after its buildings were evicted instead of serving holes', async () => {
    const mk = (id: number, lat: number, lon: number) => ({ type: 'way', id, tags: { building: 'yes' }, geometry: [{ lat, lon }, { lat: lat + 1e-4, lon }, { lat: lat + 1e-4, lon: lon + 1e-4 }] });
    const calls = vi.fn(async () => ({ elements: Array.from({ length: 15_050 }, (_, i) => mk(i + 1, 46.5005 + (i % 100) * 1e-5, 8.0005 + Math.floor(i / 100) * 1e-5)) }));
    const store = new BuildingStore(calls);
    await store.load(origin, 0, 300);
    const n = calls.mock.calls.length;
    await store.load(origin, 0, 300);
    expect(calls.mock.calls.length).toBeGreaterThan(n); // cell invalidated -> refetched
  });
});

describe('floors / height / pois', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  it('a floor set at home does not apply to the next building 100 m away', () => {
    const s = mem();
    rememberFloor(origin, 13, s);
    expect(rememberedFloor(destination(origin, 0, 100), s)).toBeNull();
    expect(rememberedFloor(destination(origin, 0, 30), s)?.floor).toBe(13);
  });
  it('throwing storage never throws', () => {
    const bad = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('quota'); } };
    expect(rememberedFloor(origin, bad)).toBeNull();
    expect(() => rememberFloor(origin, 3, bad)).not.toThrow();
  });
  it('iOS invalid altitude accuracy (-1) is rejected', () => {
    const h = new HeightTracker('ios');
    expect(h.add(1, 1, 50, -1)).toBe(false);
    expect(h.add(1, 1, 50, 5)).toBe(true);
  });
  it('POI parse merges node+way duplicates of the same landmark', () => {
    const p = parseOverpass({ elements: [
      { type: 'node', id: 1, lat: 10, lon: 10, tags: { tourism: 'attraction', name: 'Tower' } },
      { type: 'way', id: 2, center: { lat: 10.0001, lon: 10 }, tags: { tourism: 'attraction', name: 'Tower', height: '80' } },
    ] });
    expect(p).toHaveLength(1);
    expect(p[0]!.heightAboveGround).toBe(80);
  });
  it('an Overpass 200 with a timeout remark is not cached as "no places"', async () => {
    let calls = 0;
    let t = 0;
    const svc = createPoiService({
      storage: null,
      now: () => t,
      minIntervalMs: 0,
      fetcher: async () => (++calls === 1 ? { elements: [], remark: 'runtime error: Query timed out in "query" at line 1' } : { elements: [{ type: 'node', id: 1, lat: 46.5, lon: 8, tags: { natural: 'peak', name: 'P', ele: '2000' } }] }),
    });
    expect(await svc.getPois(46.5, 8)).toEqual([]);
    t = 1000;
    expect((await svc.getPois(46.5, 8)).length).toBe(1);
  });
});
void OverpassError;
void ({} as Building);
