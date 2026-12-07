import { fetchWithTimeout } from './terrain';
import { destination, toRad, type LatLon, EARTH_RADIUS } from './math';

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const CELL_DEG = 0.01; // ~1.1 km; cache granularity
const FAILURE_COOLDOWN_MS = 5_000; // base of exponential backoff
const MAX_BACKOFF_MS = 120_000;
const INITIAL_RADIUS_M = 2000;
const MAX_BUILDINGS_CACHED = 15000;
const MAX_CELLS_PER_BUILDING = 400;

export interface Building {
  id: number;
  /** Footprint ring as lat/lon. */
  ring: LatLon[];
  height: number;
  name?: string;
  /** Storeys from OSM (`building:levels`, else estimated from a tagged `height`); undefined when untagged. */
  levels?: number;
}

export interface OverpassMember {
  type: string;
  ref?: number;
  role?: string;
  geometry?: { lat: number; lon: number }[];
}
export interface OverpassWay {
  type: string;
  id: number;
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
  members?: OverpassMember[];
}
export interface OverpassResponse {
  elements: OverpassWay[];
  /** Set by Overpass when the query was cut short (timeout, out of memory). */
  remark?: string;
}
export type OverpassFetcher = (query: string) => Promise<OverpassResponse>;

/** Error carrying a server-requested delay (Retry-After). */
export class OverpassError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined;
}

/** Public Overpass instances, tried in order; the one that last answered is tried first. */
export const OVERPASS_MIRRORS = [OVERPASS_URL, 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const MIRROR_TIMEOUT_MS = 12_000;
let preferredMirror = 0;

/**
 * POSTs an Overpass query, falling back to the next mirror on network errors, timeouts, 429 and 5xx.
 * A 4xx other than 429 (bad query) is final: another mirror would say the same. When every mirror fails the
 * error carries the longest Retry-After seen so callers can back off.
 */
export async function postOverpass(
  query: string,
  urls: readonly string[] = OVERPASS_MIRRORS,
  doFetch: (url: string, init: RequestInit, ms: number) => Promise<Response> = fetchWithTimeout,
): Promise<OverpassResponse> {
  let lastErr: Error | null = null;
  let retryAfter: number | undefined;
  for (let k = 0; k < urls.length; k++) {
    const i = (preferredMirror + k) % urls.length;
    try {
      const res = await doFetch(
        urls[i]!,
        { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) },
        MIRROR_TIMEOUT_MS,
      );
      if (!res.ok) {
        const ra = parseRetryAfter(res.headers.get('Retry-After'));
        if (ra !== undefined) retryAfter = Math.max(retryAfter ?? 0, ra);
        const err = new OverpassError(`Overpass HTTP ${res.status}`, ra);
        if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) throw err;
        lastErr = err;
        continue;
      }
      const json = (await res.json()) as OverpassResponse;
      preferredMirror = i;
      return json;
    } catch (e) {
      if (e instanceof OverpassError && e.message.startsWith('Overpass HTTP 4') && !/HTTP (429|408)/.test(e.message)) throw e;
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw new OverpassError(lastErr?.message ?? 'Overpass unreachable', retryAfter);
}

export const fetchOverpass: OverpassFetcher = (query) => postOverpass(query);

/** Metres from an OSM `height` value: "12", "12.5 m", "40 ft", "12,5", "3;4" (largest wins); NaN when unusable. */
function parseHeightM(v: string | undefined): number {
  let best = NaN;
  for (const part of (v ?? '').split(';')) {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*(m|ft|')?/i.exec(part);
    if (!m) continue;
    const n = parseFloat(m[1]!.replace(',', '.')) * (m[2] && m[2] !== 'm' && m[2] !== 'M' ? 0.3048 : 1);
    if (Number.isFinite(n) && n > 0 && !(n <= best)) best = n;
  }
  return best;
}

/** Storeys from `building:levels` ("3", "3;4" -> 4); NaN when unusable. */
function parseLevels(v: string | undefined): number {
  let best = NaN;
  for (const part of (v ?? '').split(';')) {
    const n = parseFloat(part);
    if (Number.isFinite(n) && n > 0 && !(n <= best)) best = n;
  }
  return best;
}

export function buildingHeight(tags: Record<string, string> = {}): number {
  const h = parseHeightM(tags['height']);
  if (Number.isFinite(h)) return h;
  const levels = parseLevels(tags['building:levels']);
  if (Number.isFinite(levels)) return levels * 3.2;
  return 10;
}

/** Storeys: `building:levels` (+ roof levels ignored), else a tagged height / 3.2 m; undefined when neither is tagged. */
export function buildingLevels(tags: Record<string, string> = {}): number | undefined {
  const levels = parseLevels(tags['building:levels']);
  if (Number.isFinite(levels)) return Math.round(levels);
  const h = parseHeightM(tags['height']);
  if (Number.isFinite(h)) return Math.max(1, Math.round(h / 3.2));
  return undefined;
}

const validRing = (g: { lat: number; lon: number }[] | undefined): g is { lat: number; lon: number }[] =>
  !!g && g.length >= 3 && g.every((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));

export function parseBuildings(resp: OverpassResponse): Building[] {
  const out: Building[] = [];
  for (const el of resp.elements ?? []) {
    const levels = buildingLevels(el.tags);
    const common = {
      height: buildingHeight(el.tags),
      name: el.tags?.['name'] ?? el.tags?.['addr:housename'],
      ...(levels !== undefined ? { levels } : {}),
    };
    if (el.type === 'way') {
      if (!validRing(el.geometry)) continue;
      out.push({ id: el.id, ring: el.geometry.map((g) => ({ lat: g.lat, lon: g.lon })), ...common });
    } else if (el.type === 'relation') {
      // Multipolygon: each outer way becomes its own footprint (inner rings ignored).
      let idx = 0;
      for (const m of el.members ?? []) {
        if (m.type !== 'way' || m.role === 'inner' || !validRing(m.geometry)) continue;
        idx++;
        out.push({
          id: -(el.id * 100 + idx), // negative: never collides with way ids
          ring: m.geometry.map((g) => ({ lat: g.lat, lon: g.lon })),
          ...common,
        });
      }
    }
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

const cellOf = (lat: number, lon: number): [number, number] => [Math.floor(lon / CELL_DEG), Math.floor(lat / CELL_DEG)];

/** Loads and caches building footprints per 0.01° cell. */
export class BuildingStore {
  private readonly byId = new Map<number, Building>(); // insertion order = LRU order
  private readonly cellIds = new Map<string, number[]>();
  private nextAllowed = 0;
  private failures = 0;
  private inflight: Promise<void> | null = null;

  constructor(private readonly fetcher: OverpassFetcher = fetchOverpass) {}

  /** Cells within INITIAL_RADIUS_M of origin. */
  private initialCells(origin: LatLon): [number, number][] {
    const dLat = INITIAL_RADIUS_M / 111_195;
    const dLon = dLat / Math.max(0.1, Math.cos(toRad(origin.lat)));
    const [x0, y0] = cellOf(origin.lat - dLat, origin.lon - dLon);
    const [x1, y1] = cellOf(origin.lat + dLat, origin.lon + dLon);
    const cells: [number, number][] = [];
    for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++) cells.push([ix, iy]);
    return cells;
  }

  private async fetchCells(missing: [number, number][]): Promise<void> {
    const parts = missing.map(([ix, iy]) => {
      const s = iy * CELL_DEG;
      const w = ix * CELL_DEG;
      const bbox = `(${s.toFixed(5)},${w.toFixed(5)},${(s + CELL_DEG).toFixed(5)},${(w + CELL_DEG).toFixed(5)})`;
      return `way["building"]${bbox};relation["building"]${bbox};`;
    });
    const query = `[out:json][timeout:15];(${parts.join('')});out geom;`;
    let resp: OverpassResponse;
    try {
      resp = await this.fetcher(query);
      if (resp.remark) throw new OverpassError(`Overpass: ${resp.remark}`);
    } catch (e) {
      this.failures++;
      const backoff = Math.min(MAX_BACKOFF_MS, FAILURE_COOLDOWN_MS * 2 ** (this.failures - 1));
      const retryAfter = e instanceof OverpassError ? e.retryAfterMs : undefined;
      this.nextAllowed = Date.now() + Math.min(MAX_BACKOFF_MS, Math.max(backoff, retryAfter ?? 0));
      throw e;
    }
    this.failures = 0;
    this.nextAllowed = 0;
    for (const [ix, iy] of missing) this.cellIds.set(cellKey(ix, iy), []);
    for (const b of parseBuildings(resp)) {
      this.byId.delete(b.id);
      this.byId.set(b.id, b);
      let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
      for (const p of b.ring) {
        minLat = Math.min(minLat, p.lat);
        maxLat = Math.max(maxLat, p.lat);
        minLon = Math.min(minLon, p.lon);
        maxLon = Math.max(maxLon, p.lon);
      }
      const [x0, y0] = cellOf(minLat, minLon);
      const [x1, y1] = cellOf(maxLat, maxLon);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_BUILDING) continue;
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          const ids = this.cellIds.get(cellKey(ix, iy));
          if (ids && !ids.includes(b.id)) ids.push(b.id);
        }
      }
    }
    if (this.byId.size > MAX_BUILDINGS_CACHED) {
      const evicted = new Set<number>();
      while (this.byId.size > MAX_BUILDINGS_CACHED) {
        const id = this.byId.keys().next().value as number;
        this.byId.delete(id);
        evicted.add(id);
      }
      // A cell that lost buildings must be re-fetched, not silently served with holes.
      for (const [k, ids] of this.cellIds) if (ids.some((id) => evicted.has(id))) this.cellIds.delete(k);
    }
  }

  private missingCells(origin: LatLon, bearing: number, maxDist: number): [number, number][] {
    const need = corridorCells(origin, bearing, maxDist);
    const [ox, oy] = cellOf(origin.lat, origin.lon);
    if (!this.cellIds.has(cellKey(ox, oy))) need.push(...this.initialCells(origin)); // first need: whole neighbourhood
    const seen = new Set<string>();
    return need.filter(([ix, iy]) => {
      const k = cellKey(ix, iy);
      if (this.cellIds.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  /** Ensure cells along the ray are loaded; returns buildings in those cells. Throws on network error. */
  async load(origin: LatLon, bearing: number, maxDist: number): Promise<Building[]> {
    const cells = corridorCells(origin, bearing, maxDist);
    // Coalesce: wait for any request in flight, then see what is still missing.
    while (this.inflight) await this.inflight.catch(() => undefined);
    const missing = this.missingCells(origin, bearing, maxDist);
    if (missing.length > 0) {
      if (Date.now() < this.nextAllowed) {
        throw new Error('Building lookup recently failed; retrying shortly');
      }
      const p = this.fetchCells(missing);
      this.inflight = p.then(
        () => undefined,
        () => undefined,
      );
      try {
        await p;
      } finally {
        this.inflight = null;
      }
    }
    const seen = new Set<number>();
    const result: Building[] = [];
    for (const [ix, iy] of cells) {
      for (const id of this.cellIds.get(cellKey(ix, iy)) ?? []) {
        const b = this.byId.get(id);
        if (b && !seen.has(id)) {
          seen.add(id);
          result.push(b);
          this.byId.delete(id); // LRU refresh
          this.byId.set(id, b);
        }
      }
    }
    return result;
  }
}

export interface BuildingHit {
  distance: number;
  building: Building;
  /** Ray height above local ground at the hit, capped at the building height (m). */
  heightAboveGround: number;
}

export type XY = { x: number; y: number };

/** Local east/north metres relative to origin (fine for a few km). */
function toLocal(origin: LatLon, p: LatLon): XY {
  const k = Math.cos(toRad(origin.lat));
  return { x: toRad(p.lon - origin.lon) * EARTH_RADIUS * k, y: toRad(p.lat - origin.lat) * EARTH_RADIUS };
}

/** Even-odd point-in-polygon test (planar x/y). */
export function pointInRing(pt: XY, ring: readonly XY[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Nearest building the ray strikes: at a wall (ray below the roof where it enters), or on the
 * roof (ray enters above the roof but descends below the building top before exiting).
 * `rayHeightAt(d)` is the ray height above local ground at horizontal distance d.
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
    const ts: number[] = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const c = ring[(i + 1) % ring.length];
      const ex = c.x - a.x;
      const ey = c.y - a.y;
      const denom = dx * ey - dy * ex;
      if (Math.abs(denom) < 1e-12) continue; // parallel
      const t = (a.x * ey - a.y * ex) / denom; // distance along ray
      const u = (a.x * dy - a.y * dx) / denom; // position along edge
      if (t <= 0 || t > maxDist || u < 0 || u >= 1) continue;
      ts.push(t);
    }
    if (ts.length === 0) continue;
    ts.sort((p, q) => p - q);
    if (ts.length % 2 === 1) ts.push(maxDist); // exits beyond range
    for (let i = 0; i + 1 < ts.length; i += 2) {
      const te = ts[i];
      if (best && te >= best.distance) break;
      const hEntry = rayHeightAt(te);
      let d: number | null = null;
      let h = hEntry;
      if (hEntry < b.height) {
        d = te; // wall hit
      } else {
        const tx = ts[i + 1];
        const hExit = rayHeightAt(tx);
        if (hExit < b.height) {
          // Roof hit where the ray crosses the building top.
          d = te + ((tx - te) * (hEntry - b.height)) / (hEntry - hExit);
          h = b.height;
        }
      }
      if (d !== null) {
        best = { distance: d, building: b, heightAboveGround: Math.max(0, Math.min(h, b.height)) };
        break;
      }
    }
  }
  return best;
}

/** The footprint that contains p (the tallest when several overlap, e.g. building parts), or null. */
export function buildingAt(buildings: readonly Building[], p: LatLon): Building | null {
  let best: Building | null = null;
  for (const b of buildings) {
    if (!pointInRing({ x: 0, y: 0 }, b.ring.map((q) => toLocal(p, q)))) continue;
    if (!best || b.height > best.height) best = b;
  }
  return best;
}

/** One small Overpass query for the footprints around p (≈ 40 m), then the one containing p. */
export async function fetchBuildingAt(p: LatLon, fetcher: OverpassFetcher = fetchOverpass): Promise<Building | null> {
  const at = `(around:40,${p.lat.toFixed(6)},${p.lon.toFixed(6)})`;
  const resp = await fetcher(`[out:json][timeout:10];(way["building"]${at};relation["building"]${at};);out geom;`);
  if (resp.remark) throw new OverpassError(`Overpass: ${resp.remark}`);
  return buildingAt(parseBuildings(resp), p);
}
