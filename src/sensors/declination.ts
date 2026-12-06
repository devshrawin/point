type Geomag = typeof import('geomagnetism');

let geomag: Geomag | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Lazily loads the WMM coefficients (a large chunk). Resolves once getDeclination is accurate. */
export function declinationReady(): Promise<void> {
  loading ??= import('geomagnetism')
    .then((m) => {
      geomag = (m as unknown as { default?: Geomag }).default?.model ? (m as unknown as { default: Geomag }).default : m;
      listeners.forEach((f) => f());
      listeners.clear();
    })
    .catch(() => {
      /* stay at 0 */
    });
  return loading;
}

/** Register a callback fired once the model has loaded (immediately if already loaded). */
export function onDeclinationReady(cb: () => void): void {
  if (geomag) cb();
  else {
    listeners.add(cb);
    void declinationReady();
  }
}

/**
 * Magnetic declination in degrees (east positive) from the World Magnetic Model.
 * Returns 0 until the model has loaded, or if it is unavailable for any reason.
 */
export function getDeclination(lat: number, lon: number, date: Date = new Date()): number {
  if (!geomag) {
    void declinationReady();
    return 0;
  }
  try {
    const d = geomag.model(date, { allowOutOfBoundsModel: true }).point([lat, lon]).decl;
    return Number.isFinite(d) ? d : 0;
  } catch {
    return 0;
  }
}
