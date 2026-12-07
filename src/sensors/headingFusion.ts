import { angleDiff, norm360 } from '../geo/math';
import { cameraPose } from './pose';

/**
 * iOS heading fusion. webkitCompassHeading is the CoreLocation heading of the device's top edge; with the phone
 * tilted far up/down (aiming at tall buildings or the sky) it degenerates and can flip or jump. alpha/beta/gamma
 * give a smooth camera heading in an arbitrary (drifting) reference frame. We learn the offset between the two
 * only while the phone is near upright and steady, and use pose + offset when it is tilted.
 * Set FUSED_HEADING to false to fall back to the plain webkit heading (with the old freeze at 80 degrees).
 */
export const FUSED_HEADING = true;
/** Offset is only learned from samples with |pitch| below this. */
export const FUSE_LEARN_MAX_PITCH_DEG = 40;
/** Above this |pitch| the output is pose + offset only; between the two it is blended smoothly. */
export const FUSE_POSE_ONLY_PITCH_DEG = 60;
/** Even the pose heading is noise this close to vertical: hold the last heading. */
export const FUSE_HOLD_PITCH_DEG = 85;
/** Without an offset webkit is used up to here (same freeze as before fusion). */
export const NO_OFFSET_HOLD_PITCH_DEG = 80;
/** Offset samples are rejected while the device rotates faster than this (deg/s); lag corrupts the comparison. */
export const FUSE_MAX_RATE_DPS = 40;
/** Time constant of the slow decay of the offset toward fresh samples (absorbs gyro/reference drift). */
export const FUSE_TAU_S = 10;
/** A fresh sample this far from the stored offset is an outlier (compass glitch) ... */
export const FUSE_OUTLIER_DEG = 25;
/** ... unless it persists this long, which means the reference really changed: resync. */
export const FUSE_RESYNC_S = 1.5;
/** After a screen rotation webkit's frame may change: skip learning for this long. */
export const FUSE_SCREEN_SETTLE_MS = 1000;

/** 0 below LEARN_MAX, 1 above POSE_ONLY, smoothstep in between. */
export function poseWeight(absPitch: number): number {
  const t = Math.max(0, Math.min(1, (absPitch - FUSE_LEARN_MAX_PITCH_DEG) / (FUSE_POSE_ONLY_PITCH_DEG - FUSE_LEARN_MAX_PITCH_DEG)));
  return t * t * (3 - 2 * t);
}

/** Circular interpolation from a to b (degrees), w in [0,1]. */
export function blendAngles(a: number, b: number, w: number): number {
  return norm360(a + w * angleDiff(b, a));
}

/** Wraps to (-180, 180]. */
export function wrap180(d: number): number {
  const v = angleDiff(d, 0);
  return v === -180 ? 180 : v;
}

/** Moves `prev` toward `sample` along the short arc; prev null adopts the sample. Wrap-safe at +-180. */
export function stepOffset(prev: number | null, sample: number, dtS: number): number {
  if (prev === null || !Number.isFinite(prev)) return wrap180(sample);
  const k = 1 - Math.exp(-Math.max(0, dtS) / FUSE_TAU_S);
  return wrap180(prev + k * angleDiff(sample, prev));
}

export interface FusionInput {
  /** webkitCompassHeading, degrees, or null when unavailable. */
  webkit: number | null;
  /** webkitCompassAccuracy; negative = uncalibrated (never learn from it). */
  accuracy?: number;
  alpha: number;
  beta: number;
  gamma: number;
  /** Timestamp, ms. */
  t: number;
  /** screen.orientation.angle; changing it pauses learning briefly. */
  screenAngle?: number;
}

export class HeadingFuser {
  private off: number | null = null;
  private lastT = -Infinity;
  private lastH: number | null = null;
  private lastP = 0;
  private rate = Infinity;
  private settleUntil = -Infinity;
  private lastScreen: number | undefined;
  private outlierSince: number | null = null;

  get offset(): number | null {
    return this.off;
  }

  reset(): void {
    this.off = null;
    this.lastH = null;
    this.lastT = -Infinity;
    this.rate = Infinity;
    this.outlierSince = null;
  }

  /** Returns the heading to feed the smoother (frame of webkit: magnetic north), or null to hold the last one. */
  update(i: FusionInput): number | null {
    const pose = cameraPose(i.alpha, i.beta, i.gamma);
    const absP = Math.abs(pose.pitch);
    const dt = (i.t - this.lastT) / 1000;
    if (this.lastH !== null && dt >= 0.005 && dt <= 1) {
      const dh = angleDiff(pose.heading, this.lastH) * Math.cos((Math.min(absP, 80) * Math.PI) / 180);
      this.rate = Math.hypot(dh, pose.pitch - this.lastP) / dt;
    } else if (this.lastH === null || dt > 1) {
      this.rate = Infinity;
    }
    if (this.lastH === null || dt >= 0.005) {
      this.lastT = i.t;
      this.lastH = pose.heading;
      this.lastP = pose.pitch;
    }
    if (i.screenAngle !== undefined && this.lastScreen !== undefined && i.screenAngle !== this.lastScreen) {
      this.settleUntil = i.t + FUSE_SCREEN_SETTLE_MS;
    }
    this.lastScreen = i.screenAngle;

    const webkit = i.webkit !== null && Number.isFinite(i.webkit) ? i.webkit : null;
    const learn = webkit !== null && absP < FUSE_LEARN_MAX_PITCH_DEG && this.rate < FUSE_MAX_RATE_DPS && i.t >= this.settleUntil && !(typeof i.accuracy === 'number' && i.accuracy < 0);
    if (learn) {
      const sample = angleDiff(webkit, pose.heading);
      if (this.off === null) {
        this.off = wrap180(sample);
      } else if (Math.abs(angleDiff(sample, this.off)) > FUSE_OUTLIER_DEG) {
        this.outlierSince ??= i.t;
        if ((i.t - this.outlierSince) / 1000 > FUSE_RESYNC_S) {
          this.off = wrap180(sample);
          this.outlierSince = null;
        }
      } else {
        this.outlierSince = null;
        this.off = stepOffset(this.off, sample, dt >= 0.005 && dt <= 1 ? dt : 0);
      }
    }

    if (this.off === null) return webkit !== null && absP <= NO_OFFSET_HOLD_PITCH_DEG ? webkit : null;
    if (absP > FUSE_HOLD_PITCH_DEG) return null;
    const poseH = norm360(pose.heading + this.off);
    if (webkit === null) return poseH;
    const w = poseWeight(absP);
    if (w === 0) return webkit;
    // Tilted: a webkit heading far from what the pose predicts is a flip/jump, not information.
    if (Math.abs(angleDiff(webkit, poseH)) > FUSE_OUTLIER_DEG) return poseH;
    return blendAngles(webkit, poseH, w);
  }
}
