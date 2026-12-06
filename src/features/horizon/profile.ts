/** 360 degree terrain horizon from a point: max elevation angle per azimuth (ray marching on the DEM). */
import { curvatureDrop, toDeg } from '../../geo/math';
import { pixelSizeM, tilesForRadius, type Terrain, type TileRef } from '../../geo/terrain';

/** Synchronous elevation (m) at lat/lon, or null when unknown. `zoom` is the Terrarium zoom for the distance. */
export type ElevationSampler = (lat: number, lon: number, zoom: number) => number | null;

export interface HorizonProfile {
  lat: number;
  lon: number;
  /** Absolute eye elevation, m ASL. */
  eyeElev: number;
  azStepDeg: number;
  /** Number of azimuth samples = round(360 / azStepDeg). Index i is azimuth i * azStepDeg. */
  count: number;
  /** Horizon elevation angle (deg, negative = below the astronomical horizon) per azimuth. */
  angles: Float32Array;
  /** Distance (m) to the horizon-defining terrain point per azimuth. */
  dists: Float32Array;
  maxDist: number;
  /** Fraction of samples that had no elevation data (0..1). */
  missing: number;
}

export interface ComputeHorizonOptions {
  lat: number;
  lon: number;
  /** Absolute eye elevation, m ASL (ground + eye height). */
  eyeElev: number;
  /** Terrain whose tiles are prefetched (concurrently) before a synchronous march. Its cache should hold >= 200 tiles. */
  terrain?: Terrain;
  /** Synchronous sampler (used instead of `terrain`, e.g. tests or already-loaded data). */
  sampler?: ElevationSampler;
  /** Identifies the elevation source in the cache key (default: identity of `terrain` / `sampler`). */
  sourceId?: string;
  azStepDeg?: number;
  maxDist?: number;
  /** Called with 0..1: tile loading is 0..0.9, the march 0.9..1. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** Azimuths per batch before yielding to the event loop (default 45). */
  batch?: number;
  /** Tile fetch concurrency (default 6). */
  concurrency?: number;
  /** Bypass the in-memory cache. */
  noCache?: boolean;
}

export const NEAR_STEP = 30;
export const FAR_STEP = 300;
/** Max march step in DEM pixels at the zoom in use. */
export const MAX_STEP_PIXELS = 3;
/** Profiles with a larger missing-data fraction are not cached. */
export const MAX_CACHED_MISSING = 0.02;

/** Marching step (m) at distance d: 30 m near, growing to 300 m. */
export function stepAt(d: number): number {
  return Math.min(FAR_STEP, NEAR_STEP + d * 0.02);
}

/** Terrarium zoom by distance: 13 below 5 km, 12 below 20 km, else 11. */
export function zoomForDistance(d: number): number {
  return d < 5000 ? 13 : d < 20000 ? 12 : 11;
}

/** Step (m) at distance d for latitude lat: stepAt capped at MAX_STEP_PIXELS DEM pixels. */
export function marchStep(d: number, lat: number): number {
  return Math.max(1, Math.min(stepAt(d), MAX_STEP_PIXELS * pixelSizeM(lat, zoomForDistance(d))));
}

/** Tiles needed to march from a point to maxDist: z13 < 5 km, z12 < 20 km, z11 beyond. */
export function horizonTiles(lat: number, lon: number, maxDist = 60000): TileRef[] {
  const rings: [number, number, number][] = [
    [13, 0, Math.min(5000, maxDist)],
    [12, 5000, Math.min(20000, maxDist)],
    [11, 20000, maxDist],
  ];
  const out: TileRef[] = [];
  for (const [z, a, b] of rings) if (b > a) out.push(...tilesForRadius(lat, lon, z, a, b));
  return out;
}

/** Sampler backed by geo/terrain: only already-loaded tiles (invalid / unloaded tiles become null). */
export function terrainSampler(terrain: Terrain): ElevationSampler {
  return (lat, lon, zoom) => terrain.sample(lat, lon, zoom);
}

const cache = new Map<string, HorizonProfile>();
const CACHE_MAX = 6;
const ids = new WeakMap<object, number>();
let idSeq = 0;
function idOf(o: object): number {
  let v = ids.get(o);
  if (v === undefined) ids.set(o, (v = ++idSeq));
  return v;
}

export function horizonCacheKey(lat: number, lon: number, eyeElev: number, azStep: number, maxDist: number, source = ''): string {
  return `${source}|${lat.toFixed(3)},${lon.toFixed(3)},${Math.round(eyeElev)},${azStep},${maxDist}`;
}

export function clearHorizonCache(): void {
  cache.clear();
}

function abortError(): Error {
  return typeof DOMException !== 'undefined' ? new DOMException('Horizon computation aborted', 'AbortError') : Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

const yieldToLoop = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export async function computeHorizon(opts: ComputeHorizonOptions): Promise<HorizonProfile> {
  const { terrain } = opts;
  const sampler = opts.sampler ?? (terrain ? terrainSampler(terrain) : null);
  if (!sampler) throw new Error('computeHorizon needs a terrain or a sampler');
  const azStep = opts.azStepDeg ?? 1;
  const maxDist = opts.maxDist ?? 60000;
  const source = opts.sourceId ?? `${idOf((terrain ?? opts.sampler) as object)}`;
  const key = horizonCacheKey(opts.lat, opts.lon, opts.eyeElev, azStep, maxDist, source);
  if (!opts.noCache) {
    const hit = cache.get(key);
    if (hit) {
      opts.onProgress?.(1);
      return hit;
    }
  }
  const signal = opts.signal;
  if (signal?.aborted) throw abortError();

  // 1. Prefetch every tile the rays will touch (bounded concurrency), then march synchronously.
  if (terrain) {
    const tiles = horizonTiles(opts.lat, opts.lon, maxDist).filter((t) => !terrain.hasTile(t));
    if (tiles.length) {
      await terrain.prefetchTiles(tiles, {
        signal,
        concurrency: opts.concurrency,
        onProgress: (d, n) => opts.onProgress?.((d / n) * 0.9),
      });
    }
    opts.onProgress?.(0.9);
  }

  const count = Math.max(1, Math.round(360 / azStep));
  const angles = new Float32Array(count);
  const dists = new Float32Array(count);
  const batch = opts.batch ?? 45;
  const eye = opts.eyeElev;
  const R = 6371008.8;
  const phi = (opts.lat * Math.PI) / 180;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);

  // Distances are azimuth independent: precompute them with sin/cos of the angular distance and the earth-curvature drop.
  const dd: number[] = [];
  for (let d = NEAR_STEP; d <= maxDist; d += marchStep(d, opts.lat)) dd.push(d);
  const n = dd.length;
  const sinD = new Float64Array(n);
  const cosD = new Float64Array(n);
  const drop = new Float64Array(n);
  const zoom = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const a = dd[k]! / R;
    sinD[k] = Math.sin(a);
    cosD[k] = Math.cos(a);
    drop[k] = curvatureDrop(dd[k]!);
    zoom[k] = zoomForDistance(dd[k]!);
  }

  let missingN = 0;
  const RAD = 180 / Math.PI;
  for (let i = 0; i < count; i++) {
    if (signal?.aborted) throw abortError();
    const azR = (((i * 360) / count) * Math.PI) / 180;
    const cosAz = Math.cos(azR);
    const sinAz = Math.sin(azR);
    let best = -90;
    let bestD = 0;
    for (let k = 0; k < n; k++) {
      // Great-circle position at distance dd[k] along the azimuth.
      const sd = sinD[k]!;
      const cd = cosD[k]!;
      const sinP2 = sinPhi * cd + cosPhi * sd * cosAz;
      const p2 = Math.asin(sinP2 > 1 ? 1 : sinP2 < -1 ? -1 : sinP2);
      const dl = Math.atan2(sinAz * sd * cosPhi, cd - sinPhi * sinP2);
      const lon = ((opts.lon + dl * RAD + 540) % 360) - 180;
      const h = sampler(p2 * RAD, lon, zoom[k]!);
      if (h === null || Number.isNaN(h)) {
        missingN++;
      } else {
        const d = dd[k]!;
        const ang = toDeg(Math.atan2(h - eye - drop[k]!, d));
        if (ang > best) {
          best = ang;
          bestD = d;
        }
      }
    }
    if (bestD === 0) {
      // No data at all along this ray: fall back to the geometric dip at maxDist.
      best = toDeg(Math.atan2(-eye - curvatureDrop(maxDist), maxDist));
      bestD = maxDist;
    }
    angles[i] = best;
    dists[i] = bestD;
    if ((i + 1) % batch === 0 || i === count - 1) {
      opts.onProgress?.(terrain ? 0.9 + 0.1 * ((i + 1) / count) : (i + 1) / count);
      if (i < count - 1) await yieldToLoop();
    }
  }
  const total = n * count;
  const result: HorizonProfile = {
    lat: opts.lat,
    lon: opts.lon,
    eyeElev: opts.eyeElev,
    azStepDeg: 360 / count,
    count,
    angles,
    dists,
    maxDist,
    missing: total ? missingN / total : 0,
  };
  if (signal?.aborted) throw abortError();
  if (!opts.noCache && result.missing <= MAX_CACHED_MISSING) {
    cache.set(key, result);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  }
  return result;
}
