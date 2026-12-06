import { norm360, toDeg, toRad } from '../geo/math';

export interface CameraPose {
  /** Compass heading of the back camera, degrees [0,360), relative to the frame's north. */
  heading: number;
  /** Elevation of the camera axis above the horizon (upright = 0, tilted up = +). */
  pitch: number;
  /** Rotation of the device around the camera axis, degrees (right edge up = +). */
  roll: number;
  /** True when the camera is near-vertical (|pitch| > 80°): heading is dominated by noise. */
  headingUnreliable: boolean;
}

/**
 * Orientation of the device's back camera from W3C alpha/beta/gamma (Z-X'-Y'' intrinsic).
 * With R = Rz(alpha)·Rx(beta)·Ry(gamma) the camera looks along -Z_device, i.e. minus the
 * third column of R, in the east/north/up frame:
 *   east  = -(cosA sinG + sinA sinB cosG)
 *   north = -(sinA sinG - cosA sinB cosG)
 *   up    = -(cosB cosG)
 * Heading is the azimuth of that vector (the W3C "compass heading" example), pitch its elevation.
 * Unlike 360-alpha this stays correct when the phone is held upright.
 */
export function cameraPose(alpha: number, beta: number, gamma: number): CameraPose {
  const a = toRad(alpha);
  const b = toRad(beta);
  const g = toRad(gamma);
  const cA = Math.cos(a), sA = Math.sin(a);
  const cB = Math.cos(b), sB = Math.sin(b);
  const cG = Math.cos(g), sG = Math.sin(g);
  const east = -(cA * sG + sA * sB * cG);
  const north = -(sA * sG - cA * sB * cG);
  const up = -(cB * cG);
  // Device +X (right edge) vertical component gives roll.
  const rightUp = -cB * sG;
  const pitch = toDeg(Math.asin(Math.max(-1, Math.min(1, up))));
  return {
    heading: norm360(toDeg(Math.atan2(east, north))),
    pitch,
    headingUnreliable: Math.abs(pitch) > 80,
    roll: toDeg(Math.asin(Math.max(-1, Math.min(1, rightUp)))),
  };
}
