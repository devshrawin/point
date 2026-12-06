export interface Position {
  lat: number;
  lon: number;
  altitude: number | null;
  /** coords.altitudeAccuracy (m), null when unavailable. */
  altitudeAccuracy?: number | null;
  accuracy: number;
  manual?: boolean;
}

export class GeoSensor {
  private watchId: number | null = null;
  private listeners = new Set<(p: Position) => void>();
  private errorListeners = new Set<(e: GeolocationPositionError) => void>();
  position: Position | null = null;
  private manualOverride = false;

  start(): void {
    if (this.watchId !== null || !('geolocation' in navigator)) return;
    this.watchId = navigator.geolocation.watchPosition(
      (p) => this.set({ lat: p.coords.latitude, lon: p.coords.longitude, altitude: p.coords.altitude, altitudeAccuracy: p.coords.altitudeAccuracy, accuracy: p.coords.accuracy }),
      (e) => this.errorListeners.forEach((fn) => fn(e)),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
    );
  }

  stop(): void {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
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
