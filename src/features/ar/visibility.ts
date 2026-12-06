import { curvatureDrop, destination, bearingTo, haversine } from '../../geo/math';

export interface EyePoint {
  lat: number;
  lon: number;
  elev: number;
}
export interface TopPoint {
  lat: number;
  lon: number;
  /** Elevation of the top of the object (m ASL). */
  elev: number;
}
/** Terrain elevation callback; null/NaN means unknown (treated as clear). */
export type TerrainSampler = (lat: number, lon: number) => number | null | Promise<number | null>;

export interface LosOptions {
  maxSamples?: number;
  /** Fraction of the path near the target ignored (the POI's own hill). Default 0.03. */
  endGuard?: number;
  /** Required clearance in metres. Default 0. */
  clearance?: number;
}

export interface LosResult {
  visible: boolean;
  /** Smallest ray-above-terrain margin (m); negative when blocked. */
  minClearance: number;
}

/** Line of sight from eye to target top, with curvature/refraction drop. */
export async function lineOfSight(
  eye: EyePoint,
  target: TopPoint,
  terrainAt: TerrainSampler,
  opts: LosOptions = {},
): Promise<LosResult> {
  const D = haversine(eye, target);
  if (D < 50) return { visible: true, minClearance: Infinity };
  const n = Math.max(2, Math.min(64, Math.floor(opts.maxSamples ?? 48)));
  const guard = opts.endGuard ?? 0.03;
  const need = opts.clearance ?? 0;
  const brg = bearingTo(eye, target);
  const apparentTop = target.elev - curvatureDrop(D);
  let min = Infinity;
  for (let i = 1; i <= n; i++) {
    const t = (i / (n + 1)) * (1 - guard);
    const d = t * D;
    const pt = destination(eye, brg, d);
    const g = await terrainAt(pt.lat, pt.lon);
    if (g === null || g === undefined || Number.isNaN(g)) continue;
    const rayH = eye.elev + (apparentTop - eye.elev) * (d / D);
    const terr = g - curvatureDrop(d);
    min = Math.min(min, rayH - terr);
  }
  return { visible: min >= need, minClearance: min };
}

export interface VisibilityCandidate extends TopPoint {
  id: string;
  /** Higher is checked first. */
  priority?: number;
}

/**
 * Check only the top `maxCandidates` (by priority) and return a map id -> visible.
 * Candidates beyond the cap are absent from the map (callers should treat as unknown/visible).
 */
export async function checkVisibility(
  eye: EyePoint,
  candidates: VisibilityCandidate[],
  terrainAt: TerrainSampler,
  opts: LosOptions & { maxCandidates?: number } = {},
): Promise<Map<string, LosResult>> {
  const top = [...candidates].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)).slice(0, opts.maxCandidates ?? 40);
  const out = new Map<string, LosResult>();
  for (const c of top) out.set(c.id, await lineOfSight(eye, c, terrainAt, opts));
  return out;
}
