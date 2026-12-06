/** Sun / moon daily paths and terrain-aware sunrise/sunset. */
import { angleDiff } from '../../geo/math';
import {
  SUN_SEMIDIAMETER,
  findCrossings,
  moonPosition,
  solarDayStartMs,
  sunPosition,
  sunTimes,
  type SkyPosition,
} from './astro';

const DAY_MS = 86_400_000;

export interface PathPoint {
  time: Date;
  /** Azimuth from true north, degrees. */
  az: number;
  /** Apparent altitude, degrees. */
  alt: number;
}

export interface PathOptions {
  /** Sample spacing, minutes (default 10). */
  stepMin?: number;
  /** Window start (default: start of the local solar day containing `date`). */
  start?: Date;
  /** Window length in hours (default 24). Both ends inclusive. */
  hours?: number;
}

function samplePath(
  fn: (d: Date, lat: number, lon: number) => SkyPosition,
  date: Date,
  lat: number,
  lon: number,
  opts: PathOptions,
): PathPoint[] {
  const step = (opts.stepMin ?? 10) * 60_000;
  const start = opts.start ? opts.start.getTime() : solarDayStartMs(date, lon);
  const end = start + (opts.hours ?? 24) * 3_600_000;
  const out: PathPoint[] = [];
  for (let t = start; t <= end + 1; t += step) {
    const time = new Date(t);
    const p = fn(time, lat, lon);
    out.push({ time, az: p.azimuth, alt: p.altitude });
  }
  return out;
}

/** Sun positions every 10 min over the local solar day (midnight to midnight). */
export function sunPath(date: Date, lat: number, lon: number, opts: PathOptions = {}): PathPoint[] {
  return samplePath(sunPosition, date, lat, lon, opts);
}

/** Moon positions every 10 min over the local solar day. */
export function moonPath(date: Date, lat: number, lon: number, opts: PathOptions = {}): PathPoint[] {
  return samplePath(moonPosition, date, lat, lon, opts);
}

/** Times (and altitude) at which the sun's azimuth passes `bearing` during the day. */
export function sunAtBearing(
  date: Date,
  lat: number,
  lon: number,
  bearing: number,
  opts: { includeBelowHorizon?: boolean } = {},
): { time: Date; az: number; alt: number }[] {
  const start = solarDayStartMs(date, lon);
  const d = (ms: number): number => angleDiff(sunPosition(new Date(ms), lat, lon).azimuth, bearing);
  const out: { time: Date; az: number; alt: number }[] = [];
  const step = 5 * 60_000;
  let t0 = start;
  let v0 = d(t0);
  for (; t0 < start + DAY_MS; t0 += step) {
    const t1 = t0 + step;
    const v1 = d(t1);
    // sign change away from the +-180 wrap
    if (v0 < 0 !== v1 < 0 && Math.abs(v0) < 90 && Math.abs(v1) < 90) {
      let a = t0;
      let b = t1;
      for (let i = 0; i < 24; i++) {
        const m = (a + b) / 2;
        if (d(m) < 0 === v0 < 0) a = m;
        else b = m;
      }
      const time = new Date((a + b) / 2);
      const p = sunPosition(time, lat, lon);
      if (opts.includeBelowHorizon || p.altitude > -SUN_SEMIDIAMETER) {
        out.push({ time, az: p.azimuth, alt: p.altitude });
      }
    }
    v0 = v1;
  }
  return out;
}

export interface TerrainEvent {
  time: Date;
  /** true: sun (upper limb) appears above the terrain; false: disappears behind it. */
  visible: boolean;
  az: number;
  alt: number;
}

/**
 * Every moment during the solar day when the sun's upper limb crosses the terrain horizon.
 * `horizonAlt(az)` returns the terrain horizon elevation (deg) at azimuth `az` (use 0 for flat).
 */
export function sunTerrainEvents(
  date: Date,
  lat: number,
  lon: number,
  horizonAlt: (az: number) => number,
  stepMin = 1,
): TerrainEvent[] {
  const start = solarDayStartMs(date, lon);
  // Positive when the upper limb is above the terrain.
  const margin = (ms: number): number => {
    const p = sunPosition(new Date(ms), lat, lon);
    return p.altitude + SUN_SEMIDIAMETER - horizonAlt(p.azimuth);
  };
  return findCrossings(margin, start, start + DAY_MS, stepMin * 60_000, 0).map((c) => {
    const p = sunPosition(c.time, lat, lon);
    return { time: c.time, visible: c.rising, az: p.azimuth, alt: p.altitude };
  });
}

export interface VisibleSunset {
  /** Moment the sun finally disappears behind terrain (null if it never does / never visible). */
  time: Date | null;
  az: number | null;
  alt: number | null;
  /** Astronomical (flat horizon) sunset for comparison, upper limb. */
  flatSunset: Date | null;
  /** How many minutes earlier than flat sunset the terrain hides the sun (>= 0 typically). */
  minutesEarlier: number | null;
}

/** Actual visible sunset: last visible->hidden transition of the day. */
export function visibleSunset(
  date: Date,
  lat: number,
  lon: number,
  horizonAlt: (az: number) => number,
): VisibleSunset {
  const events = sunTerrainEvents(date, lat, lon, horizonAlt);
  const last = [...events].reverse().find((e) => !e.visible);
  const flat = sunTimes(date, lat, lon).sunset;
  if (!last) return { time: null, az: null, alt: null, flatSunset: flat, minutesEarlier: null };
  return {
    time: last.time,
    az: last.az,
    alt: last.alt,
    flatSunset: flat,
    minutesEarlier: flat ? (flat.getTime() - last.time.getTime()) / 60_000 : null,
  };
}

/** Actual visible sunrise: first hidden->visible transition of the day. */
export function visibleSunrise(
  date: Date,
  lat: number,
  lon: number,
  horizonAlt: (az: number) => number,
): { time: Date | null; az: number | null; alt: number | null } {
  const first = sunTerrainEvents(date, lat, lon, horizonAlt).find((e) => e.visible);
  return first ? { time: first.time, az: first.az, alt: first.alt } : { time: null, az: null, alt: null };
}
