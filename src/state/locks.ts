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

export function loadLocks(): LockedPin[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw) as unknown;
      if (Array.isArray(v)) return v as LockedPin[];
    }
  } catch {
    /* ignore */
  }
  return [];
}

export function saveLocks(list: LockedPin[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}
