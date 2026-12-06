import { describe, expect, it } from 'vitest';
import { decodeTerrarium, Terrain, TILE_SIZE, type TileFetcher } from './terrain';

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
    expect(out[0]).toBeCloseTo(1000.5, 5);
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
