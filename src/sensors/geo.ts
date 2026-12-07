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
/**
 * iOS may stop calling watchPosition when the phone is stationary. While visible and with no fix (from the watch or a
 * poll) for this long, ask once with getCurrentPosition; at most one poll per interval, never overlapping.
 */
export const POLL_AFTER_MS = 20_000;
const POLL_OPTS: PositionOptions = { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 };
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
  /** Last fix from either the watch or a poll (drives the poll); lastActivity is the watch only (drives the restart). */
  private lastFixAt = 0;
  private lastPollAt = -Infinity;
  private polling = false;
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
    this.lastFixAt = this.now();
    this.stallTimer ??= setInterval(() => {
      this.maybePoll();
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
        this.accept(p);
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

  /** Shared by the watch and the poll: a repeat of the current fix (same timestamp and coordinates) is dropped. */
  private accept(p: GeolocationPosition): void {
    this.lastFixAt = this.now();
    const c = p.coords;
    // A fix without usable coordinates must never reach the pose/raycast code (NaN would propagate).
    if (!Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) return;
    const cur = this.position;
    if (cur && !cur.manual && cur.timestamp === p.timestamp && cur.lat === c.latitude && cur.lon === c.longitude) return;
    this.set({
      lat: c.latitude,
      lon: c.longitude,
      altitude: Number.isFinite(c.altitude) ? c.altitude : null,
      altitudeAccuracy: Number.isFinite(c.altitudeAccuracy) ? c.altitudeAccuracy : null,
      accuracy: Number.isFinite(c.accuracy) ? c.accuracy : 100,
      timestamp: p.timestamp,
    });
  }

  private maybePoll(): void {
    if (this.watchId === null) return;
    // A poll whose callbacks never arrive (seen on some WebKit builds) must not block polling forever.
    if (this.polling && this.now() - this.lastPollAt > 3 * POLL_AFTER_MS) this.polling = false;
    if (this.polling) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const t = this.now();
    if (t - this.lastFixAt < POLL_AFTER_MS || t - this.lastPollAt < POLL_AFTER_MS) return;
    this.lastPollAt = t;
    this.polling = true;
    navigator.geolocation.getCurrentPosition(
      (p) => {
        this.polling = false;
        this.accept(p);
      },
      (e) => {
        this.polling = false;
        // A timeout / unavailable poll is not news (the watch reports its own); a denial is.
        if (e.code === e.PERMISSION_DENIED) this.errorListeners.forEach((fn) => fn(e));
      },
      POLL_OPTS,
    );
  }

  stop(): void {
    this.polling = false;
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
