/**
 * Height above ground estimation from GPS altitude, so the raycast eye is correct on upper floors.
 *
 * Datum assumptions (not verifiable offline, documented from platform behaviour):
 *  - iOS Safari: coords.altitude comes from CoreLocation `CLLocation.altitude`, i.e. above mean sea level.
 *  - Android Chrome/Firefox (and anything else): coords.altitude is the raw WGS84 ellipsoidal height
 *    (Android `Location.getAltitude`), so it needs the geoid undulation N: H_msl = h_ellipsoid - N.
 *  Terrarium DEM elevations are treated as MSL. Residual error (GPS vertical noise is typically 5-15 m)
 *  is why we use a median of recent samples, filter by altitudeAccuracy and treat small heights as ground.
 */

export type Platform = 'ios' | 'other';
export type HeightConfidence = 'none' | 'low' | 'good';
export type HeightSource = 'gps' | 'manual' | 'default';

export interface HeightEstimate {
  /** Height of the observer's eye above local ground (m). */
  heightM: number;
  /** Approximate floor above the ground floor (0 = ground). */
  floor: number;
  confidence: HeightConfidence;
  source: HeightSource;
}

export interface AltitudeSample {
  /** coords.altitude as reported (datum depends on platform). */
  altitude: number;
  /** coords.altitudeAccuracy (m). */
  accuracy: number;
  t: number;
}

export const DEFAULT_EYE_M = 1.6;
export const MAX_ALT_ACCURACY_M = 30;
export const MIN_SAMPLES = 3;
export const MAX_SAMPLES = 15;
export const SAMPLE_TTL_MS = 90_000;
export const MAX_HEIGHT_M = 500;
const MIN_GROUND_M = 3;

export function detectPlatform(ua: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): Platform {
  // iPadOS reports a Macintosh UA but is touch-capable; MacIntel desktops never produce GPS altitude anyway.
  return /iPhone|iPad|iPod/i.test(ua) ? 'ios' : 'other';
}

export const floorToHeight = (floor: number): number => (floor <= 0 ? DEFAULT_EYE_M : floor * 3 + 1.5);
export const heightToFloor = (h: number): number => Math.max(0, Math.round((h - 1.5) / 3));

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function manualEstimate(heightM: number): HeightEstimate {
  const h = Math.min(MAX_HEIGHT_M, Math.max(0, heightM));
  return { heightM: h, floor: heightToFloor(h), confidence: 'good', source: 'manual' };
}

export const DEFAULT_ESTIMATE: HeightEstimate = { heightM: DEFAULT_EYE_M, floor: 0, confidence: 'none', source: 'default' };

export interface EstimateInput {
  samples: AltitudeSample[];
  /** DEM (MSL) ground elevation at the user's position; null = not loaded yet. */
  groundElev: number | null;
  /** Geoid undulation N at the position (needed when platform is not iOS); null = unknown. */
  undulation: number | null;
  platform: Platform;
  /** Optional OSM height of the building the user is in; caps the estimate. */
  buildingHeightM?: number;
  now?: number;
}

export function estimateHeight(inp: EstimateInput): HeightEstimate {
  const now = inp.now ?? Date.now();
  const good = inp.samples.filter(
    (s) =>
      Number.isFinite(s.altitude) &&
      Number.isFinite(s.accuracy) &&
      s.accuracy >= 0 &&
      s.accuracy <= MAX_ALT_ACCURACY_M &&
      now - s.t <= SAMPLE_TTL_MS,
  );
  if (good.length < MIN_SAMPLES || inp.groundElev === null) return DEFAULT_ESTIMATE;
  const needsGeoid = inp.platform !== 'ios';
  if (needsGeoid && inp.undulation === null) return DEFAULT_ESTIMATE;
  const n = needsGeoid ? inp.undulation! : 0;
  const msl = good.slice(-MAX_SAMPLES).map((s) => s.altitude - n);
  const alts = msl.map((v) => v - inp.groundElev!);
  const raw = median(alts);
  const medAcc = median(good.map((s) => s.accuracy));
  const mad = median(alts.map((a) => Math.abs(a - raw)));
  const confidence: HeightConfidence = msl.length >= 6 && medAcc <= 10 && mad <= 4 ? 'good' : 'low';
  // Within GPS noise of the ground: assume standing on the ground.
  if (raw < Math.max(MIN_GROUND_M, 0.5 * medAcc)) return { heightM: DEFAULT_EYE_M, floor: 0, confidence, source: 'gps' };
  let h = Math.min(MAX_HEIGHT_M, raw);
  if (inp.buildingHeightM && inp.buildingHeightM > 0) h = Math.min(h, inp.buildingHeightM);
  return { heightM: h, floor: heightToFloor(h), confidence, source: 'gps' };
}

/** Collects altitude samples and produces estimates; the geoid model is loaded lazily on first need. */
export class HeightTracker {
  private samples: AltitudeSample[] = [];
  private undulation: number | null = null;
  private geoidLoading = false;
  buildingHeightM: number | undefined;

  constructor(
    private readonly platform: Platform = detectPlatform(),
    private readonly onReady?: () => void,
  ) {}

  /** Returns true when the sample was usable (altitude + acceptable accuracy). */
  add(lat: number, lon: number, altitude: number | null, accuracy: number | null, t = Date.now()): boolean {
    if (this.platform !== 'ios' && this.undulation === null && !this.geoidLoading) this.loadGeoid(lat, lon);
    if (altitude === null || accuracy === null || !Number.isFinite(altitude) || accuracy > MAX_ALT_ACCURACY_M) return false;
    this.samples.push({ altitude, accuracy, t });
    this.samples = this.samples.filter((s) => t - s.t <= SAMPLE_TTL_MS).slice(-MAX_SAMPLES);
    return true;
  }

  private loadGeoid(lat: number, lon: number): void {
    this.geoidLoading = true;
    import('./geoid')
      .then((g) => {
        this.undulation = g.geoidUndulation(lat, lon);
        this.onReady?.();
      })
      .catch(() => undefined)
      .finally(() => (this.geoidLoading = false));
  }

  estimate(groundElev: number | null, now = Date.now()): HeightEstimate {
    return estimateHeight({ samples: this.samples, groundElev, undulation: this.undulation, platform: this.platform, buildingHeightM: this.buildingHeightM, now });
  }
}
