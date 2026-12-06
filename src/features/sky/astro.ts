/**
 * Sun & moon ephemeris (no dependencies).
 *
 * Sun: NOAA / Meeus low-precision series (apparent longitude, nutation-corrected obliquity),
 *      good to ~0.01 deg.
 * Moon: Meeus ch. 47 truncated series (13 longitude, 10 latitude, 14 distance terms) plus
 *       topocentric parallax (Meeus ch. 40), good to ~0.1 deg.
 *
 * Conventions: azimuth is degrees clockwise from TRUE north [0,360); altitude in degrees.
 * `altitude` includes atmospheric refraction (what you see); `geometricAltitude` does not.
 * UTC is treated as TT/UT1 (delta-T ~ 70 s is ignored: < 0.002 deg for the sun).
 */
import { norm360, toDeg, toRad } from '../../geo/math';

const DAY_MS = 86_400_000;
const AU_KM = 149_597_870.7;
const EARTH_EQ_RADIUS_KM = 6378.14;

/** Geometric altitude of the sun's centre at sunrise/sunset (refraction 34' + semi-diameter 16'). */
export const SUNRISE_ALT = -0.833;
export const CIVIL_TWILIGHT_ALT = -6;
export const NAUTICAL_TWILIGHT_ALT = -12;
export const ASTRONOMICAL_TWILIGHT_ALT = -18;
/** Sun altitude bounding the photographers' "golden hour". */
export const GOLDEN_HOUR_ALT = 6;
/** Mean apparent semi-diameter of the sun, degrees. */
export const SUN_SEMIDIAMETER = 0.2666;

export interface SkyPosition {
  /** Degrees clockwise from true north, [0,360). */
  azimuth: number;
  /** Apparent altitude (refraction included), degrees. */
  altitude: number;
  /** Altitude without refraction, degrees. */
  geometricAltitude: number;
  /** Distance to the body in km. */
  distanceKm: number;
}

const sin = (d: number): number => Math.sin(toRad(d));
const cos = (d: number): number => Math.cos(toRad(d));

/** Julian date of a JS Date (UTC). */
export function julianDate(date: Date): number {
  return date.getTime() / DAY_MS + 2440587.5;
}

/** Days since J2000.0. */
const daysSinceJ2000 = (date: Date): number => julianDate(date) - 2451545.0;

/** Greenwich mean sidereal time in degrees. */
export function gmstDeg(date: Date): number {
  const d = daysSinceJ2000(date);
  const T = d / 36525;
  return norm360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T);
}

/**
 * Saemundsson refraction for a TRUE altitude (deg) -> refraction in degrees.
 * Faded to zero between -1 and -5 deg to stay continuous and finite.
 */
export function refraction(trueAltDeg: number): number {
  const r = (h: number): number => 1.02 / Math.tan(toRad(h + 10.3 / (h + 5.11))) / 60;
  if (trueAltDeg >= -1) return r(trueAltDeg);
  if (trueAltDeg <= -5) return 0;
  return (r(-1) * (trueAltDeg + 5)) / 4;
}

export interface Equatorial {
  /** Right ascension, degrees [0,360). */
  ra: number;
  /** Declination, degrees. */
  dec: number;
}

/** Hour angle + declination -> geometric azimuth (from north) and altitude. */
function toHorizontal(hDeg: number, decDeg: number, latDeg: number): { az: number; alt: number } {
  const sinAlt = sin(latDeg) * sin(decDeg) + cos(latDeg) * cos(decDeg) * cos(hDeg);
  const alt = toDeg(Math.asin(Math.max(-1, Math.min(1, sinAlt))));
  const az =
    toDeg(Math.atan2(sin(hDeg), cos(hDeg) * sin(latDeg) - Math.tan(toRad(decDeg)) * cos(latDeg))) + 180;
  return { az: norm360(az), alt };
}

// ---------------------------------------------------------------- sun

export interface SunCoords extends Equatorial {
  /** Apparent ecliptic longitude, degrees. */
  eclLon: number;
  /** Distance in AU. */
  distanceAU: number;
}

export function sunCoords(date: Date): SunCoords {
  const T = daysSinceJ2000(date) / 36525;
  const L0 = norm360(280.46646 + 36000.76983 * T + 0.0003032 * T * T);
  const M = norm360(357.52911 + 35999.05029 * T - 0.0001537 * T * T);
  const e = 0.016708634 - 0.000042037 * T;
  const C = (1.914602 - 0.004817 * T) * sin(M) + (0.019993 - 0.000101 * T) * sin(2 * M) + 0.000289 * sin(3 * M);
  const trueLon = L0 + C;
  const nu = M + C;
  const R = (1.000001018 * (1 - e * e)) / (1 + e * cos(nu));
  const omega = 125.04 - 1934.136 * T;
  const lambda = trueLon - 0.00569 - 0.00478 * sin(omega);
  const eps = 23.439291 - 0.0130042 * T + 0.00256 * cos(omega);
  const ra = norm360(toDeg(Math.atan2(cos(eps) * sin(lambda), cos(lambda))));
  const dec = toDeg(Math.asin(sin(eps) * sin(lambda)));
  return { ra, dec, eclLon: norm360(lambda), distanceAU: R };
}

export function sunPosition(date: Date, lat: number, lon: number): SkyPosition {
  const s = sunCoords(date);
  const H = gmstDeg(date) + lon - s.ra;
  const { az, alt } = toHorizontal(H, s.dec, lat);
  return {
    azimuth: az,
    altitude: alt + refraction(alt),
    geometricAltitude: alt,
    distanceKm: s.distanceAU * AU_KM,
  };
}

// ---------------------------------------------------------------- moon

export interface MoonCoords extends Equatorial {
  eclLon: number;
  eclLat: number;
  distanceKm: number;
}

export function moonCoords(date: Date): MoonCoords {
  const T = daysSinceJ2000(date) / 36525;
  const Lp = 218.3164477 + 481267.88123421 * T;
  const D = 297.8501921 + 445267.1114034 * T;
  const Ms = 357.5291092 + 35999.0502909 * T;
  const Mp = 134.9633964 + 477198.8675055 * T;
  const F = 93.272095 + 483202.0175233 * T;

  const lonTerms =
    6.288774 * sin(Mp) +
    1.274027 * sin(2 * D - Mp) +
    0.658314 * sin(2 * D) +
    0.213618 * sin(2 * Mp) -
    0.185116 * sin(Ms) -
    0.114332 * sin(2 * F) +
    0.058793 * sin(2 * D - 2 * Mp) +
    0.057066 * sin(2 * D - Ms - Mp) +
    0.053322 * sin(2 * D + Mp) +
    0.045758 * sin(2 * D - Ms) -
    0.040923 * sin(Ms - Mp) -
    0.03472 * sin(D) -
    0.030383 * sin(Ms + Mp);
  const latTerms =
    5.128122 * sin(F) +
    0.280602 * sin(Mp + F) +
    0.277693 * sin(Mp - F) +
    0.173237 * sin(2 * D - F) +
    0.055413 * sin(2 * D - Mp + F) +
    0.046271 * sin(2 * D - Mp - F) +
    0.032573 * sin(2 * D + F) +
    0.017198 * sin(2 * Mp + F) +
    0.009266 * sin(2 * D + Mp - F) +
    0.008822 * sin(2 * Mp - F);
  const distanceKm =
    385000.56 -
    20905.355 * cos(Mp) -
    3699.111 * cos(2 * D - Mp) -
    2955.968 * cos(2 * D) -
    569.925 * cos(2 * Mp) +
    48.888 * cos(Ms) -
    3.149 * cos(2 * F) +
    246.158 * cos(2 * D - 2 * Mp) -
    152.138 * cos(2 * D - Ms - Mp) -
    170.733 * cos(2 * D + Mp) -
    204.586 * cos(2 * D - Ms) -
    129.62 * cos(Ms - Mp) +
    108.743 * cos(D) +
    104.755 * cos(Ms + Mp);

  const eclLon = norm360(Lp + lonTerms);
  const eclLat = latTerms;
  const eps = 23.439291 - 0.0130042 * T;
  const ra = norm360(
    toDeg(Math.atan2(sin(eclLon) * cos(eps) - Math.tan(toRad(eclLat)) * sin(eps), cos(eclLon))),
  );
  const dec = toDeg(Math.asin(sin(eclLat) * cos(eps) + cos(eclLat) * sin(eps) * sin(eclLon)));
  return { ra, dec, eclLon, eclLat, distanceKm };
}

/** Topocentric moon position (parallax-corrected, up to ~1 deg lower than geocentric). */
export function moonPosition(date: Date, lat: number, lon: number): SkyPosition {
  const m = moonCoords(date);
  const H = toRad(gmstDeg(date) + lon - m.ra);
  const dec = toRad(m.dec);
  const u = Math.atan(0.99664719 * Math.tan(toRad(lat)));
  const rhoSin = 0.99664719 * Math.sin(u);
  const rhoCos = Math.cos(u);
  const sinPi = EARTH_EQ_RADIUS_KM / m.distanceKm;
  const dRa = Math.atan2(-rhoCos * sinPi * Math.sin(H), Math.cos(dec) - rhoCos * sinPi * Math.cos(H));
  const decT = Math.atan2(
    (Math.sin(dec) - rhoSin * sinPi) * Math.cos(dRa),
    Math.cos(dec) - rhoCos * sinPi * Math.cos(H),
  );
  const { az, alt } = toHorizontal(toDeg(H - dRa), toDeg(decT), lat);
  return {
    azimuth: az,
    altitude: alt + refraction(alt),
    geometricAltitude: alt,
    distanceKm: m.distanceKm,
  };
}

export type MoonPhaseName =
  | 'New Moon'
  | 'Waxing Crescent'
  | 'First Quarter'
  | 'Waxing Gibbous'
  | 'Full Moon'
  | 'Waning Gibbous'
  | 'Last Quarter'
  | 'Waning Crescent';

export interface MoonIllumination {
  /** Illuminated fraction of the disc, 0..1. */
  fraction: number;
  /** Cycle position 0..1 (0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter). */
  phase: number;
  phaseName: MoonPhaseName;
  waxing: boolean;
  /** Approximate age in days since new moon. */
  ageDays: number;
}

export function moonPhaseName(phase: number): MoonPhaseName {
  const p = ((phase % 1) + 1) % 1;
  if (p < 0.03 || p >= 0.97) return 'New Moon';
  if (p < 0.22) return 'Waxing Crescent';
  if (p < 0.28) return 'First Quarter';
  if (p < 0.47) return 'Waxing Gibbous';
  if (p < 0.53) return 'Full Moon';
  if (p < 0.72) return 'Waning Gibbous';
  if (p < 0.78) return 'Last Quarter';
  return 'Waning Crescent';
}

export function moonIllumination(date: Date): MoonIllumination {
  const m = moonCoords(date);
  const s = sunCoords(date);
  const sunKm = s.distanceAU * AU_KM;
  const elong = toDeg(Math.acos(cos(m.eclLat) * cos(m.eclLon - s.eclLon)));
  const incidence = Math.atan2(sunKm * sin(elong), m.distanceKm - sunKm * cos(elong));
  const fraction = (1 + Math.cos(incidence)) / 2;
  const phase = norm360(m.eclLon - s.eclLon) / 360;
  return { fraction, phase, phaseName: moonPhaseName(phase), waxing: phase < 0.5, ageDays: phase * 29.530588 };
}

// ---------------------------------------------------------------- time search

export interface Crossing {
  time: Date;
  rising: boolean;
}

/** Start (ms) of the local MEAN SOLAR day containing `date` at longitude `lon` (solar midnight +-16 min). */
export function solarDayStartMs(date: Date, lon: number): number {
  const off = (lon / 15) * 3_600_000;
  return Math.floor((date.getTime() + off) / DAY_MS) * DAY_MS - off;
}

/** Find every crossing of `f(t) == threshold` in [startMs, endMs] using a scan + bisection. */
export function findCrossings(
  f: (ms: number) => number,
  startMs: number,
  endMs: number,
  stepMs: number,
  threshold: number,
): Crossing[] {
  const out: Crossing[] = [];
  let t0 = startMs;
  let v0 = f(t0) - threshold;
  while (t0 < endMs) {
    const t1 = Math.min(t0 + stepMs, endMs);
    const v1 = f(t1) - threshold;
    if ((v0 < 0) !== (v1 < 0)) {
      let a = t0;
      let b = t1;
      for (let i = 0; i < 24; i++) {
        const mid = (a + b) / 2;
        if (f(mid) - threshold < 0 === v0 < 0) a = mid;
        else b = mid;
      }
      out.push({ time: new Date((a + b) / 2), rising: v1 >= 0 });
    }
    t0 = t1;
    v0 = v1;
  }
  return out;
}

const SCAN_STEP = 10 * 60_000;

export interface SunTimes {
  /** Start of the solar day these times belong to. */
  dayStart: Date;
  solarNoon: Date;
  /** Geometric altitude of the sun at solar noon, degrees. */
  solarNoonAltitude: number;
  sunrise: Date | null;
  sunset: Date | null;
  civilDawn: Date | null;
  civilDusk: Date | null;
  nauticalDawn: Date | null;
  nauticalDusk: Date | null;
  astronomicalDawn: Date | null;
  astronomicalDusk: Date | null;
  /** Morning golden hour spans sunrise -> this. */
  goldenHourMorningEnd: Date | null;
  /** Evening golden hour spans this -> sunset. */
  goldenHourEveningStart: Date | null;
  /** Set when the sun never crosses the sunrise altitude on this day. */
  polar: 'day' | 'night' | null;
}

export function sunTimes(date: Date, lat: number, lon: number): SunTimes {
  const start = solarDayStartMs(date, lon);
  const end = start + DAY_MS;
  const alt = (ms: number): number => sunPosition(new Date(ms), lat, lon).geometricAltitude;

  // Solar noon = altitude maximum (ternary search around local mean noon).
  let a = start + 9 * 3_600_000;
  let b = start + 15 * 3_600_000;
  for (let i = 0; i < 50; i++) {
    const m1 = a + (b - a) / 3;
    const m2 = b - (b - a) / 3;
    if (alt(m1) < alt(m2)) a = m1;
    else b = m2;
  }
  const noonMs = (a + b) / 2;

  const pair = (threshold: number): [Date | null, Date | null] => {
    const c = findCrossings(alt, start, end, SCAN_STEP, threshold);
    return [c.find((x) => x.rising)?.time ?? null, c.find((x) => !x.rising)?.time ?? null];
  };
  const [sunrise, sunset] = pair(SUNRISE_ALT);
  const [civilDawn, civilDusk] = pair(CIVIL_TWILIGHT_ALT);
  const [nauticalDawn, nauticalDusk] = pair(NAUTICAL_TWILIGHT_ALT);
  const [astronomicalDawn, astronomicalDusk] = pair(ASTRONOMICAL_TWILIGHT_ALT);
  const [goldenHourMorningEnd, goldenHourEveningStart] = pair(GOLDEN_HOUR_ALT);
  const noonAlt = alt(noonMs);
  return {
    dayStart: new Date(start),
    solarNoon: new Date(noonMs),
    solarNoonAltitude: noonAlt,
    sunrise,
    sunset,
    civilDawn,
    civilDusk,
    nauticalDawn,
    nauticalDusk,
    astronomicalDawn,
    astronomicalDusk,
    goldenHourMorningEnd,
    goldenHourEveningStart,
    polar: sunrise || sunset ? null : noonAlt > SUNRISE_ALT ? 'day' : 'night',
  };
}

export interface MoonTimes {
  rise: Date | null;
  set: Date | null;
  /** Set when the moon neither rises nor sets within the solar day. */
  alwaysUp: boolean;
  alwaysDown: boolean;
}

/** Moonrise/moonset within the local solar day (either may be null: the moon rises ~50 min later each day). */
export function moonTimes(date: Date, lat: number, lon: number): MoonTimes {
  const start = solarDayStartMs(date, lon);
  const alt = (ms: number): number => moonPosition(new Date(ms), lat, lon).geometricAltitude;
  const c = findCrossings(alt, start, start + DAY_MS, SCAN_STEP, SUNRISE_ALT);
  const rise = c.find((x) => x.rising)?.time ?? null;
  const set = c.find((x) => !x.rising)?.time ?? null;
  const up = !rise && !set && alt(start + DAY_MS / 2) > SUNRISE_ALT;
  return { rise, set, alwaysUp: up, alwaysDown: !rise && !set && !up };
}
