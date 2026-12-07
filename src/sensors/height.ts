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
  /** Diagnostics (GPS estimates only): raw median height above ground before ground/cap rules (m). */
  rawM?: number;
  /** Weighted vertical accuracy of the samples used (m). */
  accM?: number;
  /** Number of samples used. */
  used?: number;
  /** 'ellipsoid' when an iOS reading looked ellipsoidal and was geoid-corrected. */
  datum?: 'msl' | 'ellipsoid';
}

export interface AltitudeSample {
  /** coords.altitude as reported (datum depends on platform). */
  altitude: number;
  /** coords.altitudeAccuracy (m). */
  accuracy: number;
  t: number;
}

export const DEFAULT_EYE_M = 1.6;
/** Indoors iOS often reports 30-60 m vertical accuracy; such samples still help when weighted by 1/acc². */
export const MAX_ALT_ACCURACY_M = 60;
export const MIN_SAMPLES = 3;
export const MAX_SAMPLES = 15;
export const SAMPLE_TTL_MS = 90_000;
export const MAX_HEIGHT_M = 500;
const MIN_GROUND_M = 3;
/** Within this fraction of the (weighted) vertical accuracy the reading counts as "on the ground". */
const GROUND_ACC_FRACTION = 0.35;
/** iOS datum guard: heights this far below ground suggest an ellipsoidal (not MSL) altitude. */
export const IOS_DATUM_SUSPECT_M = -8;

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

/** Weighted median: the smallest value whose cumulative weight reaches half the total (averaged on an exact tie). */
export function weightedMedian(xs: readonly number[], ws: readonly number[]): number {
  const idx = xs.map((_, i) => i).sort((a, b) => xs[a]! - xs[b]!);
  const total = ws.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (let k = 0; k < idx.length; k++) {
    acc += ws[idx[k]!]!;
    if (Math.abs(acc - total / 2) < 1e-9 * total && k + 1 < idx.length) return (xs[idx[k]!]! + xs[idx[k + 1]!]!) / 2;
    if (acc >= total / 2) return xs[idx[k]!]!;
  }
  return xs[idx[idx.length - 1]!]!;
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
  /** Geoid undulation N at the position (needed when platform is not iOS; used on iOS by the datum guard); null = unknown. */
  undulation: number | null;
  platform: Platform;
  /** Optional OSM height of the building the user is in; caps the estimate. */
  buildingHeightM?: number;
  now?: number;
}

/** Usable samples: finite, accuracy within MAX_ALT_ACCURACY_M, not stale; newest MAX_SAMPLES. */
function usable(samples: readonly AltitudeSample[], now: number): AltitudeSample[] {
  return samples
    .filter((s) => Number.isFinite(s.altitude) && Number.isFinite(s.accuracy) && s.accuracy >= 0 && s.accuracy <= MAX_ALT_ACCURACY_M && now - s.t <= SAMPLE_TTL_MS)
    .slice(-MAX_SAMPLES);
}

/**
 * iOS datum guard: true when the iOS readings sit consistently well below the ground (at least 5 samples,
 * 80 % of them below IOS_DATUM_SUSPECT_M), which is what an ellipsoidal height looks like where N is very
 * negative (e.g. India, N ≈ −60…−100 m).
 */
export function iosDatumSuspect(heights: readonly number[]): boolean {
  return heights.length >= 5 && heights.filter((h) => h < IOS_DATUM_SUSPECT_M).length >= 0.8 * heights.length;
}

export function estimateHeight(inp: EstimateInput): HeightEstimate {
  const now = inp.now ?? Date.now();
  const good = usable(inp.samples, now);
  if (good.length < MIN_SAMPLES || inp.groundElev === null) return DEFAULT_ESTIMATE;
  const ios = inp.platform === 'ios';
  if (!ios && inp.undulation === null) return DEFAULT_ESTIMATE;
  const ground = inp.groundElev;
  let n = ios ? 0 : inp.undulation!;
  let alts = good.map((s) => s.altitude - n - ground);
  const ws = good.map((s) => 1 / Math.max(1, s.accuracy) ** 2);
  let raw = weightedMedian(alts, ws);
  let datum: 'msl' | 'ellipsoid' = 'msl';
  if (ios && inp.undulation !== null && iosDatumSuspect(alts) && raw - inp.undulation >= 0 && raw - inp.undulation <= MAX_HEIGHT_M) {
    n = inp.undulation;
    alts = alts.map((a) => a - n);
    raw = weightedMedian(alts, ws);
    datum = 'ellipsoid';
  }
  const wsum = ws.reduce((a, b) => a + b, 0);
  const accM = good.reduce((a, s, i) => a + s.accuracy * ws[i]!, 0) / wsum;
  const spread = weightedMedian(alts.map((a) => Math.abs(a - raw)), ws);
  const confidence: HeightConfidence = good.length >= 6 && accM <= 12 && spread <= 5 ? 'good' : 'low';
  const diag = { rawM: raw, accM, used: good.length, datum };
  // Within GPS noise of the ground: assume standing on the ground.
  if (raw < Math.max(MIN_GROUND_M, GROUND_ACC_FRACTION * accM)) return { heightM: DEFAULT_EYE_M, floor: 0, confidence, source: 'gps', ...diag };
  let h = Math.min(MAX_HEIGHT_M, raw);
  if (inp.buildingHeightM && inp.buildingHeightM > 0) h = Math.min(h, inp.buildingHeightM);
  return { heightM: h, floor: heightToFloor(h), confidence, source: 'gps', ...diag };
}

/** Readouts for "Technical details". */
export interface HeightDiag {
  /** Last coords.altitude as reported (m; datum per platform), null if the device gave none. */
  altitude: number | null;
  /** Last coords.altitudeAccuracy (m). */
  accuracy: number | null;
  /** Samples currently kept (usable accuracy) / fixes received with an altitude in total. */
  kept: number;
  received: number;
  undulation: number | null;
}

/** Collects altitude samples and produces estimates; the geoid model is loaded lazily on first need. */
export class HeightTracker {
  private samples: AltitudeSample[] = [];
  private undulation: number | null = null;
  private geoidLoading = false;
  private last: { lat: number; lon: number; altitude: number | null; accuracy: number | null } | null = null;
  private received = 0;
  buildingHeightM: number | undefined;

  constructor(
    private readonly platform: Platform = detectPlatform(),
    private readonly onReady?: () => void,
  ) {}

  /** Returns true when the sample was usable (altitude + acceptable accuracy). */
  add(lat: number, lon: number, altitude: number | null, accuracy: number | null, t = Date.now()): boolean {
    this.last = { lat, lon, altitude, accuracy };
    if (this.platform !== 'ios' && this.undulation === null && !this.geoidLoading) this.loadGeoid(lat, lon);
    if (altitude === null || !Number.isFinite(altitude)) return false;
    this.received++;
    if (accuracy === null || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > MAX_ALT_ACCURACY_M) return false; // iOS reports -1 for an invalid altitude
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
    const est = estimateHeight({ samples: this.samples, groundElev, undulation: this.undulation, platform: this.platform, buildingHeightM: this.buildingHeightM, now });
    // iOS datum guard: readings consistently below ground → load the geoid (lazily, iOS only in this case) and re-check.
    if (this.platform === 'ios' && this.undulation === null && !this.geoidLoading && this.last && groundElev !== null) {
      const heights = usable(this.samples, now).map((s) => s.altitude - groundElev);
      if (iosDatumSuspect(heights)) this.loadGeoid(this.last.lat, this.last.lon);
    }
    return est;
  }

  diag(): HeightDiag {
    return { altitude: this.last?.altitude ?? null, accuracy: this.last?.accuracy ?? null, kept: this.samples.length, received: this.received, undulation: this.undulation };
  }
}
