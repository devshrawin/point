import { BuildingStore, firstBuildingHit } from './buildings';
import { curvatureDrop, destination, toRad, type LatLon } from './math';
import { GROUND_ZOOM, type Terrain } from './terrain';

export type Method = 'terrain' | 'building' | 'none' | 'manual';

export interface RayInput {
  lat: number;
  lon: number;
  /** Eye height above local ground (m). Ground comes from the DEM, not GPS altitude. */
  eyeHeight: number;
  bearing: number;
  pitch: number;
  maxDist?: number;
  accuracyDeg?: number;
  /** Horizontal GPS accuracy (m). Lets a fix that landed just outside the observer's own building ignore that building. */
  gpsAccuracyM?: number;
  useBuildings?: boolean;
}

export interface Uncertainty {
  nearDist: number;
  farDist: number;
  /** True if some perturbed ray never hit (far side is open-ended). */
  farOpen: boolean;
  leftBearing: number;
  rightBearing: number;
  leftDist: number;
  rightDist: number;
}

export interface TargetEstimate {
  method: Method;
  distance: number;
  lat: number;
  lon: number;
  elevation: number;
  buildingName?: string;
  uncertainty: Uncertainty | null;
  /** The input this estimate was computed from (lets callers detect staleness). */
  input: RayInput;
}

export interface RaycastDeps {
  terrain: Terrain;
  buildings?: BuildingStore;
  /** Called for non-fatal problems (e.g. Overpass down). */
  onWarning?: (msg: string) => void;
  /** Aborts tile fetches of a stale estimate (the user turned away). */
  signal?: AbortSignal;
}

const BUILDING_RANGE = 2000;
const MIN_EYE_HEIGHT = 0.5;
/** A slow Overpass must not hold back the terrain answer; the load keeps running and fills the cache. */
export const BUILDING_LOAD_TIMEOUT_MS = 6000;

export const zoomForDistance = (d: number): number => (d < 2000 ? 14 : d < 10000 ? 13 : 12);

/** Side rays (uncertainty cone) use a coarser DEM beyond SIDE_COARSE_FROM: they only bound the band. */
const SIDE_COARSE_FROM = 10_000;
const SIDE_MAX_ZOOM = 11;
/** Side rays stop at this multiple of the main hit distance. */
const SIDE_RANGE_FACTOR = 1.5;
const sideZoomForDistance = (d: number): number => (d < SIDE_COARSE_FROM ? zoomForDistance(d) : Math.min(zoomForDistance(d), SIDE_MAX_ZOOM));

/** Step size grows with distance: 10 m near, up to 150 m far. */
export const stepForDistance = (d: number): number => Math.min(150, Math.max(10, d * 0.03));

/** `priority` = distance from the observer: nearer tiles load first. */
async function elevationAt(terrain: Terrain, p: LatLon, z: number, priority = 0, signal?: AbortSignal): Promise<number> {
  const v = terrain.sample(p.lat, p.lon, z);
  return v ?? terrain.getElevation(p.lat, p.lon, z, { priority, signal });
}

interface Ray {
  origin: LatLon;
  eyeAbs: number;
  bearing: number;
  pitch: number;
}

const rayHeight = (r: Ray, d: number): number => r.eyeAbs + d * Math.tan(toRad(r.pitch)) - curvatureDrop(d);

const MIN_STEP = 5;
const SKY_HEIGHT = 9000;
const SKY_MARGIN = 500;

/** Metres per DEM pixel at the zoom used for distance d (never step coarser than the data). */
const pixelSize = (d: number, lat: number, zoomFor: ZoomFor): number =>
  (156543.03 * Math.cos(toRad(lat))) / 2 ** zoomFor(d);

type ZoomFor = (d: number) => number;

async function marchTerrain(
  terrain: Terrain,
  r: Ray,
  maxDist: number,
  zoomFor: ZoomFor = zoomForDistance,
  signal?: AbortSignal,
): Promise<{ distance: number; elevation: number } | null> {
  let prev = 0;
  let d = stepForDistance(0);
  let maxGround = -Infinity;
  const tan45 = Math.tan(Math.PI / 4);
  for (;;) {
    d = Math.min(d, maxDist);
    const p = destination(r.origin, r.bearing, d);
    const ground = await elevationAt(terrain, p, zoomFor(d), d, signal);
    if (ground > maxGround) maxGround = ground;
    const h = rayHeight(r, d);
    if (h <= ground) {
      // Bisect between prev (above ground) and d (below ground).
      let lo = prev;
      let hi = d;
      let hiGround = ground;
      for (let i = 0; i < 14; i++) {
        const mid = (lo + hi) / 2;
        const g = await elevationAt(terrain, destination(r.origin, r.bearing, mid), zoomFor(mid), mid, signal);
        if (rayHeight(r, mid) <= g) {
          hi = mid;
          hiGround = g;
        } else lo = mid;
      }
      // Bilinear sampling smooths steep edges low; the ray is at the true intersection height.
      return { distance: hi, elevation: Math.max(hiGround, rayHeight(r, hi)) };
    }
    if (d >= maxDist) return null;
    // Looking up and already above every peak (and the tallest possible terrain): sky.
    if (r.pitch >= 0 && h > Math.max(SKY_HEIGHT, maxGround + SKY_MARGIN)) return null;
    prev = d;
    // Clearance-limited step: a 45° slope cannot close the gap faster than 1:1; never coarser
    // than the DEM resolution or the distance schedule, so thin ridges are not stepped over.
    const cap = Math.max(MIN_STEP, Math.min(stepForDistance(d), pixelSize(d, r.origin.lat, zoomFor)));
    d += Math.min(cap, Math.max(MIN_STEP, (h - ground) / tan45));
  }
}

/**
 * Where does the line of sight meet the world? Terrain via DEM ray-march, optionally
 * preempted by a building within BUILDING_RANGE. Also runs perturbed rays (bearing ± accuracy,
 * pitch ± 0.5°) to bound the distance and angular uncertainty.
 */
export async function estimateTarget(rawInput: RayInput, deps: RaycastDeps): Promise<TargetEstimate> {
  const { terrain } = deps;
  const noHit = (elevation: number): TargetEstimate => ({
    method: 'none', distance: 0, lat: rawInput.lat, lon: rawInput.lon, elevation, uncertainty: null, input: rawInput,
  });
  // Garbage in (sensor glitch) must not turn into NaN tile fetches or a spurious distance.
  if (![rawInput.lat, rawInput.lon, rawInput.bearing, rawInput.pitch, rawInput.eyeHeight].every(Number.isFinite) || Math.abs(rawInput.lat) > 90) {
    return noHit(0);
  }
  // Pitch is physically within ±90°; the eye is never below the ground we stand on (a negative height
  // would start the ray inside the terrain and report a hit at distance ~0).
  const input: RayInput = { ...rawInput, pitch: Math.max(-90, Math.min(90, rawInput.pitch)), eyeHeight: Math.max(MIN_EYE_HEIGHT, rawInput.eyeHeight) };
  const maxDist = input.maxDist ?? 50_000;
  const acc = input.accuracyDeg ?? 15;
  const origin: LatLon = { lat: input.lat, lon: input.lon };
  // Same datum as the height estimate (Terrain.groundAt), so GPS-altitude - ground + ground = GPS altitude.
  const ground0 = await terrain.groundAt(origin.lat, origin.lon, { priority: -1, signal: deps.signal });
  const eyeAbs = ground0 + input.eyeHeight;
  const base: Ray = { origin, eyeAbs, bearing: input.bearing, pitch: input.pitch };

  const main = await marchTerrain(terrain, base, maxDist, zoomForDistance, deps.signal);
  let result: TargetEstimate = {
    method: 'none',
    distance: 0,
    lat: input.lat,
    lon: input.lon,
    elevation: ground0,
    uncertainty: null,
    input: rawInput,
  };

  let distance = main?.distance ?? Infinity;
  let elevation = main?.elevation ?? 0;
  let method: Method = main ? 'terrain' : 'none';
  let buildingName: string | undefined;

  if (input.useBuildings && deps.buildings) {
    const range = Math.min(distance, BUILDING_RANGE);
    try {
      const list = await withTimeout(deps.buildings.load(origin, input.bearing, range), BUILDING_LOAD_TIMEOUT_MS, 'Building lookup timed out');
      const hit = firstBuildingHit(list, origin, input.bearing, range, (d) => {
        const g = terrain.sample(...latLonArgs(destination(origin, input.bearing, d)), GROUND_ZOOM) ?? ground0;
        return rayHeight(base, d) - g;
      }, { accuracyM: input.gpsAccuracyM, eyeHeight: input.eyeHeight });
      if (hit && hit.distance < distance) {
        distance = hit.distance;
        method = 'building';
        buildingName = hit.building.name;
        const g = terrain.sample(...latLonArgs(destination(origin, input.bearing, distance)), GROUND_ZOOM) ?? ground0;
        elevation = g + hit.heightAboveGround;
      }
    } catch (e) {
      deps.onWarning?.(`Buildings unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (method === 'none') return result;

  const pos = destination(origin, input.bearing, distance);
  result = { method, distance, lat: pos.lat, lon: pos.lon, elevation, buildingName, uncertainty: null, input: rawInput };
  result.uncertainty =
    method === 'building'
      ? buildingUncertainty(base, acc, distance)
      : await uncertainty(terrain, base, maxDist, acc, distance, deps.onWarning, deps.signal);
  return result;
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(msg)), ms)));
  p.catch(() => undefined); // a late rejection after the timeout is already reported
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

const latLonArgs = (p: LatLon): [number, number] => [p.lat, p.lon];

const bearingsOf = (base: Ray, acc: number): [number, number] => [
  (((base.bearing - acc) % 360) + 360) % 360,
  (base.bearing + acc) % 360,
];

/** Building hits are bounded by a simple ±10 % distance band (the footprint is the real limit). */
function buildingUncertainty(base: Ray, acc: number, dist: number): Uncertainty {
  const [leftBearing, rightBearing] = bearingsOf(base, acc);
  return {
    nearDist: dist * 0.9,
    farDist: dist * 1.1,
    farOpen: false,
    leftBearing,
    rightBearing,
    leftDist: dist,
    rightDist: dist,
  };
}

async function uncertainty(
  terrain: Terrain,
  base: Ray,
  maxDist: number,
  acc: number,
  mainDist: number,
  onWarning?: (msg: string) => void,
  signal?: AbortSignal,
): Promise<Uncertainty> {
  const [leftBearing, rightBearing] = bearingsOf(base, acc);
  // Side rays only need to bracket the main hit: stop at 1.5x its distance (never past maxDist).
  const sideMax = Math.min(maxDist, mainDist * SIDE_RANGE_FACTOR);
  const side = (r: Ray): Promise<{ distance: number; elevation: number } | null> =>
    marchTerrain(terrain, r, sideMax, sideZoomForDistance, signal);
  const settled = await Promise.allSettled([
    side({ ...base, pitch: Math.max(-90, base.pitch - 0.5) }),
    side({ ...base, pitch: Math.min(90, base.pitch + 0.5) }),
    side({ ...base, bearing: leftBearing }),
    side({ ...base, bearing: rightBearing }),
  ]);
  // A failed side ray (e.g. a tile did not load) is treated as open-ended: the main hit stands.
  const results = settled.map((s) => (s.status === 'fulfilled' ? s.value : null));
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) onWarning?.('Uncertainty band incomplete: some terrain tiles failed to load');
  const [, , left, right] = results;
  const hits = results.map((h) => h?.distance ?? Infinity);
  const farOpen = hits.some((h) => !Number.isFinite(h));
  const finite = [mainDist, ...hits.filter(Number.isFinite)];
  return {
    nearDist: Math.min(...finite),
    farDist: farOpen ? maxDist : Math.max(...finite),
    farOpen,
    leftBearing,
    rightBearing,
    leftDist: left?.distance ?? (settled[2].status === 'rejected' ? mainDist : maxDist),
    rightDist: right?.distance ?? (settled[3].status === 'rejected' ? mainDist : maxDist),
  };
}
