/**
 * Floors the user told us, remembered per spot (lat/lon rounded to ~100 m), so the same place
 * does not ask again and reuses that floor when the user comes back.
 */
import { haversine, type LatLon } from '../geo/math';

export interface FloorSpot {
  lat: number;
  lon: number;
  floor: number;
  /** When it was set (ms). */
  t: number;
}

const KEY = 'point.floors.v1';
/** A remembered floor applies within this distance of where it was set (rounding is ~±8 m). In a dense city the next
 *  building is often 50 m away, so this must stay well below that plus typical GPS error.
 *  Related thresholds (app.ts FLOOR_SPOT_LEAVE_M): a spot is adopted within 60 m, an active manual floor is dropped only
 *  beyond 80 m + GPS accuracy (hysteresis, so jitter at the edge does not flip it), and a new spot within 15 m of an
 *  existing one replaces it instead of duplicating. */
export const SPOT_RADIUS_M = 60;
const MAX_SPOTS = 40;
/** ~11 m grid: 4 decimals of latitude. */
const round3 = (v: number): number => Math.round(v * 10000) / 10000;

type Store = Pick<Storage, 'getItem' | 'setItem'>;
const defaultStore = (): Store | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage; // property access throws when storage is blocked
  } catch {
    return null;
  }
};

function isSpot(x: unknown): x is FloorSpot {
  if (!x || typeof x !== 'object') return false;
  const s = x as Record<string, unknown>;
  return [s.lat, s.lon, s.floor, s.t].every((v) => typeof v === 'number' && Number.isFinite(v)) && Math.abs(s.lat as number) <= 90 && Math.abs(s.lon as number) <= 180 && (s.floor as number) >= 0;
}

export function loadFloorSpots(store: Store | null = defaultStore()): FloorSpot[] {
  try {
    const v = JSON.parse(store?.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter(isSpot) : [];
  } catch {
    return [];
  }
}

/** The floor remembered nearest to p (within SPOT_RADIUS_M), or null. */
export function rememberedFloor(p: LatLon, store: Store | null = defaultStore()): FloorSpot | null {
  let best: FloorSpot | null = null;
  let bestD = SPOT_RADIUS_M;
  for (const s of loadFloorSpots(store)) {
    const d = haversine(p, s);
    if (d <= bestD) {
      best = s;
      bestD = d;
    }
  }
  return best;
}

/** Remembers (or replaces) the floor for the spot around p. */
export function rememberFloor(p: LatLon, floor: number, store: Store | null = defaultStore(), now = Date.now()): void {
  const at = { lat: round3(p.lat), lon: round3(p.lon) };
  const spots = loadFloorSpots(store).filter((s) => haversine(at, s) > 15); // the same place (GPS wobble) replaces the old answer
  spots.push({ ...at, floor: Math.max(0, Math.round(floor)), t: now });
  spots.sort((a, b) => a.t - b.t);
  try {
    store?.setItem(KEY, JSON.stringify(spots.slice(-MAX_SPOTS)));
  } catch {
    /* storage full / private mode: just ask again next time */
  }
}

/** Forgets the floor remembered for the spot around p (the user chose "auto" there). */
export function forgetFloor(p: LatLon, store: Store | null = defaultStore()): void {
  try {
    store?.setItem(KEY, JSON.stringify(loadFloorSpots(store).filter((s) => haversine(p, s) > SPOT_RADIUS_M)));
  } catch {
    /* ignore */
  }
}

const ACTIVE_KEY = 'point.floors.active.v1';

/**
 * Where the current manual floor was set (prompt answer, More-sheet stepper or a remembered spot).
 * Once the user is clearly elsewhere, that floor no longer applies and the app goes back to automatic.
 */
export function activeFloorSpot(store: Store | null = defaultStore()): LatLon | null {
  try {
    const v = JSON.parse(store?.getItem(ACTIVE_KEY) ?? 'null') as unknown;
    if (v && typeof v === 'object' && Number.isFinite((v as LatLon).lat) && Number.isFinite((v as LatLon).lon)) return { lat: (v as LatLon).lat, lon: (v as LatLon).lon };
  } catch {
    /* ignore */
  }
  return null;
}

export function setActiveFloorSpot(p: LatLon | null, store: Store | null = defaultStore()): void {
  try {
    store?.setItem(ACTIVE_KEY, p ? JSON.stringify({ lat: round3(p.lat), lon: round3(p.lon) }) : 'null');
  } catch {
    /* ignore */
  }
}
