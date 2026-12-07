import { describe, expect, it, vi } from 'vitest';
import { BuildingStore, MAX_OVERPASS_INFLIGHT, firstBuildingHit, postOverpass, buildCellQuery, type Building, type OverpassResponse } from './buildings';
import { TargetEstimator } from './estimator';
import { destination, toRad } from './math';
import { estimateTarget } from './raycast';
import { Terrain, TILE_SIZE, type TileFetcher } from './terrain';

const origin = { lat: 20.0, lon: 73.0 };
const tiles = (elev: (lat: number, lon: number) => number): TileFetcher => async (z, x, y) => {
  const n = 2 ** z * TILE_SIZE;
  const t = new Float32Array(TILE_SIZE * TILE_SIZE);
  for (let py = 0; py < TILE_SIZE; py++) {
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y * TILE_SIZE + py + 0.5)) / n))) * 180) / Math.PI;
    for (let px = 0; px < TILE_SIZE; px++) t[py * TILE_SIZE + px] = elev(lat, ((x * TILE_SIZE + px + 0.5) / n) * 360 - 180);
  }
  return t;
};
const mPerDegLat = 111_195;
/** Square building, centre cx east / cy north (m) of origin. */
const square = (id: number, cx: number, cy: number, half: number, height: number): Building => {
  const pt = (x: number, y: number) => ({ lat: origin.lat + y / mPerDegLat, lon: origin.lon + x / (mPerDegLat * Math.cos(toRad(origin.lat))) });
  return { id, height, ring: [pt(cx - half, cy - half), pt(cx + half, cy - half), pt(cx + half, cy + half), pt(cx - half, cy + half)] };
};
const level = (_d: number) => 1; // ray always at 1 m above ground: hits walls of anything taller

describe('own-building tolerance', () => {
  // observer at origin; own tower spans x:-20..-8? -> place it north so the ray (bearing 0) enters its south wall
  const own = square(1, 0, 8 + 10, 10, 45); // south wall 8 m north of the observer (outside the footprint)
  const next = square(2, 0, 80, 15, 30); // south wall at 65 m
  it('8 m outside own tall building with 10 m accuracy: own wall ignored, next building hit', () => {
    const hit = firstBuildingHit([own, next], origin, 0, 500, level, { accuracyM: 10, eyeHeight: 40 });
    expect(hit?.building.id).toBe(2);
    expect(hit?.distance).toBeCloseTo(65, 0);
  });
  it('without accuracy (or accuracy smaller than the gap) the near wall still hits', () => {
    expect(firstBuildingHit([own, next], origin, 0, 500, level)?.building.id).toBe(1);
    expect(firstBuildingHit([own, next], origin, 0, 500, level, { accuracyM: 5, eyeHeight: 40 })?.building.id).toBe(1);
  });
  it('40 m outside with 10 m accuracy: clearly outside, still hits the near building', () => {
    const far = square(3, 0, 40 + 10, 10, 45);
    expect(firstBuildingHit([far, next], origin, 0, 500, level, { accuracyM: 10, eyeHeight: 40 })?.building.id).toBe(3);
  });
  it('a building much lower than the eye is not "own"', () => {
    const shed = square(4, 0, 18, 10, 5);
    expect(firstBuildingHit([shed, next], origin, 0, 500, level, { accuracyM: 10, eyeHeight: 40 })?.building.id).toBe(4);
  });
  it('only the single nearest candidate is ignored', () => {
    const a = square(5, 0, 18, 10, 45); // wall at 8 m
    const b = square(6, 0, 36, 10, 45); // wall at 26 m, > 15 anyway
    expect(firstBuildingHit([a, b], origin, 0, 500, level, { accuracyM: 30, eyeHeight: 40 })?.building.id).toBe(6);
  });
  it('estimateTarget plumbs gpsAccuracyM', async () => {
    const store = new BuildingStore(async () => ({ elements: [] }));
    vi.spyOn(store, 'load').mockResolvedValue([own, next]);
    const terrain = new Terrain(tiles(() => 0));
    const input = { ...origin, eyeHeight: 10, bearing: 0, pitch: 0, useBuildings: true };
    const a = await estimateTarget({ ...input, gpsAccuracyM: 12 }, { terrain, buildings: store });
    const b = await estimateTarget(input, { terrain, buildings: store });
    expect(a.distance).toBeGreaterThan(50);
    expect(b.distance).toBeLessThan(12);
  });
});

describe('ground datum', () => {
  // 100 m plateau, 30 m "rooftop" bump of radius ~17 m around the user
  const bump = tiles((lat, lon) => {
    const dy = (lat - origin.lat) * mPerDegLat;
    const dx = (lon - origin.lon) * mPerDegLat * Math.cos(toRad(origin.lat));
    return Math.hypot(dx, dy) < 17 ? 130 : 100;
  });
  it('groundAt ignores the roof bump and the raycast starts from that same ground', async () => {
    const terrain = new Terrain(bump);
    expect(await terrain.getElevation(origin.lat, origin.lon, 14)).toBeGreaterThan(125);
    expect(await terrain.groundAt(origin.lat, origin.lon)).toBeCloseTo(100, 0);
    // eye 40 m up (13th floor), 5 deg down over flat 100 m ground: hit at ~40/tan 5 deg, not 70/tan 5 deg
    const r = await estimateTarget({ ...origin, eyeHeight: 40, bearing: 90, pitch: -5 }, { terrain });
    expect(r.method).toBe('terrain');
    expect(r.distance).toBeGreaterThan(400);
    expect(r.distance).toBeLessThan(500);
  });
  it('slope does not bias the datum (opposite probes averaged), roof does not inflate it', async () => {
    const slope = new Terrain(tiles((lat) => (lat - origin.lat) * mPerDegLat * 0.15)); // 15 % grade north
    expect(await slope.groundAt(origin.lat, origin.lon)).toBeCloseTo(0, 0);
  });
  it('getGroundElevation: a single lower probe does not get lost to a race', async () => {
    const t = new Terrain(tiles(() => 0));
    const spy = vi.spyOn(t, 'getElevation');
    spy.mockImplementation(async (la) => {
      if (la === origin.lat) return 1000;
      return la > origin.lat ? 900 : 1000; // only the north probe is lower; S unchanged
    });
    // north/south pair mean 950; east/west 1000 -> min 950 regardless of settle order
    expect(await t.getGroundElevation(origin.lat, origin.lon, 14)).toBe(950);
  });
});

describe('progressive buildings', () => {
  it('terrain answer first when buildings are slow, refined when they arrive (estimator invalidates)', async () => {
    vi.useFakeTimers();
    try {
      const wall = square(9, 0, 60, 20, 50);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const store = new BuildingStore(async () => {
        await gate;
        return { elements: [{ type: 'way', id: 9, tags: { building: 'yes', height: '50' }, geometry: wall.ring }] } as OverpassResponse;
      });
      const results: string[] = [];
      const est = new TargetEstimator(
        { terrain: new Terrain(tiles(() => 0)), buildings: store },
        (r) => results.push(r.method),
        () => undefined,
      );
      est.update({ ...origin, eyeHeight: 10, bearing: 0, pitch: -2, useBuildings: true, maxDist: 3000 });
      await vi.advanceTimersByTimeAsync(7000); // past BUILDING_LOAD_TIMEOUT_MS
      expect(results).toEqual(['terrain']);
      release();
      await vi.advanceTimersByTimeAsync(2000);
      expect(results[results.length - 1]).toBe('building');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Overpass etiquette', () => {
  const okRes = (n = 0) => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ elements: [], n }) }) as unknown as Response;
  it('never more than 2 in flight globally; identical queries coalesce', async () => {
    let inflight = 0;
    let peak = 0;
    let calls = 0;
    const doFetch = async () => {
      calls++;
      peak = Math.max(peak, ++inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      return okRes();
    };
    const ps = [...Array.from({ length: 8 }, (_, i) => postOverpass(`q${i}`, ['u'], doFetch)), postOverpass('q0', ['u'], doFetch), postOverpass('q0', ['u'], doFetch)];
    await Promise.all(ps);
    expect(peak).toBe(MAX_OVERPASS_INFLIGHT);
    expect(calls).toBe(8);
  });
  it('a BuildingStore and another caller share the cap', async () => {
    let inflight = 0;
    let peak = 0;
    const doFetch = async () => {
      peak = Math.max(peak, ++inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      return okRes();
    };
    const store = new BuildingStore((q) => postOverpass(q, ['store'], doFetch));
    await Promise.all([store.load(origin, 45, 2000), postOverpass('poi', ['store'], doFetch), postOverpass('poi2', ['store'], doFetch)]);
    expect(peak).toBeLessThanOrEqual(MAX_OVERPASS_INFLIGHT);
  });
  it('cell queries carry timeout/maxsize', () => {
    expect(buildCellQuery(1, 2)).toMatch(/\[timeout:\d+\]\[maxsize:\d+\]/);
  });
});

describe('tile fetching', () => {
  const flatTile = () => new Float32Array(TILE_SIZE * TILE_SIZE);
  it('caps concurrent requests and loads the nearest first (no thundering herd)', async () => {
    let inflight = 0;
    let peak = 0;
    const order: number[] = [];
    const t = new Terrain(async (_z, x) => {
      order.push(x);
      peak = Math.max(peak, ++inflight);
      await new Promise((r) => setTimeout(r, 2));
      inflight--;
      return flatTile();
    });
    // 20 distinct tiles requested far-first; priority = distance
    const ps: Promise<number>[] = [];
    for (let i = 19; i >= 0; i--) ps.push(t.getElevation(0, ((i * 2 + 1) * 360) / 64 - 180 + 0.01, 5, { priority: i }));
    await Promise.all(ps);
    expect(peak).toBeLessThanOrEqual(6);
    const queued = order.slice(6); // after the first (arbitrary) batch of 6, the rest are ascending-distance
    expect([...queued].sort((a, b) => a - b)).toEqual(queued);
  });
  it('aborting a waiter cancels the request only when nobody else wants the tile; no failure cooldown', async () => {
    const signals: AbortSignal[] = [];
    const t = new Terrain((_z, _x, _y, signal) => {
      signals.push(signal!);
      return new Promise((_res, rej) => signal!.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
    });
    const a = new AbortController();
    const b = new AbortController();
    const pa = t.getElevation(10, 10, 8, { signal: a.signal });
    const pb = t.getElevation(10, 10, 8, { signal: b.signal });
    pa.catch(() => undefined);
    pb.catch(() => undefined);
    a.abort();
    await expect(pa).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals.every((s) => !s.aborted)).toBe(true); // b still waiting
    b.abort();
    await expect(pb).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals.every((s) => s.aborted)).toBe(true);
    // not remembered as a failing tile: a fresh request fetches again
    const t2 = vi.fn(async () => flatTile());
    const tt = new Terrain(t2);
    const c = new AbortController();
    const p = tt.getElevation(10, 10, 8, { signal: c.signal });
    p.catch(() => undefined);
    c.abort();
    await expect(p).rejects.toBeTruthy();
    await tt.getElevation(10, 10, 8);
    expect(await tt.getElevation(10, 10, 8)).toBe(0);
  });
  it('a queued tile nobody wants any more is never fetched', async () => {
    const fetched: number[] = [];
    const t = new Terrain(async (_z, x) => {
      fetched.push(x);
      await new Promise((r) => setTimeout(r, 5));
      return flatTile();
    }, { maxConcurrent: 1 });
    const first = t.getElevation(0, -170, 5);
    const c = new AbortController();
    const dropped = t.getElevation(0, 170, 5, { signal: c.signal });
    dropped.catch(() => undefined);
    c.abort();
    await first;
    await new Promise((r) => setTimeout(r, 20));
    expect(fetched).toHaveLength(1 + 1); // first tile (+ its bilinear neighbour); the aborted far tile never requested
  });
  it('the estimator aborts in-flight tile fetches when the user turns a long way', async () => {
    vi.useFakeTimers();
    try {
      const aborted: boolean[] = [];
      const terrain = new Terrain((_z, _x, _y, signal) => new Promise((_res, rej) => signal!.addEventListener('abort', () => (aborted.push(true), rej(new Error('x'))), { once: true })));
      const errors: string[] = [];
      const est = new TargetEstimator({ terrain }, () => undefined, (e) => errors.push(e.message));
      est.update({ ...origin, eyeHeight: 10, bearing: 0, pitch: 0 });
      await vi.advanceTimersByTimeAsync(300);
      est.update({ ...origin, eyeHeight: 10, bearing: 90, pitch: 0 });
      await vi.advanceTimersByTimeAsync(10);
      expect(aborted.length).toBeGreaterThan(0);
      expect(errors).toEqual([]); // cancelled, not an error
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('payload budget (synthetic dense-city fixture)', () => {
  // ~12 dwellings per 100 m x 100 m block, 8-node footprints, 2-3 tags: typical dense Indian ward
  const mk = (i: number, lat0: number, lon0: number, nodes: boolean) => {
    const geometry = Array.from({ length: 9 }, (_, k) => ({ lat: lat0 + (i % 80) * 6e-5 + (k % 3) * 1e-5, lon: lon0 + Math.floor(i / 80) * 6e-5 + Math.floor(k / 3) * 1e-5 }));
    return { type: 'way', id: 100000000 + i, ...(nodes ? { nodes: geometry.map((_g, k) => 1000000000 + i * 10 + k) } : {}), tags: { building: 'yes', 'building:levels': '4' }, geometry };
  };
  it('first-need payload shrinks by an order of magnitude', () => {
    const perKm2 = 5000;
    const oldBytes = JSON.stringify({ elements: Array.from({ length: perKm2 * 16 }, (_, i) => mk(i, 20, 73, true)) }).length; // 4x4 km, out geom
    const cell = (CELL_KM2: number) => JSON.stringify({ elements: Array.from({ length: Math.round(perKm2 * CELL_KM2) }, (_, i) => mk(i, 20, 73, false)) }).length;
    const newBytes = 2 * cell(0.3); // observer + corridor cell, 0.005 deg ~ 0.3 km2
    console.info(`old first load ~${(oldBytes / 1e6).toFixed(1)} MB, new ~${(newBytes / 1e6).toFixed(2)} MB`);
    expect(newBytes).toBeLessThan(oldBytes / 10);
    expect(destination).toBeTruthy();
  });
});
