export interface Position {
  lat: number;
  lon: number;
  altitude: number | null;
  /** coords.altitudeAccuracy (m), null when unavailable. */
  altitudeAccuracy?: number | null;
  accuracy: number;
  /** Fix time (ms since epoch) as reported by the device, for stale-fix handling. */
  timestamp?: number;
  manual?: boolean;
}

/** Restart a watch that has delivered nothing (no fix, no error) for this long: some browsers silently drop it. */
export const WATCH_STALL_MS = 45_000;
const WATCH_OPTS: PositionOptions = { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 };

/** Shape-compatible stand-in for GeolocationPositionError (it has no public constructor). */
function syntheticError(message: string): GeolocationPositionError {
  return { code: 2, message, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError;
}

export class GeoSensor {
  private watchId: number | null = null;
  private listeners = new Set<(p: Position) => void>();
  private errorListeners = new Set<(e: GeolocationPositionError) => void>();
  position: Position | null = null;
  private manualOverride = false;

  private lastActivity = 0;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  /** Clock override for tests (ms). */
  now: () => number = () => Date.now();

  start(): void {
    if (this.watchId !== null) return;
    if (!('geolocation' in navigator) || !navigator.geolocation) {
      this.errorListeners.forEach((fn) => fn(syntheticError('Location is not available in this browser')));
      return;
    }
    this.watch();
    this.stallTimer ??= setInterval(() => {
      if (this.watchId !== null && this.now() - this.lastActivity > WATCH_STALL_MS) {
        navigator.geolocation.clearWatch(this.watchId);
        this.watch();
      }
    }, 5000);
  }

  private watch(): void {
    this.lastActivity = this.now();
    this.watchId = navigator.geolocation.watchPosition(
      (p) => {
        this.lastActivity = this.now();
        const c = p.coords;
        // A fix without usable coordinates must never reach the pose/raycast code (NaN would propagate).
        if (!Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) return;
        this.set({
          lat: c.latitude,
          lon: c.longitude,
          altitude: Number.isFinite(c.altitude) ? c.altitude : null,
          altitudeAccuracy: Number.isFinite(c.altitudeAccuracy) ? c.altitudeAccuracy : null,
          accuracy: Number.isFinite(c.accuracy) ? c.accuracy : 100,
          timestamp: p.timestamp,
        });
      },
      (e) => {
        this.lastActivity = this.now();
        if (e.code === e.PERMISSION_DENIED && this.stallTimer) {
          // The watch is dead for good: restarting it would only re-raise the same error.
          clearInterval(this.stallTimer);
          this.stallTimer = null;
        }
        this.errorListeners.forEach((fn) => fn(e));
      },
      WATCH_OPTS,
    );
  }

  stop(): void {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
  }

  /** Debug mode: override position (e.g. map click). */
  setManual(lat: number, lon: number): void {
    this.manualOverride = true; // debug position wins over live GPS from now on
    this.set({ lat, lon, altitude: null, accuracy: 5, manual: true });
  }

  private set(p: Position): void {
    if (this.manualOverride && !p.manual) return;
    this.position = p;
    this.listeners.forEach((fn) => fn(p));
  }

  onPosition(fn: (p: Position) => void): void {
    this.listeners.add(fn);
  }

  onError(fn: (e: GeolocationPositionError) => void): void {
    this.errorListeners.add(fn);
  }
}
