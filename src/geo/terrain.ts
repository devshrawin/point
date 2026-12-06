export const TILE_SIZE = 256;
const MAX_LAT = 85.0511287798;
const FAILURE_COOLDOWN_MS = 20_000;
export const FETCH_TIMEOUT_MS = 10_000;
export const MIN_ELEVATION = -11000;
export const MAX_ELEVATION = 9000;

/** fetch() that aborts after `ms` (AbortSignal.timeout, or AbortController fallback for older Safari). */
export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = FETCH_TIMEOUT_MS): Promise<Response> {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Returns TILE_SIZE*TILE_SIZE elevations in metres, row-major. */
export type TileFetcher = (z: number, x: number, y: number) => Promise<Float32Array>;

/**
 * Terrarium: elevation = (R*256 + G + B/256) - 32768.
 * Values outside [MIN_ELEVATION, MAX_ELEVATION] (e.g. canvas readback noise) become NaN = invalid.
 */
export function decodeTerrarium(rgba: ArrayLike<number>): Float32Array {
  const out = new Float32Array(TILE_SIZE * TILE_SIZE);
  for (let i = 0; i < out.length; i++) {
    const v = rgba[i * 4] * 256 + rgba[i * 4 + 1] + rgba[i * 4 + 2] / 256 - 32768;
    out[i] = v >= MIN_ELEVATION && v <= MAX_ELEVATION ? v : NaN;
  }
  return out;
}

export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

export const fetchTerrariumTile: TileFetcher = async (z, x, y) => {
  const res = await fetchWithTimeout(
    TERRARIUM_URL.replace('{z}', `${z}`).replace('{x}', `${x}`).replace('{y}', `${y}`),
  );
  if (!res.ok) throw new Error(`Elevation tile ${z}/${x}/${y}: HTTP ${res.status}`);
  const blob = await res.blob();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  } catch {
    bitmap = await createImageBitmap(blob); // options unsupported
  }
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
    const hit = this.cached(z, x, y);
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

  /**
   * Looks up an elevation. `ready` is false if a needed tile is not cached; `value` is null if
   * all four neighbouring samples are invalid (NaN).
   */
  private lookup(lat: number, lon: number, z: number): { ready: boolean; value: number | null } {
    const { fx, fy, px } = this.neighbourhood(lat, lon, z);
    const v: number[] = [];
    for (const p of px) {
      const t = this.cached(z, p.tx, p.ty);
      if (!t) return { ready: false, value: null };
      v.push(t[p.py * TILE_SIZE + p.px]);
    }
    const w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
    let sum = 0;
    let wsum = 0;
    for (let i = 0; i < 4; i++) {
      if (Number.isNaN(v[i])) continue; // invalid sample: renormalise over valid neighbours
      sum += v[i] * w[i];
      wsum += w[i];
    }
    if (wsum <= 1e-9) {
      const valid = v.filter((x) => !Number.isNaN(x));
      return { ready: true, value: valid.length ? valid[0] : null };
    }
    return { ready: true, value: sum / wsum };
  }

  /** Elevation if all needed tiles are already cached (and valid), else null. */
  sample(lat: number, lon: number, z: number): number | null {
    return this.lookup(lat, lon, z).value;
  }

  /** Bilinearly interpolated elevation in metres; fetches tiles as needed. Rejects if a tile fails. */
  async getElevation(lat: number, lon: number, z: number): Promise<number> {
    const fast = this.lookup(lat, lon, z);
    if (fast.value !== null) return fast.value;
    if (!fast.ready) {
      const { px } = this.neighbourhood(lat, lon, z);
      const unique = new Map(px.map((p) => [`${p.tx}/${p.ty}`, p]));
      await Promise.all([...unique.values()].map((p) => this.loadTile(z, p.tx, p.ty)));
    }
    const r = this.lookup(lat, lon, z);
    if (!r.ready) throw new Error('Elevation tile evicted while sampling');
    if (r.value === null) throw new Error('Elevation data invalid at this location');
    return r.value;
  }

  get size(): number {
    return this.cache.size;
  }
}
