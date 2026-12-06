export const TILE_SIZE = 256;
const MAX_LAT = 85.0511287798;
const FAILURE_COOLDOWN_MS = 20_000;

/** Returns TILE_SIZE*TILE_SIZE elevations in metres, row-major. */
export type TileFetcher = (z: number, x: number, y: number) => Promise<Float32Array>;

/** Terrarium: elevation = (R*256 + G + B/256) - 32768. */
export function decodeTerrarium(rgba: ArrayLike<number>): Float32Array {
  const out = new Float32Array(TILE_SIZE * TILE_SIZE);
  for (let i = 0; i < out.length; i++) {
    out[i] = rgba[i * 4] * 256 + rgba[i * 4 + 1] + rgba[i * 4 + 2] / 256 - 32768;
  }
  return out;
}

export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

export const fetchTerrariumTile: TileFetcher = async (z, x, y) => {
  const res = await fetch(TERRARIUM_URL.replace('{z}', `${z}`).replace('{x}', `${x}`).replace('{y}', `${y}`));
  if (!res.ok) throw new Error(`Elevation tile ${z}/${x}/${y}: HTTP ${res.status}`);
  const bitmap = await createImageBitmap(await res.blob());
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(TILE_SIZE, TILE_SIZE).getContext('2d', { willReadFrequently: true });
  } else {
    const c = document.createElement('canvas');
    c.width = c.height = TILE_SIZE;
    ctx = c.getContext('2d', { willReadFrequently: true });
  }
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return decodeTerrarium(ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data);
};

/** Fractional global pixel coordinates at zoom z. */
function globalPixel(lat: number, lon: number, z: number): { gx: number; gy: number } {
  const n = 2 ** z * TILE_SIZE;
  const la = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  const gx = ((lon + 180) / 360) * n;
  const gy = ((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n;
  return { gx: gx - 0.5, gy: gy - 0.5 }; // pixel centres
}

export interface TerrainOptions {
  maxTiles?: number;
}

export class Terrain {
  private readonly cache = new Map<string, Float32Array>(); // insertion order = LRU order
  private readonly pending = new Map<string, Promise<Float32Array>>();
  private readonly failures = new Map<string, { at: number; error: Error }>();
  private readonly maxTiles: number;

  constructor(
    private readonly fetchTile: TileFetcher = fetchTerrariumTile,
    opts: TerrainOptions = {},
  ) {
    this.maxTiles = opts.maxTiles ?? 64;
  }

  private tileCoords(z: number, gx: number, gy: number): { tx: number; ty: number; px: number; py: number } {
    const n = 2 ** z;
    const ix = Math.floor(gx);
    const iy = Math.floor(gy);
    const tx = Math.floor(ix / TILE_SIZE);
    const ty = Math.floor(iy / TILE_SIZE);
    return {
      tx: ((tx % n) + n) % n,
      ty: Math.max(0, Math.min(n - 1, ty)),
      px: ix - tx * TILE_SIZE,
      py: Math.max(0, Math.min(TILE_SIZE - 1, iy - ty * TILE_SIZE)),
    };
  }

  private loadTile(z: number, x: number, y: number): Promise<Float32Array> {
    const key = `${z}/${x}/${y}`;
    const hit = this.cache.get(key);
    if (hit) return Promise.resolve(hit);
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const failed = this.failures.get(key);
    if (failed && Date.now() - failed.at < FAILURE_COOLDOWN_MS) return Promise.reject(failed.error);
    const p = this.fetchTile(z, x, y).then(
      (data) => {
        this.pending.delete(key);
        this.failures.delete(key);
        this.cache.set(key, data);
        while (this.cache.size > this.maxTiles) {
          this.cache.delete(this.cache.keys().next().value as string);
        }
        return data;
      },
      (err: unknown) => {
        this.pending.delete(key);
        const error = err instanceof Error ? err : new Error(String(err));
        this.failures.set(key, { at: Date.now(), error });
        throw error;
      },
    );
    this.pending.set(key, p);
    return p;
  }

  private cached(z: number, x: number, y: number): Float32Array | undefined {
    const key = `${z}/${x}/${y}`;
    const t = this.cache.get(key);
    if (t) {
      this.cache.delete(key);
      this.cache.set(key, t);
    }
    return t;
  }

  /** The (up to 4) tiles needed for bilinear interpolation at a point. */
  private neighbourhood(lat: number, lon: number, z: number) {
    const { gx, gy } = globalPixel(lat, lon, z);
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    return {
      fx: gx - x0,
      fy: gy - y0,
      px: [
        this.tileCoords(z, x0, y0),
        this.tileCoords(z, x0 + 1, y0),
        this.tileCoords(z, x0, y0 + 1),
        this.tileCoords(z, x0 + 1, y0 + 1),
      ],
    };
  }

  /** Elevation if all needed tiles are already cached, else null. */
  sample(lat: number, lon: number, z: number): number | null {
    const { fx, fy, px } = this.neighbourhood(lat, lon, z);
    const v: number[] = [];
    for (const p of px) {
      const t = this.cached(z, p.tx, p.ty);
      if (!t) return null;
      v.push(t[p.py * TILE_SIZE + p.px]);
    }
    const top = v[0] * (1 - fx) + v[1] * fx;
    const bottom = v[2] * (1 - fx) + v[3] * fx;
    return top * (1 - fy) + bottom * fy;
  }

  /** Bilinearly interpolated elevation in metres; fetches tiles as needed. Rejects if a tile fails. */
  async getElevation(lat: number, lon: number, z: number): Promise<number> {
    const fast = this.sample(lat, lon, z);
    if (fast !== null) return fast;
    const { px } = this.neighbourhood(lat, lon, z);
    const unique = new Map(px.map((p) => [`${p.tx}/${p.ty}`, p]));
    await Promise.all([...unique.values()].map((p) => this.loadTile(z, p.tx, p.ty)));
    const v = this.sample(lat, lon, z);
    if (v === null) throw new Error('Elevation tile evicted while sampling');
    return v;
  }

  get size(): number {
    return this.cache.size;
  }
}
