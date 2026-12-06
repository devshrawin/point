/** 360 degree terrain horizon from a point: max elevation angle per azimuth (ray marching on the DEM). */
import { curvatureDrop, toDeg } from '../../geo/math';
import { Terrain } from '../../geo/terrain';

/** Elevation (m) at lat/lon, or null when unknown. `zoom` is the suggested Terrarium zoom for the distance. */
export type ElevationSampler = (lat: number, lon: number, zoom: number) => Promise<number | null>;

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
  sampler: ElevationSampler;
  azStepDeg?: number;
  maxDist?: number;
  /** Called with 0..1 after each batch of azimuths. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** Azimuths per batch before yielding to the event loop (default 12). */
  batch?: number;
  /** Bypass the in-memory cache. */
  noCache?: boolean;
}

export const NEAR_STEP = 30;
export const FAR_STEP = 300;

/** Marching step (m) at distance d: 30 m near, growing to 300 m. */
export function stepAt(d: number): number {
  return Math.min(FAR_STEP, NEAR_STEP + d * 0.02);
}

/** Terrarium zoom by distance: 13 below 5 km, 12 below 20 km, else 11. */
export function zoomForDistance(d: number): number {
  return d < 5000 ? 13 : d < 20000 ? 12 : 11;
}

/** Sampler backed by geo/terrain (invalid / failed tiles become null). */
export function terrainSampler(terrain: Terrain): ElevationSampler {
  return async (lat, lon, zoom) => {
    const s = terrain.sample(lat, lon, zoom);
    if (s !== null) return s;
    try {
      return await terrain.getElevation(lat, lon, zoom);
    } catch {
      return null;
    }
  };
}

const cache = new Map<string, HorizonProfile>();
const CACHE_MAX = 6;

export function horizonCacheKey(lat: number, lon: number, eyeElev: number, azStep: number, maxDist: number): string {
  return `${lat.toFixed(3)},${lon.toFixed(3)},${Math.round(eyeElev / 10) * 10},${azStep},${maxDist}`;
}

export function clearHorizonCache(): void {
  cache.clear();
}

function abortError(): Error {
  return typeof DOMException !== 'undefined' ? new DOMException('Horizon computation aborted', 'AbortError') : Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

const yieldToLoop = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export async function computeHorizon(opts: ComputeHorizonOptions): Promise<HorizonProfile> {
  const azStep = opts.azStepDeg ?? 1;
  const maxDist = opts.maxDist ?? 60000;
  const key = horizonCacheKey(opts.lat, opts.lon, opts.eyeElev, azStep, maxDist);
  if (!opts.noCache) {
    const hit = cache.get(key);
    if (hit) {
      opts.onProgress?.(1);
      return hit;
    }
  }
  const count = Math.max(1, Math.round(360 / azStep));
  const angles = new Float32Array(count);
  const dists = new Float32Array(count);
  const batch = opts.batch ?? 12;
  const cosLat = Math.max(1e-6, Math.cos((opts.lat * Math.PI) / 180));
  const mPerDegLat = 111194.9;
  let total = 0;
  let missingN = 0;
  const eye = opts.eyeElev;

  for (let i = 0; i < count; i++) {
    if (opts.signal?.aborted) throw abortError();
    const az = (i * 360) / count;
    const azR = (az * Math.PI) / 180;
    // Local tangent plane step: accurate enough for a 60 km ray (re-derived exactly at the end).
    const dLat = Math.cos(azR) / mPerDegLat;
    const dLon = Math.sin(azR) / (mPerDegLat * cosLat);
    let best = -90;
    let bestD = 0;
    let d = NEAR_STEP;
    while (d <= maxDist) {
      total++;
      const h = await opts.sampler(opts.lat + dLat * d, opts.lon + dLon * d, zoomForDistance(d));
      if (h === null || Number.isNaN(h)) {
        missingN++;
      } else {
        const ang = toDeg(Math.atan2(h - eye - curvatureDrop(d), d));
        if (ang > best) {
          best = ang;
          bestD = d;
        }
      }
      d += stepAt(d);
    }
    if (bestD === 0) {
      // No data at all along this ray: fall back to the geometric dip at maxDist.
      best = toDeg(Math.atan2(-eye - curvatureDrop(maxDist), maxDist));
      bestD = maxDist;
    }
    angles[i] = best;
    dists[i] = bestD;
    if ((i + 1) % batch === 0 || i === count - 1) {
      opts.onProgress?.((i + 1) / count);
      if (i < count - 1) await yieldToLoop();
    }
  }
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
  if (opts.signal?.aborted) throw abortError();
  if (!opts.noCache) {
    cache.set(key, result);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  }
  return result;
}
