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

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';

export type OverpassFetcher = (query: string) => Promise<unknown>;

export const defaultFetcher: OverpassFetcher = async (query) => {
  const res = await fetch(OVERPASS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ data: query }).toString(),
  });
  if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
  return res.json();
};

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
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Grid cell in degrees latitude (~2 km). */
  gridDeg?: number;
}

const STORAGE_PREFIX = 'pt-ar-pois:';

interface CacheEntry {
  at: number;
  pois: Poi[];
}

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

  const readStore = (key: string): CacheEntry | undefined => {
    try {
      const raw = storage?.getItem(STORAGE_PREFIX + key);
      return raw ? (JSON.parse(raw) as CacheEntry) : undefined;
    } catch {
      return undefined;
    }
  };
  const writeStore = (key: string, e: CacheEntry): void => {
    try {
      storage?.setItem(STORAGE_PREFIX + key, JSON.stringify(e));
    } catch {
      /* quota */
    }
  };

  async function load(lat: number, lon: number, key: string): Promise<Poi[]> {
    const json = await fetcher(buildQuery(lat, lon, opts.farRadiusM, opts.nearRadiusM));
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
