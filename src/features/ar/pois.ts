import { postOverpass } from '../../geo/buildings';
import { haversine } from '../../geo/math';
export type PoiKind = 'peak' | 'volcano' | 'saddle' | 'tower' | 'landmark' | 'building' | 'place';

export interface Poi {
  id: string;
  name: string;
  kind: PoiKind;
  lat: number;
  lon: number;
  /** Ground elevation, m ASL (from `ele` tag or elevation callback). */
  elev?: number;
  /** Height of the structure above ground (m). */
  heightAboveGround?: number;
  /** OSM tag subtype, e.g. "village". */
  subtype?: string;
}

/**
 * Places closer than this to the observer are where the user *is* (their own building, campus, square):
 * never shown as AR tags, never tappable, never offered as an identify candidate and never used to name a target.
 */
export const NEAR_SELF_M = 150;

/** True when the place is within NEAR_SELF_M of the observer (false while the observer is unknown). */
export function isNearSelf(p: { lat: number; lon: number }, obs: { lat: number; lon: number } | null | undefined, minM = NEAR_SELF_M): boolean {
  return !!obs && haversine(obs, p) < minM;
}

/** The places that are not where the user stands (see NEAR_SELF_M). */
export function awayFromSelf<T extends { lat: number; lon: number }>(pois: readonly T[], obs: { lat: number; lon: number } | null | undefined): T[] {
  return obs ? pois.filter((p) => !isNearSelf(p, obs)) : [...pois];
}

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';

export type OverpassFetcher = (query: string) => Promise<unknown>;

/** POSTs to Overpass with a timeout, falling back to mirrors on 429/5xx/network errors. */
export const defaultFetcher: OverpassFetcher = (query) => postOverpass(query);

export function buildQuery(lat: number, lon: number, farRadius = 30000, nearRadius = 5000): string {
  const far = `(around:${Math.round(farRadius)},${lat.toFixed(5)},${lon.toFixed(5)})`;
  const near = `(around:${Math.round(nearRadius)},${lat.toFixed(5)},${lon.toFixed(5)})`;
  return `[out:json][timeout:25];(
node["natural"~"^(peak|volcano|saddle)$"]["name"]${far};
node["place"~"^(city|town|village)$"]["name"]${far};
nwr["man_made"~"^(tower|mast|lighthouse|water_tower|chimney)$"]["name"]${near};
nwr["tourism"~"^(attraction|viewpoint)$"]["name"]${near};
nwr["historic"~"^(castle|monument)$"]["name"]${near};
nwr["building"]["name"]["height"]${near};
);out center tags 800;`;
}

function parseMeters(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const m = /^\s*(-?\d+(?:[.,]\d+)?)\s*(m|ft|')?/.exec(v);
  if (!m) return undefined;
  const n = parseFloat(m[1].replace(',', '.'));
  if (!Number.isFinite(n)) return undefined;
  return m[2] === 'ft' || m[2] === "'" ? n * 0.3048 : n;
}

interface OverpassElement {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export function parseOverpass(json: unknown): Poi[] {
  const els = (json as { elements?: OverpassElement[] } | null)?.elements;
  if (!Array.isArray(els)) return [];
  const out: Poi[] = [];
  const seen = new Set<string>();
  for (const el of els) {
    const t = el.tags;
    if (!t) continue;
    const name = t.name?.trim();
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (!name || typeof lat !== 'number' || typeof lon !== 'number') continue;
    let kind: PoiKind | null = null;
    let subtype: string | undefined;
    if (t.natural === 'peak' || t.natural === 'volcano' || t.natural === 'saddle') {
      kind = t.natural;
    } else if (t.place === 'city' || t.place === 'town' || t.place === 'village') {
      kind = 'place';
      subtype = t.place;
    } else if (t.man_made && /^(tower|mast|lighthouse|water_tower|chimney)$/.test(t.man_made)) {
      kind = 'tower';
      subtype = t.man_made;
    } else if (t.tourism === 'attraction' || t.tourism === 'viewpoint') {
      kind = 'landmark';
      subtype = t.tourism;
    } else if (t.historic === 'castle' || t.historic === 'monument') {
      kind = 'landmark';
      subtype = t.historic;
    } else if (t.building) {
      kind = 'building';
    }
    if (!kind) continue;
    const id = `${el.type ?? 'n'}/${el.id ?? `${lat},${lon}`}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const poi: Poi = { id, name, kind, lat, lon };
    if (subtype) poi.subtype = subtype;
    const ele = parseMeters(t.ele);
    if (ele !== undefined) poi.elev = ele;
    const h = parseMeters(t.height);
    if (h !== undefined && kind !== 'peak' && kind !== 'volcano' && kind !== 'saddle' && kind !== 'place') {
      poi.heightAboveGround = h;
    }
    // The same object is often mapped as both a node and a way/relation: keep one per name+kind within 100 m.
    const dup = out.find((q) => q.name === name && q.kind === kind && haversine(q, poi) < 100);
    if (dup) {
      if (dup.elev === undefined && poi.elev !== undefined) dup.elev = poi.elev;
      if (dup.heightAboveGround === undefined && poi.heightAboveGround !== undefined) dup.heightAboveGround = poi.heightAboveGround;
      continue;
    }
    out.push(poi);
  }
  return out;
}

// ---------------------------------------------------------------- service

export interface PoiServiceOptions {
  fetcher?: OverpassFetcher;
  /** Elevation for POIs lacking `ele`. */
  elevationAt?: (lat: number, lon: number) => Promise<number>;
  farRadiusM?: number;
  nearRadiusM?: number;
  ttlMs?: number;
  minIntervalMs?: number;
  now?: () => number;
  storage?: (Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem' | 'key' | 'length'>>) | null;
  /** Max cached cells kept in localStorage (LRU). Default 20. */
  maxStoredCells?: number;
  /** Grid cell in degrees latitude (~2 km). */
  gridDeg?: number;
}

const STORAGE_PREFIX = 'pt-ar-pois:';

interface CacheEntry {
  at: number;
  pois: Poi[];
}

/** localStorage index: cell key → last-used timestamp (also the write time, for TTL). */
const INDEX_KEY = STORAGE_PREFIX + '__index';
const MAX_STORED_CELLS = 20;

type Tuple = [string, string, PoiKind, number, number, number | null, number | null, string | null];
const r5 = (n: number): number => Math.round(n * 1e5) / 1e5;
const packPoi = (p: Poi): Tuple => [p.id, p.name, p.kind, r5(p.lat), r5(p.lon), p.elev ?? null, p.heightAboveGround ?? null, p.subtype ?? null];
const unpackPoi = (t: Tuple): Poi => {
  const p: Poi = { id: t[0], name: t[1], kind: t[2], lat: t[3], lon: t[4] };
  if (t[5] !== null) p.elev = t[5];
  if (t[6] !== null) p.heightAboveGround = t[6];
  if (t[7] !== null) p.subtype = t[7];
  return p;
};

export interface PoiService {
  /** Resolves POIs around the point; falls back to cached/empty when rate limited or offline. */
  getPois(lat: number, lon: number): Promise<Poi[]>;
}

export function createPoiService(opts: PoiServiceOptions = {}): PoiService {
  const fetcher = opts.fetcher ?? defaultFetcher;
  const ttl = opts.ttlMs ?? 24 * 3600 * 1000;
  const minInterval = opts.minIntervalMs ?? 30000;
  const now = opts.now ?? Date.now;
  const grid = opts.gridDeg ?? 0.018;
  let storage: PoiServiceOptions['storage'] = opts.storage;
  if (storage === undefined) {
    try {
      storage = typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      storage = null;
    }
  }
  const mem = new Map<string, CacheEntry>();
  let lastRequest = -Infinity;
  const inflight = new Map<string, Promise<Poi[]>>();

  const keyFor = (lat: number, lon: number): string => {
    const gl = Math.round(lat / grid);
    const lonGrid = grid / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    return `${gl}:${Math.round(lon / lonGrid)}`;
  };

  type Store = NonNullable<PoiServiceOptions['storage']>;
  const maxCells = opts.maxStoredCells ?? MAX_STORED_CELLS;

  const readIndex = (st: Store): Record<string, number> => {
    try {
      const raw = st.getItem(INDEX_KEY);
      const v = raw ? (JSON.parse(raw) as unknown) : null;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, number>;
    } catch {
      /* ignore */
    }
    return {};
  };
  const readStore = (key: string): CacheEntry | undefined => {
    try {
      const raw = storage?.getItem(STORAGE_PREFIX + key);
      if (!raw) return undefined;
      const v = JSON.parse(raw) as { at?: unknown; p?: Tuple[]; pois?: Poi[] };
      if (typeof v.at !== 'number') return undefined;
      if (Array.isArray(v.p)) return { at: v.at, pois: v.p.map(unpackPoi) };
      if (Array.isArray(v.pois)) return { at: v.at, pois: v.pois };
    } catch {
      /* corrupt */
    }
    return undefined;
  };
  const purgeAll = (st: Store): void => {
    try {
      const keys: string[] = [];
      if (typeof st.length === 'number' && st.key) {
        for (let i = 0; i < st.length; i++) {
          const k = st.key(i);
          if (k?.startsWith(STORAGE_PREFIX)) keys.push(k);
        }
      }
      for (const k of Object.keys(readIndex(st))) keys.push(STORAGE_PREFIX + k);
      keys.push(INDEX_KEY);
      for (const k of keys) st.removeItem?.(k);
    } catch {
      /* ignore */
    }
  };
  const writeStore = (key: string, e: CacheEntry): void => {
    const st = storage;
    if (!st) return;
    const attempt = (): void => {
      const idx = readIndex(st);
      const t = now();
      idx[key] = e.at;
      // Evict expired, then least-recently-written beyond the cap.
      for (const k of Object.keys(idx)) {
        if (k !== key && t - idx[k] >= ttl) {
          st.removeItem?.(STORAGE_PREFIX + k);
          delete idx[k];
        }
      }
      const keys = Object.keys(idx).sort((a, b) => idx[a] - idx[b]);
      while (keys.length > maxCells) {
        const k = keys.shift() as string;
        if (k === key) continue;
        st.removeItem?.(STORAGE_PREFIX + k);
        delete idx[k];
      }
      st.setItem(STORAGE_PREFIX + key, JSON.stringify({ at: e.at, p: e.pois.map(packPoi) }));
      st.setItem(INDEX_KEY, JSON.stringify(idx));
    };
    try {
      attempt();
    } catch {
      // Quota: purge everything we own and retry once.
      purgeAll(st);
      try {
        attempt();
      } catch {
        /* give up silently; mem cache still works */
      }
    }
  };

  async function load(lat: number, lon: number, key: string): Promise<Poi[]> {
    const json = await fetcher(buildQuery(lat, lon, opts.farRadiusM, opts.nearRadiusM));
    // Overpass answers 200 with a `remark` and no/partial elements when the query timed out or ran out of memory:
    // caching that as "no places here" would hide every POI for the whole TTL.
    const remark = (json as { remark?: unknown } | null)?.remark;
    if (typeof remark === 'string' && /error|timed out|out of memory/i.test(remark)) throw new Error(`Overpass: ${remark}`);
    const pois = parseOverpass(json);
    if (opts.elevationAt) {
      const el = opts.elevationAt;
      await Promise.all(
        pois
          .filter((p) => p.elev === undefined)
          .map(async (p) => {
            try {
              const v = await el(p.lat, p.lon);
              if (Number.isFinite(v)) p.elev = v;
            } catch {
              /* leave unknown */
            }
          }),
      );
    }
    const entry = { at: now(), pois };
    mem.set(key, entry);
    writeStore(key, entry);
    return pois;
  }

  return {
    async getPois(lat, lon) {
      const key = keyFor(lat, lon);
      let entry = mem.get(key);
      if (!entry) {
        entry = readStore(key);
        if (entry) mem.set(key, entry);
      }
      if (entry && now() - entry.at < ttl) return entry.pois;
      const running = inflight.get(key);
      if (running) return running;
      if (now() - lastRequest < minInterval) return entry?.pois ?? [];
      lastRequest = now();
      const p = load(lat, lon, key)
        .catch(() => entry?.pois ?? [])
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
