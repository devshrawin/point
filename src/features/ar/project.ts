import { bearingTo, curvatureDrop, haversine, toDeg, toRad } from '../../geo/math';

export interface ArPose {
  lat: number;
  lon: number;
  /** Eye elevation above sea level (m). */
  eyeElev: number;
  /** Compass heading of the camera axis, degrees true. */
  heading: number;
  /** Camera axis elevation above horizon, degrees (+ up). */
  pitch: number;
  /** Rotation around camera axis, degrees (right edge up = +). */
  roll: number;
}

export interface ArTarget {
  lat: number;
  lon: number;
  /** Elevation of the point to mark (m above sea level). */
  elev: number;
}

export interface ArCamera {
  /** Horizontal field of view, degrees. */
  hfovDeg: number;
  width: number;
  height: number;
}

export interface Projection {
  x: number;
  y: number;
  /** In front of the camera and inside the frame (plus optional margin). */
  visible: boolean;
  /** Slant distance in metres. */
  distance: number;
  /** True bearing to the target, degrees [0,360). */
  bearing: number;
  /** Elevation angle to the target above the horizontal at the eye, degrees (curvature/refraction included). */
  elevAngle: number;
  /** Whether the target lies in front of the image plane. */
  inFront: boolean;
}

/**
 * Project a geographic target into screen pixels with a pinhole model.
 * Pure. `margin` (px) enlarges the frame used for `visible`.
 */
export function projectToScreen(pose: ArPose, target: ArTarget, camera: ArCamera, margin = 0): Projection {
  const ground = haversine(pose, target);
  const bearing = ground < 1e-6 ? pose.heading : bearingTo(pose, target);
  const dh = target.elev - pose.eyeElev - curvatureDrop(ground);
  const elevAngle = toDeg(Math.atan2(dh, ground));
  const distance = Math.hypot(ground, dh);

  const b = toRad(bearing);
  const e = toRad(elevAngle);
  // Direction in east/north/up.
  const dE = Math.sin(b) * Math.cos(e);
  const dN = Math.cos(b) * Math.cos(e);
  const dU = Math.sin(e);

  const h = toRad(pose.heading);
  const p = toRad(pose.pitch);
  const r = toRad(pose.roll);
  const sH = Math.sin(h), cH = Math.cos(h), sP = Math.sin(p), cP = Math.cos(p);
  const fwd = dE * sH * cP + dN * cH * cP + dU * sP;
  const right0 = dE * cH - dN * sH;
  const up0 = -dE * sH * sP - dN * cH * sP + dU * cP;
  const cR = Math.cos(r), sR = Math.sin(r);
  const xc = right0 * cR + up0 * sR;
  const yc = up0 * cR - right0 * sR;

  const f = camera.width / 2 / Math.tan(toRad(camera.hfovDeg) / 2);
  const inFront = fwd > 1e-6;
  let x: number;
  let y: number;
  if (inFront) {
    x = camera.width / 2 + (xc / fwd) * f;
    y = camera.height / 2 - (yc / fwd) * f;
  } else {
    // Behind: keep a sensible (off-screen) value, mirrored by lateral direction.
    const s = Math.hypot(xc, yc) || 1;
    x = camera.width / 2 + (xc / s) * 1e6;
    y = camera.height / 2 - (yc / s) * 1e6;
  }
  const visible =
    inFront && x >= -margin && x <= camera.width + margin && y >= -margin && y <= camera.height + margin;
  return { x, y, visible, distance, bearing, elevAngle, inFront };
}
