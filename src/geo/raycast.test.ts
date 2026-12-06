import { describe, expect, it } from 'vitest';
import { BuildingStore, buildingHeight, firstBuildingHit, parseBuildings, type Building } from './buildings';
import { changedEnough } from './estimator';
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

  it('caches per cell: second load makes no request', async () => {
    let calls = 0;
    const store = new BuildingStore(async () => {
      calls++;
      return { elements: [] };
    });
    await store.load(origin, 0, 1000);
    await store.load(origin, 0, 1000);
    expect(calls).toBe(1);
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
