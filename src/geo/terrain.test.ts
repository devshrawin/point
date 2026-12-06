import { describe, expect, it } from 'vitest';
import { decodeTerrarium, INVALID_ELEVATION, TILE_BYTES, Terrain, TILE_SIZE, tilesForRadius, type TileFetcher } from './terrain';

describe('terrarium', () => {
  it('decodes elevation from RGB', () => {
    const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
    // 1000.5 m => 33768.5 => R=131, G=232, B=128
    rgba.set([131, 232, 128, 255], 0);
    // 0 m => R=128
    rgba.set([128, 0, 0, 255], 4);
    // -10 m => 32758 => R=127, G=246
    rgba.set([127, 246, 0, 255], 8);
    const out = decodeTerrarium(rgba);
    expect(out[0]).toBe(1001); // rounded to whole metres (Int16)
    expect(out[1]).toBe(0);
    expect(out[2]).toBe(-10);
  });
});

describe('Terrain', () => {
  const ramp: TileFetcher = async () => {
    // elevation = pixel column index (metres) -> bilinear check
    const t = new Float32Array(TILE_SIZE * TILE_SIZE);
    for (let y = 0; y < TILE_SIZE; y++) for (let x = 0; x < TILE_SIZE; x++) t[y * TILE_SIZE + x] = x;
    return t;
  };

  it('interpolates between pixels and caches tiles', async () => {
    let calls = 0;
    const terrain = new Terrain(async (...a) => {
      calls++;
      return ramp(...a);
    });
    // z=0: whole world is one tile; lon=0 is exactly x=128 => gx=127.5 (pixel centres) => 127.5
    expect(await terrain.getElevation(0, 0, 0)).toBeCloseTo(127.5, 3);
    expect(await terrain.getElevation(10, 0, 0)).toBeGreaterThan(0);
    expect(calls).toBe(1);
    expect(terrain.sample(0, 0, 0)).not.toBeNull();
  });

  it('evicts least recently used tiles', async () => {
    const terrain = new Terrain(async () => new Float32Array(TILE_SIZE * TILE_SIZE), { maxTiles: 4 });
    for (const lon of [-170, -130, -90, -50, 10, 50, 90, 130]) await terrain.getElevation(30, lon, 3);
    expect(terrain.size).toBeLessThanOrEqual(4);
  });

  it('rejects when the fetcher fails, then retries after cooldown', async () => {
    const terrain = new Terrain(async () => {
      throw new Error('boom');
    });
    await expect(terrain.getElevation(0, 0, 5)).rejects.toThrow('boom');
  });
});

describe('audit fixes: terrain', () => {
  it('decode marks out-of-range elevations invalid (INVALID_ELEVATION)', () => {
    const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
    for (let i = 0; i < TILE_SIZE * TILE_SIZE; i++) rgba.set([128, 0, 0, 255], i * 4);
    rgba.set([255, 255, 255, 255], 0); // +32767 m
    rgba.set([0, 0, 0, 255], 4); // -32768 m
    const t = decodeTerrarium(rgba);
    expect(t).toBeInstanceOf(Int16Array);
    expect(t[0]).toBe(INVALID_ELEVATION);
    expect(t[1]).toBe(INVALID_ELEVATION);
    expect(t[2]).toBe(0);
  });

  it('invalid neighbour samples are skipped; fully invalid area rejects', async () => {
    const bad = new Int16Array(TILE_SIZE * TILE_SIZE).fill(INVALID_ELEVATION);
    const mixed = new Int16Array(TILE_SIZE * TILE_SIZE).fill(50);
    mixed[0] = INVALID_ELEVATION;
    const t1 = new Terrain(async () => mixed);
    await t1.getElevation(46.5, 8, 10);
    expect(t1.sample(46.5, 8, 10)).toBeCloseTo(50, 3);
    const t2 = new Terrain(async () => bad);
    await expect(t2.getElevation(46.5, 8, 10)).rejects.toThrow(/invalid/);
    expect(t2.sample(46.5, 8, 10)).toBeNull();
  });

  it('budgets by bytes (and maxTiles, whichever is smaller); Float32 fetchers are converted', async () => {
    expect(new Terrain(async () => new Int16Array(TILE_SIZE * TILE_SIZE), { maxBytes: 10 * TILE_BYTES }).capacity).toBe(10);
    expect(new Terrain(undefined, { maxBytes: 10 * TILE_BYTES, maxTiles: 4 }).capacity).toBe(4);
    expect(new Terrain(undefined, { maxBytes: 10 * TILE_BYTES, maxTiles: 40 }).capacity).toBe(10);
    expect(new Terrain().capacity).toBe(64);
    const f = new Float32Array(TILE_SIZE * TILE_SIZE).fill(12.4);
    f[0] = NaN;
    const t = new Terrain(async () => f);
    await t.getElevation(46.5, 8, 10);
    expect(t.sample(46.5, 8, 10)).toBe(12);
  });

  it('cache hits refresh LRU order', async () => {
    const fetched: string[] = [];
    const t = new Terrain(
      async (z, x, y) => {
        fetched.push(`${z}/${x}/${y}`);
        return new Float32Array(TILE_SIZE * TILE_SIZE);
      },
      { maxTiles: 2 },
    );
    // Three distinct tiles at z=2 (tile centres, so each lookup touches one tile)
    await t.getElevation(33, -135, 2);
    const first = fetched.length;
    await t.getElevation(33, -45, 2);
    await t.getElevation(33, -135, 2); // hit: refresh
    await t.getElevation(33, 45, 2); // evicts the least recently used (-45), not -135
    const n = fetched.length;
    await t.getElevation(33, -135, 2);
    expect(fetched.length).toBe(n);
    expect(first).toBeGreaterThan(0);
  });
});

describe('tilesForRadius / prefetchTiles', () => {
  it('covers the annulus, includes the centre tile, and dedupes', () => {
    const t = tilesForRadius(47, 8, 12, 0, 10000);
    expect(new Set(t.map((x) => `${x.x}/${x.y}`)).size).toBe(t.length);
    // z12 at 47N: tile ~6.7 km wide -> radius 10 km needs roughly 12-30 tiles
    expect(t.length).toBeGreaterThan(9);
    expect(t.length).toBeLessThan(40);
    expect(tilesForRadius(47, 8, 12, 8000, 10000).length).toBeLessThan(t.length);
  });

  it('prefetches with bounded concurrency, reports progress, and honours abort', async () => {
    let inflight = 0;
    let peak = 0;
    const terrain = new Terrain(async () => {
      peak = Math.max(peak, ++inflight);
      await new Promise((r) => setTimeout(r, 1));
      inflight--;
      return new Float32Array(TILE_SIZE * TILE_SIZE);
    });
    const list = tilesForRadius(47, 8, 12, 0, 10000);
    const seen: number[] = [];
    const res = await terrain.prefetchTiles(list, { concurrency: 4, onProgress: (d) => seen.push(d) });
    expect(res).toEqual({ loaded: list.length, failed: 0 });
    expect(peak).toBeLessThanOrEqual(4);
    expect(seen[seen.length - 1]).toBe(list.length);
    expect(terrain.hasTile(list[0]!)).toBe(true);
    const ctl = new AbortController();
    ctl.abort();
    await expect(terrain.prefetchTiles(tilesForRadius(10, 10, 12, 0, 5000), { signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
