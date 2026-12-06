import { bearingTo, curvatureDrop, haversine, toDeg, toRad } from '../../geo/math';
import type { Aircraft, CameraInfo, Observer, Pose } from './types';

export interface Geo {
  groundDist: number;
  slant: number;
  /** Degrees clockwise from north, [0, 360). */
  azimuth: number;
  /** Degrees above the horizon, curvature/refraction corrected. */
  elevation: number;
}

export function observe(obs: Observer, ac: Pick<Aircraft, 'lat' | 'lon' | 'altM'>): Geo {
  const groundDist = haversine(obs, ac);
  const dh = ac.altM - obs.eyeElev;
  const slant = Math.hypot(groundDist, dh);
  const azimuth = bearingTo(obs, ac);
  const elevation = toDeg(Math.atan2(dh - curvatureDrop(groundDist), groundDist));
  return { groundDist, slant, azimuth, elevation };
}

export interface Projection {
  x: number;
  y: number;
  /** In front of the camera and inside the viewport. */
  onScreen: boolean;
  /** Target is in the forward hemisphere. */
  inFront: boolean;
  /** Direction of the target in the screen plane, radians, 0 = up, clockwise positive. Valid even when off-screen. */
  screenAngle: number;
}

/** Pinhole projection of a (azimuth, elevation) direction. Roll positive = right edge up (counter-clockwise), matching src/sensors/pose.ts. */
export function project(azDeg: number, elDeg: number, pose: Pose, cam: CameraInfo): Projection {
  const az = toRad(azDeg);
  const el = toRad(elDeg);
  const h = toRad(pose.heading);
  const p = toRad(pose.pitch);
  // Internally use clockwise-positive roll.
  const r = -toRad(pose.roll);
  // East, North, Up
  const d = [Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el)];
  const fwd = [Math.sin(h) * Math.cos(p), Math.cos(h) * Math.cos(p), Math.sin(p)];
  const right0 = [Math.cos(h), -Math.sin(h), 0];
  const up0 = [-Math.sin(h) * Math.sin(p), -Math.cos(h) * Math.sin(p), Math.cos(p)];
  const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const z = dot(d, fwd);
  const x0 = dot(d, right0);
  const y0 = dot(d, up0);
  // Rotating the device clockwise makes the world appear to rotate counter-clockwise.
  const xc = x0 * Math.cos(r) - y0 * Math.sin(r);
  const yc = y0 * Math.cos(r) + x0 * Math.sin(r);
  const f = cam.width / 2 / Math.tan(toRad(cam.hfovDeg) / 2);
  const inFront = z > 1e-6;
  const x = inFront ? cam.width / 2 + (f * xc) / z : NaN;
  const y = inFront ? cam.height / 2 - (f * yc) / z : NaN;
  const onScreen = inFront && x >= 0 && x <= cam.width && y >= 0 && y <= cam.height;
  return { x, y, onScreen, inFront, screenAngle: Math.atan2(xc, yc) };
}

/** Point on the viewport edge (inset by margin) in direction `angle` (0 = up, clockwise). */
export function edgeAnchor(angle: number, width: number, height: number, margin: number): { x: number; y: number } {
  const dx = Math.sin(angle);
  const dy = -Math.cos(angle);
  const tx = Math.abs(dx) < 1e-9 ? Infinity : (width / 2 - margin) / Math.abs(dx);
  const ty = Math.abs(dy) < 1e-9 ? Infinity : (height / 2 - margin) / Math.abs(dy);
  const t = Math.min(tx, ty);
  return { x: width / 2 + dx * t, y: height / 2 + dy * t };
}
