/** Queries on a computed horizon: interpolation, sky visibility, skyline peaks, sunset/sunrise. */
import { destination, norm360, type LatLon } from '../../geo/math';
import { SUN_SEMIDIAMETER, sunPosition, sunTerrainEvents, sunTimes, visibleSunrise, visibleSunset, type VisibleSunset } from '../sky';
import type { Poi } from '../ar/pois';
import type { HorizonProfile } from './profile';

/** Horizon elevation angle (deg) at azimuth, linearly interpolated, wrapping at 360. */
export function horizonAlt(h: HorizonProfile, az: number): number {
  const f = norm360(az) / h.azStepDeg;
  const i0 = Math.floor(f) % h.count;
  const i1 = (i0 + 1) % h.count;
  const t = f - Math.floor(f);
  return h.angles[i0]! * (1 - t) + h.angles[i1]! * t;
}

/** Callback form for sky module (`visibleSunset(date, lat, lon, cb)`). */
export function makeHorizonAlt(h: HorizonProfile): (az: number) => number {
  return (az) => horizonAlt(h, az);
}

/** True when an object at (az, alt) is hidden behind terrain. */
export function isBelowHorizon(h: HorizonProfile, az: number, alt: number): boolean {
  return alt < horizonAlt(h, az);
}

/** Position of the horizon-defining point at sample index i. */
export function horizonPoint(h: HorizonProfile, i: number): LatLon {
  return destination({ lat: h.lat, lon: h.lon }, i * h.azStepDeg, h.dists[i]!);
}

const M_PER_DEG = 111195;

function approxDist(a: LatLon, b: LatLon): number {
  const dy = (a.lat - b.lat) * M_PER_DEG;
  const dx = (a.lon - b.lon) * M_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/** Match radius at sample i: the caller's tolerance, but never less than the ray spacing there (1 deg is ~870 m at 50 km). */
const tolAt = (h: HorizonProfile, i: number, tolM: number): number => Math.max(tolM, h.dists[i]! * ((h.azStepDeg * Math.PI) / 180));

export interface SkylinePeak {
  poi: Poi;
  az: number;
  alt: number;
  /** Distance from the horizon-defining point to the POI, m. */
  offsetM: number;
}

/** POI forming the skyline at `az` (nearest within `tolM` of the horizon point), or null. */
export function peakOnHorizon(h: HorizonProfile, az: number, pois: readonly Poi[], tolM = 300): SkylinePeak | null {
  const f = norm360(az) / h.azStepDeg;
  const i0 = Math.floor(f) % h.count;
  const idx = i0 === Math.round(f) % h.count ? [i0] : [i0, (i0 + 1) % h.count];
  let best: SkylinePeak | null = null;
  for (const i of idx) {
    const p = horizonPoint(h, i);
    for (const poi of pois) {
      const o = approxDist(p, poi);
      if (o <= tolAt(h, i, tolM) && (!best || o < best.offsetM)) {
        best = { poi, az: i * h.azStepDeg, alt: h.angles[i]!, offsetM: o };
      }
    }
  }
  return best;
}

/** All distinct POIs that form the skyline anywhere around the circle (one entry per POI, closest match). */
export function skylinePeaks(h: HorizonProfile, pois: readonly Poi[], tolM = 300): SkylinePeak[] {
  const best = new Map<string, SkylinePeak>();
  for (let i = 0; i < h.count; i++) {
    const p = horizonPoint(h, i);
    for (const poi of pois) {
      const o = approxDist(p, poi);
      if (o > tolAt(h, i, tolM)) continue;
      const cur = best.get(poi.id);
      if (!cur || o < cur.offsetM) best.set(poi.id, { poi, az: i * h.azStepDeg, alt: h.angles[i]!, offsetM: o });
    }
  }
  return [...best.values()].sort((a, b) => a.az - b.az);
}

/** True when the sun's upper limb never clears the terrain horizon during the solar day. */
export function sunNeverVisible(h: HorizonProfile, date: Date): boolean {
  const alt = makeHorizonAlt(h);
  if (sunTerrainEvents(date, h.lat, h.lon, alt).length) return false;
  const noon = sunTimes(date, h.lat, h.lon);
  const p = sunPosition(noon.solarNoon, h.lat, h.lon);
  return p.altitude + SUN_SEMIDIAMETER <= alt(p.azimuth);
}

export type TerrainSunsetResult = VisibleSunset & { neverVisible?: boolean };

export function terrainSunset(h: HorizonProfile, date: Date): TerrainSunsetResult {
  const r: TerrainSunsetResult = visibleSunset(date, h.lat, h.lon, makeHorizonAlt(h));
  if (!r.time && sunNeverVisible(h, date)) r.neverVisible = true;
  return r;
}

export interface TerrainSunrise {
  time: Date | null;
  az: number | null;
  alt: number | null;
  flatSunrise: Date | null;
  /** Minutes later than the flat-horizon sunrise. */
  minutesLate: number | null;
  /** Sun never clears the terrain today. */
  neverVisible?: boolean;
}

export function terrainSunrise(h: HorizonProfile, date: Date): TerrainSunrise {
  const r = visibleSunrise(date, h.lat, h.lon, makeHorizonAlt(h));
  const flat = sunTimes(date, h.lat, h.lon).sunrise;
  return {
    ...r,
    flatSunrise: flat,
    minutesLate: r.time && flat ? (r.time.getTime() - flat.getTime()) / 60_000 : null,
    ...(!r.time && sunNeverVisible(h, date) ? { neverVisible: true } : {}),
  };
}

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** e.g. "Sun sets behind ridge at 18:42 (12 min early)"; local time of the device. */
export function sunsetText(s: TerrainSunsetResult): string {
  if (s.neverVisible) return 'Sun stays behind terrain today';
  if (!s.time) return s.flatSunset ? `Sun sets at ${hhmm(s.flatSunset)}` : 'No sunset today';
  const early = s.minutesEarlier ?? 0;
  if (early < 1) return `Sun sets at ${hhmm(s.time)}`;
  return `Sun sets behind ridge at ${hhmm(s.time)} (${Math.round(early)} min early)`;
}

export function sunriseText(r: TerrainSunrise): string {
  if (r.neverVisible) return 'Sun stays behind terrain today';
  if (!r.time) return r.flatSunrise ? `Sun rises at ${hhmm(r.flatSunrise)}` : 'No sunrise today';
  const late = r.minutesLate ?? 0;
  if (late < 1) return `Sun rises at ${hhmm(r.time)}`;
  return `Sun rises over ridge at ${hhmm(r.time)} (${Math.round(late)} min late)`;
}
