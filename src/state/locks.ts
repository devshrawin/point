import type { Method } from '../geo/raycast';

export interface LockedPin {
  id: string;
  ts: number;
  lat: number;
  lon: number;
  elevation: number | null;
  distance: number;
  bearing: number;
  method: Method | 'poi' | 'triangulate' | 'shared';
  /** Optional label (POI name, shared point name). */
  name?: string;
}

const KEY = 'point.locks.v1';

const optNum = (x: unknown): boolean => x === undefined || x === null || (typeof x === 'number' && Number.isFinite(x));

/** True if x has finite lat/lon in range and sane optional fields. */
export function isValidPin(x: unknown): x is LockedPin {
  if (!x || typeof x !== 'object') return false;
  const p = x as Record<string, unknown>;
  return (
    typeof p.lat === 'number' &&
    Number.isFinite(p.lat) &&
    Math.abs(p.lat) <= 90 &&
    typeof p.lon === 'number' &&
    Number.isFinite(p.lon) &&
    Math.abs(p.lon) <= 180 &&
    typeof p.id === 'string' &&
    optNum(p.ts) &&
    optNum(p.elevation) &&
    optNum(p.distance) &&
    optNum(p.bearing) &&
    (p.name === undefined || typeof p.name === 'string')
  );
}

export function loadLocks(): LockedPin[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw) as unknown;
      if (Array.isArray(v)) return v.filter(isValidPin);
    }
  } catch {
    /* ignore */
  }
  return [];
}

/** Remove the (re-fetchable) AR POI cache to free quota. */
function purgePoiCache(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('pt-ar-pois:')) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

/** Persist pins. Returns false if storage failed (e.g. quota) even after purging the POI cache. */
export function saveLocks(list: LockedPin[]): boolean {
  const json = JSON.stringify(list);
  try {
    localStorage.setItem(KEY, json);
    return true;
  } catch {
    purgePoiCache();
    try {
      localStorage.setItem(KEY, json);
      return true;
    } catch {
      return false;
    }
  }
}
