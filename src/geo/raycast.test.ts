import { describe, expect, it, vi } from 'vitest';
import { BuildingStore, OverpassError, buildingAt, buildingHeight, buildingLevels, fetchBuildingAt, firstBuildingHit, parseBuildings, type Building } from './buildings';
import { TargetEstimator, changedEnough } from './estimator';
import { destination, haversine, toRad, curvatureDrop } from './math';
import { estimateTarget } from './raycast';
import { Terrain, TILE_SIZE, type TileFetcher } from './terrain';

const origin = { lat: 46.5, lon: 8.0 };

/** Synthetic DEM from an elevation(lat, lon) function, sampled per pixel. */
function syntheticTiles(elev: (lat: number, lon: number) => number): TileFetcher {
  return async (z, x, y) => {
    const n = 2 ** z * TILE_SIZE;
    const t = new Float32Array(TILE_SIZE * TILE_SIZE);
    for (let py = 0; py < TILE_SIZE; py++) {
      const gy = y * TILE_SIZE + py + 0.5;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / n))) * 180) / Math.PI;
      for (let px = 0; px < TILE_SIZE; px++) {
        const lon = ((x * TILE_SIZE + px + 0.5) / n) * 360 - 180;
        t[py * TILE_SIZE + px] = elev(lat, lon);
      }
    }
    return t;
  };
}

const flat = () => new Terrain(syntheticTiles(() => 0));

describe('estimateTarget on synthetic DEM', () => {
  it('flat 0 m, eye 100 m, pitch -1° hits at ~100/tan(1°) (curvature-corrected)', async () => {
    const r = await estimateTarget(
      { ...origin, eyeHeight: 100, bearing: 45, pitch: -1 },
      { terrain: flat() },
    );
    expect(r.method).toBe('terrain');
    // Pure geometry: 5729 m. Curvature+refraction pulls the hit in by ~2%.
    expect(Math.abs(r.distance - 100 / Math.tan(toRad(1))) / 5729).toBeLessThan(0.03);
    // Exact against the quadratic including drop.
    const d = r.distance;
    expect(100 - d * Math.tan(toRad(1)) - curvatureDrop(d)).toBeCloseTo(0, 0);
    expect(haversine(origin, r)).toBeCloseTo(d, -1);
    expect(r.uncertainty!.nearDist).toBeLessThan(d);
    expect(r.uncertainty!.farDist).toBeGreaterThan(d);
  });

  it('500 m ridge at 3 km east, pitch 0 hits at ~3 km', async () => {
    const ridgeStart = destination(origin, 90, 3000);
    const terrain = new Terrain(
      syntheticTiles((_lat, lon) => (lon >= ridgeStart.lon ? 500 : 0)),
    );
    const r = await estimateTarget({ ...origin, eyeHeight: 1.6, bearing: 90, pitch: 0 }, { terrain });
    expect(r.method).toBe('terrain');
    expect(Math.abs(r.distance - 3000)).toBeLessThan(100);
    expect(r.elevation).toBeGreaterThanOrEqual(0); // cliff edge is smoothed by bilinear sampling
  });

  it('steep 500 m wall at 3 km, pitch +3° reports ray height, not the smoothed foot', async () => {
    const wallStart = destination(origin, 90, 3000);
    const terrain = new Terrain(syntheticTiles((_lat, lon) => (lon >= wallStart.lon ? 500 : 0)));
    const r = await estimateTarget({ ...origin, eyeHeight: 1.6, bearing: 90, pitch: 3 }, { terrain });
    expect(r.method).toBe('terrain');
    expect(Math.abs(r.distance - 3000)).toBeLessThan(100);
    const expected = 1.6 + r.distance * Math.tan(toRad(3)) - curvatureDrop(r.distance);
    expect(expected).toBeGreaterThan(140);
    expect(Math.abs(r.elevation - expected) / expected).toBeLessThan(0.1);
  });

  it('pitch +10° over flat ground is sky', async () => {
    const r = await estimateTarget({ ...origin, eyeHeight: 1.6, bearing: 0, pitch: 10 }, { terrain: flat() });
    expect(r.method).toBe('none');
    expect(r.uncertainty).toBeNull();
  });

  it('building within range preempts terrain', async () => {
    const p = destination(origin, 0, 200);
    const d = 0.0002; // ~22 m box
    const resp = {
      elements: [
        {
          type: 'way',
          id: 1,
          tags: { name: 'Tower', height: '30' },
          geometry: [
            { lat: p.lat - d, lon: p.lon - d },
            { lat: p.lat - d, lon: p.lon + d },
            { lat: p.lat + d, lon: p.lon + d },
            { lat: p.lat + d, lon: p.lon - d },
            { lat: p.lat - d, lon: p.lon - d },
          ],
        },
      ],
    };
    const buildings = new BuildingStore(async () => resp);
    const r = await estimateTarget(
      { ...origin, eyeHeight: 1.6, bearing: 0, pitch: 0, useBuildings: true },
      { terrain: flat(), buildings },
    );
    expect(r.method).toBe('building');
    expect(r.buildingName).toBe('Tower');
    expect(Math.abs(r.distance - (200 - 0.0002 * 111195))).toBeLessThan(3);
  });

  it('buildings failure degrades to terrain with a warning', async () => {
    const warnings: string[] = [];
    const buildings = new BuildingStore(async () => {
      throw new Error('offline');
    });
    const r = await estimateTarget(
      { ...origin, eyeHeight: 1.6, bearing: 0, pitch: -2, useBuildings: true },
      { terrain: flat(), buildings, onWarning: (m) => warnings.push(m) },
    );
    expect(r.method).toBe('terrain');
    expect(warnings[0]).toContain('offline');
  });
});

describe('buildings', () => {
  const square = (cx: number, cy: number, half: number, height: number): Building => {
    // cx east / cy north in metres from origin
    const pt = (x: number, y: number) => ({
      lat: origin.lat + y / 111195,
      lon: origin.lon + x / (111195 * Math.cos(toRad(origin.lat))),
    });
    return {
      id: 1,
      height,
      ring: [pt(cx - half, cy - half), pt(cx + half, cy - half), pt(cx + half, cy + half), pt(cx - half, cy + half)],
    };
  };

  it('ray hits the near edge of a square polygon', () => {
    const hit = firstBuildingHit([square(0, 100, 10, 20)], origin, 0, 1000, () => 1.6);
    expect(hit!.distance).toBeCloseTo(90, 0);
  });

  it('ray passing over the roof or beside the building misses', () => {
    expect(firstBuildingHit([square(0, 100, 10, 20)], origin, 0, 1000, () => 50)).toBeNull();
    expect(firstBuildingHit([square(0, 100, 10, 20)], origin, 90, 1000, () => 1.6)).toBeNull();
    expect(firstBuildingHit([square(0, 100, 10, 20)], origin, 0, 50, () => 1.6)).toBeNull();
  });

  it('picks the nearest of several buildings and ignores one containing the origin', () => {
    const far = { ...square(0, 300, 10, 20), id: 2 };
    const near = { ...square(0, 100, 10, 20), id: 3 };
    const around = { ...square(0, 0, 5, 20), id: 4 };
    expect(firstBuildingHit([far, near, around], origin, 0, 1000, () => 1.6)!.building.id).toBe(3);
  });

  it('height heuristics', () => {
    expect(buildingHeight({ height: '25' })).toBe(25);
    expect(buildingHeight({ 'building:levels': '5' })).toBeCloseTo(16);
    expect(buildingHeight({})).toBe(10);
    expect(parseBuildings({ elements: [{ type: 'way', id: 1, geometry: [{ lat: 0, lon: 0 }] }] })).toHaveLength(0);
  });

  it('levels: tagged storeys, else from a tagged height, else unknown', () => {
    expect(buildingLevels({ 'building:levels': '14' })).toBe(14);
    expect(buildingLevels({ height: '48' })).toBe(15);
    expect(buildingLevels({})).toBeUndefined();
  });

  it('finds the building the user stands in', async () => {
    const tower = { ...square(0, 0, 15, 45), id: 7, levels: 14 };
    const other = { ...square(0, 100, 10, 20), id: 8 };
    expect(buildingAt([other, tower], origin)?.id).toBe(7);
    expect(buildingAt([other], origin)).toBeNull();
    const ring = tower.ring.map((p) => ({ lat: p.lat, lon: p.lon }));
    const b = await fetchBuildingAt(origin, async (q) => {
      expect(q).toMatch(/around:40,46\.500000,8\.000000/);
      return { elements: [{ type: 'way', id: 9, tags: { building: 'apartments', 'building:levels': '14' }, geometry: ring }] };
    });
    expect(b).toMatchObject({ id: 9, levels: 14 });
  });

  it('caches per cell: second load makes no request', async () => {
    let calls = 0;
    const store = new BuildingStore(async () => {
      calls++;
      return { elements: [] };
    });
    await store.load(origin, 0, 1000);
    const n = calls;
    await store.load(origin, 0, 1000);
    expect(calls).toBe(n);
  });
});

describe('estimator throttling', () => {
  it('ignores negligible changes', () => {
    const a = { ...origin, eyeHeight: 1.6, bearing: 10, pitch: 0 };
    expect(changedEnough(null, a)).toBe(true);
    expect(changedEnough(a, { ...a, bearing: 10.1 })).toBe(false);
    expect(changedEnough(a, { ...a, bearing: 10.5 })).toBe(true);
    expect(changedEnough(a, { ...a, pitch: 0.2 })).toBe(true);
    expect(changedEnough(a, { ...a, useBuildings: true })).toBe(true);
  });
});

describe('side-ray tile demand', () => {
  it('side rays use z<=11 beyond 10 km and stop at 1.5x the main hit', async () => {
    const wall = destination(origin, 90, 30_000);
    const inner = syntheticTiles((_lat, lon) => (lon >= wall.lon ? 3000 : 0));
    const requested: { z: number; x: number; y: number }[] = [];
    const terrain = new Terrain(async (z, x, y) => {
      requested.push({ z, x, y });
      return inner(z, x, y);
    }, { maxBytes: 400 * 128 * 1024 });
    const r = await estimateTarget({ ...origin, eyeHeight: 1.6, bearing: 90, pitch: 0.5, accuracyDeg: 5 }, { terrain });
    expect(r.method).toBe('terrain');
    expect(Math.abs(r.distance - 30_000)).toBeLessThan(500);
    const far = requested.filter((t) => t.z === 12);
    const keys = new Set(requested.map((t) => `${t.z}/${t.x}/${t.y}`));
    expect(keys.size).toBe(requested.length);
    // z12 only along the main ray (a 1-tile-wide corridor); side rays add z11 tiles.
    expect(far.length).toBeLessThanOrEqual(8);
    expect(requested.filter((t) => t.z === 11).length).toBeGreaterThan(0);
    expect(requested.length).toBeLessThanOrEqual(24);
  });
});

describe('audit fixes: raycast', () => {
  it('grazing ray hits a thin 30 m ridge in front of a bigger far mountain', async () => {
    const ridge = destination(origin, 90, 8000);
    const mtn = destination(origin, 90, 15000);
    const halfLon = (15 / 111195) / Math.cos(toRad(origin.lat));
    const terrain = new Terrain(
      syntheticTiles((_lat, lon) => {
        if (Math.abs(lon - ridge.lon) <= halfLon) return 400;
        if (lon >= mtn.lon) return 2500;
        return 0;
      }),
    );
    // Ray height ~200 m at 8 km: 200 = 1.6 + 8000*tan(p) - curvature
    const pitch = (Math.atan((200 - 1.6 + curvatureDrop(8000)) / 8000) * 180) / Math.PI;
    const r = await estimateTarget({ ...origin, eyeHeight: 1.6, bearing: 90, pitch }, { terrain });
    expect(r.method).toBe('terrain');
    expect(Math.abs(r.distance - 8000)).toBeLessThan(60);
  });

  it('looking steeply up exits early as sky without marching to maxDist', async () => {
    const terrain = flat();
    const spy = vi.spyOn(terrain, 'sample');
    const r = await estimateTarget({ ...origin, eyeHeight: 1.6, bearing: 0, pitch: 60 }, { terrain });
    expect(r.method).toBe('none');
    expect(spy.mock.calls.length).toBeLessThan(900);
  });

  it('result carries its input', async () => {
    const input = { ...origin, eyeHeight: 1.6, bearing: 33, pitch: -2 };
    const r = await estimateTarget(input, { terrain: flat() });
    expect(r.input).toEqual(input);
    const sky = await estimateTarget({ ...input, pitch: 20 }, { terrain: flat() });
    expect(sky.input.bearing).toBe(33);
  });

  it('main terrain hit survives failure of side-ray tiles', async () => {
    const inner = syntheticTiles(() => 0);
    // Only the tile column containing the origin loads; side rays leave it and fail.
    const terrain = new Terrain(async (z, x, y) => {
      if (x !== Math.floor(((origin.lon + 180) / 360) * 2 ** z)) throw new Error('boom');
      return inner(z, x, y);
    });
    const warnings: string[] = [];
    const r = await estimateTarget(
      { ...origin, eyeHeight: 100, bearing: 0, pitch: -1, accuracyDeg: 45 },
      { terrain, onWarning: (m) => warnings.push(m) },
    );
    expect(r.method).toBe('terrain');
    expect(r.uncertainty).not.toBeNull();
    expect(r.uncertainty!.farOpen).toBe(true);
    expect(Number.isFinite(r.uncertainty!.nearDist)).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('audit fixes: buildings', () => {
  const box = (cx: number, cy: number, half: number, height: number, id = 1): Building => {
    const pt = (x: number, y: number) => ({
      lat: origin.lat + y / 111195,
      lon: origin.lon + x / (111195 * Math.cos(toRad(origin.lat))),
    });
    return {
      id,
      height,
      ring: [pt(cx - half, cy - half), pt(cx + half, cy - half), pt(cx + half, cy + half), pt(cx - half, cy + half)],
    };
  };

  it('roof hit: ray entering above the roof but descending into it hits where it crosses the top', () => {
    // building 100..140 m north, height 20; ray height 30 at 100 m falling to 10 at 140 m
    const b = box(0, 120, 20, 20);
    const hit = firstBuildingHit([b], origin, 0, 1000, (d) => 30 - ((d - 100) * 20) / 40);
    expect(hit!.distance).toBeCloseTo(120, 0);
    expect(hit!.heightAboveGround).toBeCloseTo(20, 5);
  });

  it('building elevation = ground + ray height (capped at roof)', async () => {
    const p = destination(origin, 0, 200);
    const d = 0.0002;
    const resp = {
      elements: [
        {
          type: 'way',
          id: 1,
          tags: { height: '30' },
          geometry: [
            { lat: p.lat - d, lon: p.lon - d },
            { lat: p.lat - d, lon: p.lon + d },
            { lat: p.lat + d, lon: p.lon + d },
            { lat: p.lat + d, lon: p.lon - d },
          ],
        },
      ],
    };
    const r = await estimateTarget(
      { ...origin, eyeHeight: 1.6, bearing: 0, pitch: 0, useBuildings: true },
      { terrain: new Terrain(syntheticTiles(() => 100)), buildings: new BuildingStore(async () => resp) },
    );
    expect(r.method).toBe('building');
    expect(r.elevation).toBeCloseTo(101.6, 0);
    expect(r.uncertainty!.nearDist).toBeCloseTo(r.distance * 0.9, 5);
    expect(r.uncertainty!.farOpen).toBe(false);
  });

  it('parses multipolygon relations (outer ways) and queries them', async () => {
    const ring = [
      { lat: 46.5, lon: 8 },
      { lat: 46.5, lon: 8.001 },
      { lat: 46.501, lon: 8.001 },
    ];
    const resp = {
      elements: [
        {
          type: 'relation',
          id: 7,
          tags: { building: 'yes', name: 'Hall' },
          members: [
            { type: 'way', role: 'outer', geometry: ring },
            { type: 'way', role: 'inner', geometry: ring },
          ],
        },
      ],
    };
    const b = parseBuildings(resp);
    expect(b).toHaveLength(1);
    expect(b[0].name).toBe('Hall');
    let query = '';
    const store = new BuildingStore(async (q) => {
      query = q;
      return resp;
    });
    const list = await store.load(origin, 0, 500);
    expect(query).toContain('relation["building"]');
    expect(list.length).toBe(1);
  });

  it('first load fetches only the ~300 m neighbourhood: a few small per-cell queries, not a 4x4 km block', async () => {
    const queries: string[] = [];
    const store = new BuildingStore(async (q) => {
      queries.push(q);
      return { elements: [] };
    });
    await store.load(origin, 0, 100);
    expect(queries.length).toBeLessThanOrEqual(4);
    for (const q of queries) {
      expect(q).toMatch(/^\[out:json\]\[timeout:\d+\]\[maxsize:\d+\];/);
      expect(q).toContain('out tags geom qt');
      expect(q.match(/\(\d+\.\d+,\d+\.\d+,\d+\.\d+,\d+\.\d+\)/g)).toHaveLength(2); // one bbox for ways, one for relations
    }
  });

  it('indexes by bbox cells: a building crossing a cell boundary is found from the other cell', async () => {
    // spans lat 46.499..46.501 across the 46.50 cell edge; ray starts south of it
    const geometry = [
      { lat: 46.499, lon: 8.0 },
      { lat: 46.499, lon: 8.0005 },
      { lat: 46.501, lon: 8.0005 },
      { lat: 46.501, lon: 8.0 },
    ];
    const store = new BuildingStore(async () => ({ elements: [{ type: 'way', id: 5, geometry }] }));
    const list = await store.load({ lat: 46.4975, lon: 8.00025 }, 0, 100);
    expect(list.map((b) => b.id)).toContain(5);
  });

  it('server remark (timeout) does not mark cells loaded; later call retries', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const store = new BuildingStore(async () => {
        calls++;
        return calls <= 4 ? { elements: [], remark: 'runtime error: Query timed out' } : { elements: [] }; // the whole first round fails
      });
      await expect(store.load(origin, 0, 500)).rejects.toThrow(/timed out/);
      const n = calls;
      await expect(store.load(origin, 0, 500)).rejects.toThrow(/recently failed/); // backoff, no request
      expect(calls).toBe(n);
      vi.advanceTimersByTime(6000);
      await store.load(origin, 0, 500);
      expect(calls).toBeGreaterThan(n);
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects Retry-After from a 429', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const store = new BuildingStore(async () => {
        calls++;
        if (calls <= 4) throw new OverpassError('Overpass HTTP 429', 60_000); // the whole first round
        return { elements: [] };
      });
      await expect(store.load(origin, 0, 500)).rejects.toThrow(/429/);
      vi.advanceTimersByTime(30_000);
      await expect(store.load(origin, 0, 500)).rejects.toThrow(/recently failed/);
      vi.advanceTimersByTime(31_000);
      await store.load(origin, 0, 500);
      expect(calls).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('audit fixes: estimator', () => {
  it('whole-run timeout resets running, reports error, then recovers', async () => {
    vi.useFakeTimers();
    try {
      const hung = new Terrain(() => new Promise<Float32Array>(() => undefined));
      const deps = { terrain: hung };
      const errors: Error[] = [];
      const results: unknown[] = [];
      const est = new TargetEstimator(deps, (r) => results.push(r), (e) => errors.push(e), 1000);
      est.update({ ...origin, eyeHeight: 1.6, bearing: 0, pitch: -2 });
      await vi.advanceTimersByTimeAsync(1500);
      expect(errors[0]?.message).toMatch(/timed out/);
      deps.terrain = flat();
      est.update({ ...origin, eyeHeight: 1.6, bearing: 5, pitch: -2 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(results.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off exponentially (250 ms -> 5 s cap) after errors and resets after success', async () => {
    vi.useFakeTimers();
    try {
      const deps = {
        terrain: new Terrain(async () => {
          throw new Error('down');
        }),
      };
      const errTimes: number[] = [];
      let results = 0;
      const est = new TargetEstimator(deps, () => results++, () => errTimes.push(Date.now()));
      let b = 0;
      for (let t = 0; t < 20_000; t += 100) {
        est.update({ ...origin, eyeHeight: 1.6, bearing: (b += 1), pitch: -2 });
        await vi.advanceTimersByTimeAsync(100);
      }
      const gaps = errTimes.slice(1).map((t, i) => t - errTimes[i]);
      expect(gaps[0]).toBeGreaterThanOrEqual(500);
      expect(gaps[1]).toBeGreaterThan(gaps[0]);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(5100);
      expect(gaps[gaps.length - 1]).toBeGreaterThanOrEqual(4900);
      // recovery
      deps.terrain = flat();
      await vi.advanceTimersByTimeAsync(6000);
      est.update({ ...origin, eyeHeight: 1.6, bearing: 200, pitch: -2 });
      await vi.advanceTimersByTimeAsync(300);
      expect(results).toBe(1);
      est.update({ ...origin, eyeHeight: 1.6, bearing: 250, pitch: -2 });
      await vi.advanceTimersByTimeAsync(300); // back to the 250 ms cadence
      expect(results).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
