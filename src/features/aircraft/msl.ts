import type { Aircraft } from './types';

export type UndulationFn = (lat: number, lon: number) => number;

/** Geoid undulation N is smooth (<1 m change per 0.5 deg here), so cache it per 0.5 degree cell. */
export function createMslConverter(n: UndulationFn): (list: Aircraft[]) => Aircraft[] {
  const cache = new Map<string, number>();
  const cell = (lat: number, lon: number): number => {
    const key = `${Math.round(lat * 2)},${Math.round(lon * 2)}`;
    let v = cache.get(key);
    if (v === undefined) {
      v = n(Math.round(lat * 2) / 2, Math.round(lon * 2) / 2);
      cache.set(key, v);
    }
    return v;
  };
  return (list) =>
    list.map((a) => {
      if (!a.altEllipsoidal) return a;
      const { altEllipsoidal: _e, ...rest } = a;
      void _e;
      // MSL = ellipsoidal height - N.
      return { ...rest, altM: a.altM - cell(a.lat, a.lon) };
    });
}

let loader: Promise<UndulationFn | null> | null = null;
/** Lazy-load the 36 KB geoid chunk once. Resolves null if the chunk cannot be loaded. */
export function loadGeoid(): Promise<UndulationFn | null> {
  loader ??= import('../../sensors/geoid').then((m) => m.geoidUndulation).catch(() => null);
  return loader;
}
