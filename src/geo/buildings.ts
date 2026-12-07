import { fetchWithTimeout } from './terrain';
import { destination, toRad, type LatLon, EARTH_RADIUS } from './math';

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
/**
 * Cache + query granularity (~550 m). One Overpass query per cell: in a dense Indian city a 1 km cell is
 * already >1 MB of `out geom`, so cells stay small and load nearest-first.
 */
export const CELL_DEG = 0.005;
const FAILURE_COOLDOWN_MS = 5_000; // base of exponential backoff
const MAX_BACKOFF_MS = 120_000;
/** First need: only the cells this close to the observer (plus the aim corridor); the rest loads on demand. */
export const INITIAL_RADIUS_M = 300;
/** Cell queries running at once from one store (Overpass etiquette; also capped globally in postOverpass). */
const CELL_CONCURRENCY = 2;
/** Server-side limits for a cell query: abort rather than stream tens of MB to a phone. */
export const CELL_QUERY_TIMEOUT_S = 15;
export const CELL_QUERY_MAXSIZE = 25 * 1024 * 1024;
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
  /** Response body size in bytes, when the transport knows it (dev budget logging). */
  bytes?: number;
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

/**
 * Public Overpass instances, tried in order; the one that last answered is tried first. Privacy: each receives the
 * lat/lon cell (bbox) of the queries sent to it, so the README must disclose all of them. Plain POSTs: the service
 * worker does not intercept them, nothing to allowlist there.
 */
export const OVERPASS_MIRRORS = [OVERPASS_URL, 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const MIRROR_TIMEOUT_MS = 15_000;
let preferredMirror = 0;

/** At most this many Overpass requests in flight app-wide (buildings + POIs share it). */
export const MAX_OVERPASS_INFLIGHT = 2;
let overpassActive = 0;
const overpassWaiting: (() => void)[] = [];
/** Running totals for the payload budget (dev log / tests). */
export const overpassStats = { requests: 0, bytes: 0 };
const overpassInflight = new Map<string, Promise<OverpassResponse>>();

async function withOverpassSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (overpassActive >= MAX_OVERPASS_INFLIGHT) await new Promise<void>((r) => overpassWaiting.push(r));
  else overpassActive++;
  try {
    return await fn();
  } finally {
    const next = overpassWaiting.shift();
    if (next) next(); // hand the slot straight over
    else overpassActive--;
  }
}

/**
 * POSTs an Overpass query, falling back to the next mirror on network errors, timeouts, 429 and 5xx.
 * A 4xx other than 429 (bad query) is final: another mirror would say the same. When every mirror fails the
 * error carries the longest Retry-After seen so callers can back off.
 * Etiquette: identical queries in flight share one request, and at most MAX_OVERPASS_INFLIGHT run at once.
 */
export function postOverpass(
  query: string,
  urls: readonly string[] = OVERPASS_MIRRORS,
  doFetch: (url: string, init: RequestInit, ms: number) => Promise<Response> = fetchWithTimeout,
): Promise<OverpassResponse> {
  const key = `${urls.join('|')}\n${query}`;
  const running = overpassInflight.get(key);
  if (running) return running;
  const p = withOverpassSlot(() => postOverpassNow(query, urls, doFetch)).finally(() => overpassInflight.delete(key));
  overpassInflight.set(key, p);
  return p;
}

async function postOverpassNow(
  query: string,
  urls: readonly string[],
  doFetch: (url: string, init: RequestInit, ms: number) => Promise<Response>,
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
      let json: OverpassResponse;
      if (typeof res.text === 'function') {
        const text = await res.text();
        json = JSON.parse(text) as OverpassResponse;
        json.bytes = text.length;
        overpassStats.bytes += text.length;
      } else json = (await res.json()) as OverpassResponse;
      overpassStats.requests++;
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

/** The one query shape for a cell: ways without their node list, relations with member geometry. */
export function buildCellQuery(ix: number, iy: number): string {
  const s = iy * CELL_DEG;
  const w = ix * CELL_DEG;
  const bbox = `(${s.toFixed(5)},${w.toFixed(5)},${(s + CELL_DEG).toFixed(5)},${(w + CELL_DEG).toFixed(5)})`;
  return (
    `[out:json][timeout:${CELL_QUERY_TIMEOUT_S}][maxsize:${CELL_QUERY_MAXSIZE}];` +
    `way["building"]${bbox}->.w;relation["building"]${bbox}->.r;` +
    `.w out tags geom qt;.r out geom qt;`
  );
}

/** Metres from origin to the nearest point of a cell (0 inside it); orders loads nearest-first. */
function cellDistance(origin: LatLon, ix: number, iy: number): number {
  const lat = Math.max(iy * CELL_DEG, Math.min((iy + 1) * CELL_DEG, origin.lat));
  const lon = Math.max(ix * CELL_DEG, Math.min((ix + 1) * CELL_DEG, origin.lon));
  const dy = toRad(lat - origin.lat) * EARTH_RADIUS;
  const dx = toRad(lon - origin.lon) * EARTH_RADIUS * Math.cos(toRad(origin.lat));
  return Math.hypot(dx, dy);
}

/** Loads and caches building footprints per CELL_DEG cell, one small query per cell, nearest first. */
export class BuildingStore {
  private readonly byId = new Map<number, Building>(); // insertion order = LRU order
  private readonly cellIds = new Map<string, number[]>();
  private readonly cellInflight = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private nextAllowed = 0;
  private failures = 0;
  private slots = 0;
  private readonly slotQueue: (() => void)[] = [];

  constructor(private readonly fetcher: OverpassFetcher = fetchOverpass) {}

  /** Called whenever new cells arrive (so a consumer that answered without them can refine). Returns an unsubscribe. */
  onLoaded(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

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

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.slots >= CELL_CONCURRENCY) await new Promise<void>((r) => this.slotQueue.push(r));
    else this.slots++;
    try {
      return await fn();
    } finally {
      const next = this.slotQueue.shift();
      if (next) next();
      else this.slots--;
    }
  }

  /** One cell: fetch, index, evict. Shared by concurrent callers; failure accounting is the caller's. */
  private fetchCell(ix: number, iy: number): Promise<void> {
    const key = cellKey(ix, iy);
    const running = this.cellInflight.get(key);
    if (running) return running;
    const p = this.withSlot(async () => {
      const resp = await this.fetcher(buildCellQuery(ix, iy));
      if (resp.remark) throw new OverpassError(`Overpass: ${resp.remark}`);
      if (import.meta.env?.DEV && resp.bytes !== undefined) {
        console.debug(`[buildings] cell ${key}: ${resp.elements?.length ?? 0} elements, ${(resp.bytes / 1024).toFixed(0)} KB`);
      }
      this.ingest(ix, iy, resp);
    }).finally(() => this.cellInflight.delete(key));
    this.cellInflight.set(key, p);
    return p;
  }

  private ingest(ix: number, iy: number, resp: OverpassResponse): void {
    this.cellIds.set(cellKey(ix, iy), []);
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
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const ids = this.cellIds.get(cellKey(cx, cy));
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
    for (const fn of [...this.listeners]) fn();
  }

  /** Cells still to load, nearest to the observer first: the neighbourhood plus the aim corridor. */
  private missingCells(origin: LatLon, bearing: number, maxDist: number): [number, number][] {
    const need = [...this.initialCells(origin), ...corridorCells(origin, bearing, maxDist)];
    const seen = new Set<string>();
    return need
      .filter(([ix, iy]) => {
        const k = cellKey(ix, iy);
        if (this.cellIds.has(k) || seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .sort((a, b) => cellDistance(origin, a[0], a[1]) - cellDistance(origin, b[0], b[1]));
  }

  /**
   * Ensure the neighbourhood and the cells along the ray are loaded; returns buildings in the corridor cells.
   * Cells fail independently: if some load, the rest is retried later and the loaded ones are used; throws
   * only when nothing could be loaded. Concurrent calls share per-cell requests.
   */
  async load(origin: LatLon, bearing: number, maxDist: number): Promise<Building[]> {
    const cells = corridorCells(origin, bearing, maxDist);
    const missing = this.missingCells(origin, bearing, maxDist);
    if (missing.length > 0) {
      if (Date.now() < this.nextAllowed) {
        // Backing off: serve what is cached; only an entirely empty corridor is an error.
        if (!cells.some(([ix, iy]) => this.cellIds.has(cellKey(ix, iy)))) throw new Error('Building lookup recently failed; retrying shortly');
        return this.collect(cells);
      }
      const settled = await Promise.allSettled(missing.map(([ix, iy]) => this.fetchCell(ix, iy)));
      const failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed.length === 0) {
        this.failures = 0;
        this.nextAllowed = 0;
      } else {
        this.failures++;
        const e: unknown = failed[0]!.reason;
        const backoff = Math.min(MAX_BACKOFF_MS, FAILURE_COOLDOWN_MS * 2 ** (this.failures - 1));
        const retryAfter = e instanceof OverpassError ? e.retryAfterMs : undefined;
        this.nextAllowed = Date.now() + Math.min(MAX_BACKOFF_MS, Math.max(backoff, retryAfter ?? 0));
        if (failed.length === missing.length) throw e;
      }
    }
    return this.collect(cells);
  }

  private collect(cells: [number, number][]): Building[] {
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

export interface OwnBuildingTolerance {
  /** Horizontal GPS accuracy (m). Without it no building is ever ignored. */
  accuracyM?: number;
  /** Eye height above ground (m): the own building must reach roughly this high. */
  eyeHeight?: number;
}
const OWN_WALL_MIN_M = 15;
const OWN_WALL_ACC_FACTOR = 1.5;
const OWN_HEIGHT_SLACK_M = 3;

/** Metres from the origin (0,0) to the nearest point of the ring's outline. */
function distanceToRing(ring: readonly XY[]): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const c = ring[(i + 1) % ring.length]!;
    const ex = c.x - a.x;
    const ey = c.y - a.y;
    const len2 = ex * ex + ey * ey;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(a.x * ex + a.y * ey) / len2)) : 0;
    best = Math.min(best, Math.hypot(a.x + t * ex, a.y + t * ey));
  }
  return best;
}

/**
 * The building the observer is probably standing in although the fix is outside its footprint: the single
 * nearest footprint whose outline is within the GPS accuracy of the origin and which is at least as tall as
 * the eye (minus slack). A building the observer is clearly outside of (further than the accuracy) is never it.
 */
function ownBuildingCandidate(buildings: Building[], rings: Map<Building, XY[]>, tol: OwnBuildingTolerance): Building | null {
  const acc = tol.accuracyM;
  if (acc === undefined || !Number.isFinite(acc) || acc <= 0) return null;
  let best: Building | null = null;
  let bestD = Infinity;
  for (const b of buildings) {
    const ring = rings.get(b)!;
    if (b.height < (tol.eyeHeight ?? 0) - OWN_HEIGHT_SLACK_M) continue;
    if (pointInRing({ x: 0, y: 0 }, ring)) continue; // inside: ignored anyway
    const d = distanceToRing(ring);
    if (d <= acc && d < bestD) {
      best = b;
      bestD = d;
    }
  }
  return best;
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
  tolerance: OwnBuildingTolerance = {},
): BuildingHit | null {
  const dx = Math.sin(toRad(bearing));
  const dy = Math.cos(toRad(bearing));
  let best: BuildingHit | null = null;
  const rings = new Map<Building, XY[]>();
  for (const b of buildings) rings.set(b, b.ring.map((p) => toLocal(origin, p)));
  const own = ownBuildingCandidate(buildings, rings, tolerance);
  const wallTol = tolerance.accuracyM !== undefined ? Math.max(OWN_WALL_MIN_M, OWN_WALL_ACC_FACTOR * tolerance.accuracyM) : 0;
  for (const b of buildings) {
    const ring = rings.get(b)!;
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
      if (b === own && te < wallTol) continue; // our own wall, seen through GPS error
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
