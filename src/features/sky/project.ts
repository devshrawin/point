/** Small pinhole projection helper (az/alt -> screen pixels). Self-contained. */
import { toRad } from '../../geo/math';

export interface ProjPose {
  /** Camera heading, degrees from true north. */
  heading: number;
  /** Camera elevation, degrees. */
  pitch: number;
  /** Rotation about the optical axis, degrees (right edge up = +). */
  roll: number;
}

export interface ProjCamera {
  /** Horizontal field of view across `width`, degrees. */
  hfovDeg: number;
  /** Viewport size in the units you want back (CSS px). */
  width: number;
  height: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
  /** True when in front of the camera AND inside the viewport. */
  onScreen: boolean;
  /** True when in front of the camera (x/y valid). */
  inFront: boolean;
}

/** Precompute the camera basis once per frame. */
export function makeProjector(pose: ProjPose, cam: ProjCamera): (azDeg: number, altDeg: number) => ScreenPoint {
  const h = toRad(pose.heading);
  const p = toRad(pose.pitch);
  const r = toRad(pose.roll);
  const fwd = [Math.sin(h) * Math.cos(p), Math.cos(h) * Math.cos(p), Math.sin(p)];
  const right0 = [Math.cos(h), -Math.sin(h), 0];
  const up0 = [-Math.sin(h) * Math.sin(p), -Math.cos(h) * Math.sin(p), Math.cos(p)];
  const cr = Math.cos(r);
  const sr = Math.sin(r);
  const right = right0.map((v, i) => v * cr + up0[i]! * sr);
  const up = up0.map((v, i) => v * cr - right0[i]! * sr);
  const f = cam.width / 2 / Math.tan(toRad(cam.hfovDeg) / 2);
  return (az, alt) => {
    const a = toRad(az);
    const e = toRad(alt);
    const d = [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)];
    const dot = (v: number[]): number => v[0]! * d[0]! + v[1]! * d[1]! + v[2]! * d[2]!;
    const z = dot(fwd);
    if (z <= 1e-6) return { x: NaN, y: NaN, onScreen: false, inFront: false };
    const x = cam.width / 2 + (f * dot(right)) / z;
    const y = cam.height / 2 - (f * dot(up)) / z;
    return { x, y, inFront: true, onScreen: x >= 0 && x <= cam.width && y >= 0 && y <= cam.height };
  };
}

export function project(az: number, alt: number, pose: ProjPose, cam: ProjCamera): ScreenPoint {
  return makeProjector(pose, cam)(az, alt);
}
