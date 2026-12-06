import { BuildingStore, firstBuildingHit } from './buildings';
import { curvatureDrop, destination, toRad, type LatLon } from './math';
import type { Terrain } from './terrain';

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
}

export interface RaycastDeps {
  terrain: Terrain;
  buildings?: BuildingStore;
  /** Called for non-fatal problems (e.g. Overpass down). */
  onWarning?: (msg: string) => void;
}

const BUILDING_RANGE = 2000;
const GROUND_ZOOM = 14;

export const zoomForDistance = (d: number): number => (d < 2000 ? 14 : d < 10000 ? 13 : 12);

/** Step size grows with distance: 10 m near, up to 150 m far. */
export const stepForDistance = (d: number): number => Math.min(150, Math.max(10, d * 0.03));

async function elevationAt(terrain: Terrain, p: LatLon, z: number): Promise<number> {
  const v = terrain.sample(p.lat, p.lon, z);
  return v ?? terrain.getElevation(p.lat, p.lon, z);
}

interface Ray {
  origin: LatLon;
  eyeAbs: number;
  bearing: number;
  pitch: number;
}

const rayHeight = (r: Ray, d: number): number => r.eyeAbs + d * Math.tan(toRad(r.pitch)) - curvatureDrop(d);

async function marchTerrain(
  terrain: Terrain,
  r: Ray,
  maxDist: number,
): Promise<{ distance: number; elevation: number } | null> {
  let prev = 0;
  let d = stepForDistance(0);
  for (;;) {
    d = Math.min(d, maxDist);
    const p = destination(r.origin, r.bearing, d);
    const ground = await elevationAt(terrain, p, zoomForDistance(d));
    if (rayHeight(r, d) <= ground) {
      // Bisect between prev (above ground) and d (below ground).
      let lo = prev;
      let hi = d;
      let hiGround = ground;
      for (let i = 0; i < 14; i++) {
        const mid = (lo + hi) / 2;
        const g = await elevationAt(terrain, destination(r.origin, r.bearing, mid), zoomForDistance(mid));
        if (rayHeight(r, mid) <= g) {
          hi = mid;
          hiGround = g;
        } else lo = mid;
      }
      // Bilinear sampling smooths steep edges low; the ray is at the true intersection height.
      return { distance: hi, elevation: Math.max(hiGround, rayHeight(r, hi)) };
    }
    if (d >= maxDist) return null;
    prev = d;
    d += stepForDistance(d);
  }
}

/**
 * Where does the line of sight meet the world? Terrain via DEM ray-march, optionally
 * preempted by a building within BUILDING_RANGE. Also runs perturbed rays (bearing ± accuracy,
 * pitch ± 0.5°) to bound the distance and angular uncertainty.
 */
export async function estimateTarget(input: RayInput, deps: RaycastDeps): Promise<TargetEstimate> {
  const { terrain } = deps;
  const maxDist = input.maxDist ?? 50_000;
  const acc = input.accuracyDeg ?? 15;
  const origin: LatLon = { lat: input.lat, lon: input.lon };
  const ground0 = await elevationAt(terrain, origin, GROUND_ZOOM);
  const eyeAbs = ground0 + input.eyeHeight;
  const base: Ray = { origin, eyeAbs, bearing: input.bearing, pitch: input.pitch };

  const main = await marchTerrain(terrain, base, maxDist);
  let result: TargetEstimate = {
    method: 'none',
    distance: 0,
    lat: input.lat,
    lon: input.lon,
    elevation: ground0,
    uncertainty: null,
  };

  let distance = main?.distance ?? Infinity;
  let elevation = main?.elevation ?? 0;
  let method: Method = main ? 'terrain' : 'none';
  let buildingName: string | undefined;

  if (input.useBuildings && deps.buildings) {
    const range = Math.min(distance, BUILDING_RANGE);
    try {
      const list = await deps.buildings.load(origin, input.bearing, range);
      const hit = firstBuildingHit(list, origin, input.bearing, range, (d) => {
        const g = terrain.sample(...latLonArgs(destination(origin, input.bearing, d)), GROUND_ZOOM) ?? ground0;
        return rayHeight(base, d) - g;
      });
      if (hit && hit.distance < distance) {
        distance = hit.distance;
        method = 'building';
        buildingName = hit.building.name;
        elevation =
          terrain.sample(...latLonArgs(destination(origin, input.bearing, distance)), GROUND_ZOOM) ?? ground0;
      }
    } catch (e) {
      deps.onWarning?.(`Buildings unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (method === 'none') return result;

  const pos = destination(origin, input.bearing, distance);
  result = { method, distance, lat: pos.lat, lon: pos.lon, elevation, buildingName, uncertainty: null };
  result.uncertainty = await uncertainty(terrain, base, maxDist, acc, distance);
  return result;
}

const latLonArgs = (p: LatLon): [number, number] => [p.lat, p.lon];

async function uncertainty(
  terrain: Terrain,
  base: Ray,
  maxDist: number,
  acc: number,
  mainDist: number,
): Promise<Uncertainty> {
  const leftBearing = (((base.bearing - acc) % 360) + 360) % 360;
  const rightBearing = (base.bearing + acc) % 360;
  const [lo, hi, left, right] = await Promise.all([
    marchTerrain(terrain, { ...base, pitch: base.pitch - 0.5 }, maxDist),
    marchTerrain(terrain, { ...base, pitch: base.pitch + 0.5 }, maxDist),
    marchTerrain(terrain, { ...base, bearing: leftBearing }, maxDist),
    marchTerrain(terrain, { ...base, bearing: rightBearing }, maxDist),
  ]);
  const hits = [lo, hi, left, right].map((h) => h?.distance ?? Infinity);
  const farOpen = hits.some((h) => !Number.isFinite(h));
  const finite = [mainDist, ...hits.filter(Number.isFinite)];
  return {
    nearDist: Math.min(...finite),
    farDist: farOpen ? maxDist : Math.max(...finite),
    farOpen,
    leftBearing,
    rightBearing,
    leftDist: left?.distance ?? maxDist,
    rightDist: right?.distance ?? maxDist,
  };
}
