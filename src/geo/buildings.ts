import { destination, toRad, type LatLon, EARTH_RADIUS } from './math';

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const CELL_DEG = 0.01; // ~1.1 km; cache granularity
const FAILURE_COOLDOWN_MS = 30_000;

export interface Building {
  id: number;
  /** Footprint ring as lat/lon. */
  ring: LatLon[];
  height: number;
  name?: string;
}

export interface OverpassWay {
  type: string;
  id: number;
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
}
export interface OverpassResponse {
  elements: OverpassWay[];
}
export type OverpassFetcher = (query: string) => Promise<OverpassResponse>;

export const fetchOverpass: OverpassFetcher = async (query) => {
  const res = await fetch(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(query),
  });
  if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
  return (await res.json()) as OverpassResponse;
};

export function buildingHeight(tags: Record<string, string> = {}): number {
  const h = parseFloat(tags['height'] ?? '');
  if (Number.isFinite(h) && h > 0) return h;
  const levels = parseFloat(tags['building:levels'] ?? '');
  if (Number.isFinite(levels) && levels > 0) return levels * 3.2;
  return 10;
}

export function parseBuildings(resp: OverpassResponse): Building[] {
  const out: Building[] = [];
  for (const el of resp.elements ?? []) {
    if (el.type !== 'way' || !el.geometry || el.geometry.length < 3) continue;
    out.push({
      id: el.id,
      ring: el.geometry.map((g) => ({ lat: g.lat, lon: g.lon })),
      height: buildingHeight(el.tags),
      name: el.tags?.['name'] ?? el.tags?.['addr:housename'],
    });
  }
  return out;
}

const cellKey = (ix: number, iy: number) => `${ix},${iy}`;

/** Cells (0.01° squares) touched by the corridor from origin along bearing. */
export function corridorCells(origin: LatLon, bearing: number, maxDist: number): [number, number][] {
  const cells = new Map<string, [number, number]>();
  const steps = Math.max(2, Math.ceil(maxDist / 250));
  for (let i = 0; i <= steps; i++) {
    const p = destination(origin, bearing, (maxDist * i) / steps);
    const ix = Math.floor(p.lon / CELL_DEG);
    const iy = Math.floor(p.lat / CELL_DEG);
    cells.set(cellKey(ix, iy), [ix, iy]);
  }
  return [...cells.values()];
}

/** Loads and caches building footprints per 0.01° cell. */
export class BuildingStore {
  private readonly byId = new Map<number, Building>();
  private readonly cellIds = new Map<string, number[]>();
  private lastFailure = 0;

  constructor(private readonly fetcher: OverpassFetcher = fetchOverpass) {}

  /** Ensure cells along the ray are loaded; returns buildings in those cells. Throws on network error. */
  async load(origin: LatLon, bearing: number, maxDist: number): Promise<Building[]> {
    const cells = corridorCells(origin, bearing, maxDist);
    const missing = cells.filter(([ix, iy]) => !this.cellIds.has(cellKey(ix, iy)));
    if (missing.length > 0) {
      if (Date.now() - this.lastFailure < FAILURE_COOLDOWN_MS) {
        throw new Error('Building lookup recently failed; retrying shortly');
      }
      const parts = missing.map(([ix, iy]) => {
        const s = iy * CELL_DEG;
        const w = ix * CELL_DEG;
        return `way["building"](${s.toFixed(5)},${w.toFixed(5)},${(s + CELL_DEG).toFixed(5)},${(w + CELL_DEG).toFixed(5)});`;
      });
      const query = `[out:json][timeout:15];(${parts.join('')});out geom;`;
      let resp: OverpassResponse;
      try {
        resp = await this.fetcher(query);
      } catch (e) {
        this.lastFailure = Date.now();
        throw e;
      }
      const buildings = parseBuildings(resp);
      for (const [ix, iy] of missing) this.cellIds.set(cellKey(ix, iy), []);
      for (const b of buildings) {
        this.byId.set(b.id, b);
        for (const p of b.ring) {
          const key = cellKey(Math.floor(p.lon / CELL_DEG), Math.floor(p.lat / CELL_DEG));
          const ids = this.cellIds.get(key);
          if (ids && !ids.includes(b.id)) ids.push(b.id);
        }
      }
    }
    const seen = new Set<number>();
    const result: Building[] = [];
    for (const [ix, iy] of cells) {
      for (const id of this.cellIds.get(cellKey(ix, iy)) ?? []) {
        if (!seen.has(id)) {
          seen.add(id);
          result.push(this.byId.get(id)!);
        }
      }
    }
    return result;
  }
}

export interface BuildingHit {
  distance: number;
  building: Building;
}

type XY = { x: number; y: number };

/** Local east/north metres relative to origin (fine for a few km). */
function toLocal(origin: LatLon, p: LatLon): XY {
  const k = Math.cos(toRad(origin.lat));
  return { x: toRad(p.lon - origin.lon) * EARTH_RADIUS * k, y: toRad(p.lat - origin.lat) * EARTH_RADIUS };
}

function pointInRing(pt: XY, ring: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Nearest building the ray passes through (or strikes at an edge).
 * `rayHeightAt(d)` is the ray height above local ground at horizontal distance d.
 * A hit counts when the ray is below the building roof at the crossing point.
 * Buildings containing the origin are ignored.
 */
export function firstBuildingHit(
  buildings: Building[],
  origin: LatLon,
  bearing: number,
  maxDist: number,
  rayHeightAt: (d: number) => number,
): BuildingHit | null {
  const dx = Math.sin(toRad(bearing));
  const dy = Math.cos(toRad(bearing));
  let best: BuildingHit | null = null;
  for (const b of buildings) {
    const ring = b.ring.map((p) => toLocal(origin, p));
    if (pointInRing({ x: 0, y: 0 }, ring)) continue;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const c = ring[(i + 1) % ring.length];
      const ex = c.x - a.x;
      const ey = c.y - a.y;
      const denom = dx * ey - dy * ex;
      if (Math.abs(denom) < 1e-12) continue; // parallel
      const t = (a.x * ey - a.y * ex) / denom; // distance along ray
      const u = (a.x * dy - a.y * dx) / denom; // position along edge
      if (t <= 0 || t > maxDist || u < 0 || u > 1) continue;
      if (best && t >= best.distance) continue;
      if (rayHeightAt(t) < b.height) best = { distance: t, building: b };
    }
  }
  return best;
}

