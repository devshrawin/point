/**
 * Compass / pitch calibration against a known direction (the sun, or a landmark).
 *
 * Offsets are ADDITIVE: corrected = raw + offset (heading wrapped to [0,360)).
 */
import { angleDiff, bearingTo, haversine, type LatLon } from '../../geo/math';
import { sunPosition } from './astro';

/**
 * UI text that MUST accompany any sun-calibration control.
 * Never encourage looking at the sun.
 */
export const SUN_SAFETY_WARNING =
  'Never look directly at the sun, and do not stare at it through the camera. ' +
  "Aim using the screen only: point the phone toward the sun and line up the crosshair with the sun's " +
  'glow on the screen, or with the point where the phone\'s shadow is smallest. Tap as soon as it lines up, then look away.';

export const MIN_SUN_ALTITUDE = 2;
export const MAX_PITCH_MISMATCH = 10;
export const MIN_KNOWN_POINT_DISTANCE = 100;

export type CalibrationRejection =
  | 'invalid-input'
  | 'sun-too-low'
  | 'pitch-mismatch'
  | 'point-too-close';

export type SunCalibration =
  | { ok: true; headingOffset: number; pitchOffset: number }
  | { ok: false; reason: CalibrationRejection; message: string };

export type PointCalibration =
  | { ok: true; headingOffset: number; bearing: number; distance: number }
  | { ok: false; reason: CalibrationRejection; message: string };

const finite = (...v: number[]): boolean => v.every((x) => Number.isFinite(x));

/**
 * @param measured raw sensor heading & pitch while the crosshair is on the sun
 * @param sun      true sun azimuth / apparent altitude at that moment
 */
export function calibrateOnSun(
  measured: { heading: number; pitch: number },
  sun: { az: number; alt: number },
): SunCalibration {
  if (!finite(measured.heading, measured.pitch, sun.az, sun.alt)) {
    return { ok: false, reason: 'invalid-input', message: 'Sensor data unavailable.' };
  }
  if (sun.alt <= MIN_SUN_ALTITUDE) {
    return {
      ok: false,
      reason: 'sun-too-low',
      message: `The sun is too low (${sun.alt.toFixed(1)}°). Calibrate when it is above ${MIN_SUN_ALTITUDE}°, or use a landmark.`,
    };
  }
  const pitchOffset = sun.alt - measured.pitch;
  if (Math.abs(pitchOffset) > MAX_PITCH_MISMATCH) {
    return {
      ok: false,
      reason: 'pitch-mismatch',
      message: `Phone tilt (${measured.pitch.toFixed(0)}°) does not match the sun's height (${sun.alt.toFixed(0)}°). Re-aim at the sun's glow and try again.`,
    };
  }
  return { ok: true, headingOffset: angleDiff(sun.az, measured.heading), pitchOffset };
}

/** Convenience: look up the sun for `date` at the user's position, then calibrate. */
export function calibrateOnSunAt(
  date: Date,
  user: LatLon,
  measured: { heading: number; pitch: number },
): SunCalibration {
  const p = sunPosition(date, user.lat, user.lon);
  return calibrateOnSun(measured, { az: p.azimuth, alt: p.altitude });
}

/** Calibrate heading by pointing at a landmark of known position. */
export function calibrateOnKnownPoint(
  user: LatLon,
  measuredHeading: number,
  known: LatLon,
  minDistance = MIN_KNOWN_POINT_DISTANCE,
): PointCalibration {
  if (!finite(user.lat, user.lon, known.lat, known.lon, measuredHeading)) {
    return { ok: false, reason: 'invalid-input', message: 'Position or heading unavailable.' };
  }
  const distance = haversine(user, known);
  if (distance < minDistance) {
    return {
      ok: false,
      reason: 'point-too-close',
      message: `Landmark is only ${Math.round(distance)} m away; pick one at least ${minDistance} m away.`,
    };
  }
  const bearing = bearingTo(user, known);
  return { ok: true, headingOffset: angleDiff(bearing, measuredHeading), bearing, distance };
}
