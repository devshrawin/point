/** Height measurement by clinometer angles, plus a tiny step state machine. */
import { EARTH_RADIUS, REFRACTION_K, toDeg, toRad } from '../../geo/math';

export type HeightResult =
  | { ok: true; height: number }
  | { ok: false; reason: 'invalid-input' | 'top-below-base' | 'beyond-horizon'; message: string };

/** Beyond this horizontal distance the Earth-curvature model is used. */
export const CURVATURE_THRESHOLD = 1000;

/**
 * Object height from horizontal (ground) distance `distance` m and pitch angles (deg above
 * horizontal) to its base and top. Flat model: D*(tan top - tan base). For D > 1 km the
 * exact spherical solution (effective radius R/(1-k) for refraction) is used.
 */
export function heightFromAngles(distance: number, basePitchDeg: number, topPitchDeg: number): HeightResult {
  if (![distance, basePitchDeg, topPitchDeg].every(Number.isFinite) || distance <= 0) {
    return { ok: false, reason: 'invalid-input', message: 'Need a positive distance and two angles.' };
  }
  if (topPitchDeg <= basePitchDeg) {
    return { ok: false, reason: 'top-below-base', message: 'The top must be aimed higher than the base.' };
  }
  const tb = Math.tan(toRad(basePitchDeg));
  const tt = Math.tan(toRad(topPitchDeg));
  if (distance <= CURVATURE_THRESHOLD) return { ok: true, height: distance * (tt - tb) };

  // Observer at (0,Re); object on the sphere at arc angle th. Radius of the point seen at
  // elevation e: r = Re / (cos th - sin th tan e). Height = r_top - r_base.
  const Re = EARTH_RADIUS / (1 - REFRACTION_K);
  const th = distance / Re;
  const dTop = Math.cos(th) - Math.sin(th) * tt;
  const dBase = Math.cos(th) - Math.sin(th) * tb;
  if (dTop <= 0 || dBase <= 0) {
    return { ok: false, reason: 'beyond-horizon', message: 'Target is beyond the geometric horizon.' };
  }
  return { ok: true, height: Re / dTop - Re / dBase };
}

/** Distance (m) to an object of known height that subtends `angularSizeDeg` (centred, perpendicular). */
export function distanceFromAngularSize(heightM: number, angularSizeDeg: number): number | null {
  if (!(heightM > 0) || !(angularSizeDeg > 0) || angularSizeDeg >= 180) return null;
  return heightM / (2 * Math.tan(toRad(angularSizeDeg) / 2));
}

/** Distance (m) to an object of known height from pitch angles to its base and top. */
export function distanceFromPitches(heightM: number, basePitchDeg: number, topPitchDeg: number): number | null {
  const k = Math.tan(toRad(topPitchDeg)) - Math.tan(toRad(basePitchDeg));
  if (!(heightM > 0) || !(k > 0)) return null;
  return heightM / k;
}

/** Angular size (deg) an object of `heightM` subtends at `distance`. */
export function angularSize(heightM: number, distance: number): number {
  return toDeg(2 * Math.atan(heightM / (2 * distance)));
}

// ------------------------------------------------------------------ session

export type HeightStep = 'idle' | 'aim-base' | 'aim-top' | 'result';

export interface HeightState {
  step: HeightStep;
  distance: number | null;
  basePitch: number | null;
  topPitch: number | null;
  result: HeightResult | null;
}

export type HeightEvent =
  | { type: 'start'; distance: number }
  | { type: 'capture'; pitch: number }
  | { type: 'back' }
  | { type: 'reset' };

export const initialHeightState: HeightState = {
  step: 'idle',
  distance: null,
  basePitch: null,
  topPitch: null,
  result: null,
};

/** Pure transition function. */
export function reduceHeight(s: HeightState, e: HeightEvent): HeightState {
  switch (e.type) {
    case 'start':
      if (!Number.isFinite(e.distance) || e.distance <= 0) return s;
      return { step: 'aim-base', distance: e.distance, basePitch: null, topPitch: null, result: null };
    case 'capture':
      if (!Number.isFinite(e.pitch)) return s;
      if (s.step === 'aim-base') return { ...s, step: 'aim-top', basePitch: e.pitch };
      if (s.step === 'aim-top' && s.distance !== null && s.basePitch !== null) {
        return {
          ...s,
          step: 'result',
          topPitch: e.pitch,
          result: heightFromAngles(s.distance, s.basePitch, e.pitch),
        };
      }
      return s;
    case 'back':
      if (s.step === 'aim-top') return { ...s, step: 'aim-base', basePitch: null };
      if (s.step === 'result') return { ...s, step: 'aim-top', topPitch: null, result: null };
      return s;
    case 'reset':
      return initialHeightState;
  }
}

export interface HeightSessionCallbacks {
  onChange?: (state: HeightState) => void;
  onResult?: (result: HeightResult) => void;
}

export interface HeightSession {
  getState(): HeightState;
  /** Begin: "aim at base". */
  start(distance: number): void;
  /** Record the current pitch for the current step ("aim at base" -> "aim at top" -> result). */
  capture(pitchDeg: number): void;
  back(): void;
  reset(): void;
}

export function createHeightSession(cb: HeightSessionCallbacks = {}): HeightSession {
  let state = initialHeightState;
  const dispatch = (e: HeightEvent): void => {
    const next = reduceHeight(state, e);
    if (next === state) return;
    state = next;
    cb.onChange?.(state);
    if (e.type === 'capture' && state.step === 'result' && state.result) cb.onResult?.(state.result);
  };
  return {
    getState: () => state,
    start: (distance) => dispatch({ type: 'start', distance }),
    capture: (pitch) => dispatch({ type: 'capture', pitch }),
    back: () => dispatch({ type: 'back' }),
    reset: () => dispatch({ type: 'reset' }),
  };
}
