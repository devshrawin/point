import { norm360 } from '../geo/math';
import { getDeclination, onDeclinationReady } from './declination';
import { circularLowPass, lowPass } from './filters';
import { FUSED_HEADING, HeadingFuser } from './headingFusion';
import { cameraPose } from './pose';

export type OrientationSource = 'ios' | 'absolute' | 'manual' | 'none';

export interface OrientationState {
  /** True-north heading (after declination and user offset); null until a compass reading arrives. */
  heading: number | null;
  /** Camera elevation above horizon, degrees. */
  pitch: number | null;
  roll: number | null;
  accuracyDeg: number;
  source: OrientationSource;
  needsCalibration: boolean;
}

export interface OrientationSettings {
  useDeclination: boolean;
  headingOffset: number;
}

interface IOSOrientationEvent extends DeviceOrientationEvent {
  webkitCompassHeading?: number;
  webkitCompassAccuracy?: number;
}

type PermissionedDOE = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<'granted' | 'denied'> };

const DEFAULT_ACCURACY = 15;
const HEADING_K = 0.15;
const PITCH_K = 0.25;
/** Beyond this |pitch| the heading is frozen (gimbal-lock region). */
const HOLD_PITCH_DEG = 80;
const CALIBRATION_FLAG_MS = 15_000;
/** No orientation sample for this long: treat the next one as a fresh start (no smoothing from stale state). */
const STALE_GAP_MS = 1500;

function screenAngle(): number | undefined {
  const a = typeof screen !== 'undefined' ? screen.orientation?.angle : undefined;
  return typeof a === 'number' ? a : undefined;
}

export class OrientationSensor {
  private magHeading: number | null = null; // smoothed, magnetic (or sensor-native) heading
  private pitch: number | null = null;
  private roll: number | null = null;
  private accuracy = DEFAULT_ACCURACY;
  private source: OrientationSource = 'none';
  private needsCalibration = false;
  private calibrationTimer: ReturnType<typeof setTimeout> | null = null;
  private declination = 0;
  private manual: { heading: number; pitch: number } | null = null;
  private listeners = new Set<(s: OrientationState) => void>();
  private started = false;
  private sawAbsolute = false;
  private lastSampleAt = -Infinity;
  private snapHeading = false;
  private fuser = new HeadingFuser();
  /** Clock override for tests (ms). */
  now: () => number = () => performance.now();
  settings: OrientationSettings = { useDeclination: true, headingOffset: 0 };

  /** Must be called from a user gesture (iOS 13+ shows a permission prompt). */
  async requestPermission(): Promise<'granted' | 'denied' | 'unsupported'> {
    if (typeof DeviceOrientationEvent === 'undefined') return 'unsupported';
    const req = (DeviceOrientationEvent as PermissionedDOE).requestPermission;
    if (typeof req !== 'function') return 'granted';
    try {
      return (await req.call(DeviceOrientationEvent)) === 'granted' ? 'granted' : 'denied';
    } catch {
      return 'denied';
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    window.addEventListener('deviceorientationabsolute', this.onAbsolute as EventListener);
    window.addEventListener('deviceorientation', this.onRelative as EventListener);
    window.addEventListener('compassneedscalibration', this.onCalibration);
  }

  stop(): void {
    this.started = false;
    this.sawAbsolute = false;
    if (this.calibrationTimer) clearTimeout(this.calibrationTimer);
    this.calibrationTimer = null;
    window.removeEventListener('deviceorientationabsolute', this.onAbsolute as EventListener);
    window.removeEventListener('deviceorientation', this.onRelative as EventListener);
    window.removeEventListener('compassneedscalibration', this.onCalibration);
  }

  subscribe(fn: (s: OrientationState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private location: { lat: number; lon: number } | null = null;

  /** Recomputes declination now and again once the (lazy) WMM model has loaded. */
  setLocation(lat: number, lon: number): void {
    const first = this.location === null;
    this.location = { lat, lon };
    this.declination = getDeclination(lat, lon);
    if (first) {
      onDeclinationReady(() => {
        if (!this.location) return;
        this.declination = getDeclination(this.location.lat, this.location.lon);
        this.emit();
      });
    }
  }

  getDeclination(): number {
    return this.declination;
  }

  /** Debug/no-sensor mode: set the final heading and pitch directly (null returns to sensors). */
  setManual(v: { heading: number; pitch: number } | null): void {
    this.manual = v;
    this.emit();
  }

  get state(): OrientationState {
    if (this.manual) {
      return {
        heading: norm360(this.manual.heading),
        pitch: this.manual.pitch,
        roll: 0,
        accuracyDeg: this.accuracy,
        source: 'manual',
        needsCalibration: false,
      };
    }
    let heading: number | null = null;
    if (this.magHeading !== null) {
      const decl = this.settings.useDeclination ? this.declination : 0;
      heading = norm360(this.magHeading + decl + this.settings.headingOffset);
    }
    return {
      heading,
      pitch: this.pitch,
      roll: this.roll,
      accuracyDeg: this.accuracy,
      source: this.source,
      needsCalibration: this.needsCalibration,
    };
  }

  private emit(): void {
    const s = this.state;
    for (const fn of this.listeners) fn(s);
  }

  /**
   * iOS stops delivering orientation events while the page is hidden (and some browsers stall for a
   * moment). After such a gap the smoothed state is stale: snap to the next sample instead of
   * low-passing from it, which would otherwise take ~1 s to catch up with where the phone points now.
   */
  private touch(): void {
    const t = this.now();
    if (t - this.lastSampleAt > STALE_GAP_MS) {
      this.snapHeading = true;
      this.fuser.reset(); // the (relative) alpha frame may have changed while we were not receiving events
      this.pitch = null;
      this.roll = null;
    }
    this.lastSampleAt = t;
  }

  private smoothHeading(h: number): void {
    this.magHeading = circularLowPass(this.snapHeading ? null : this.magHeading, h, HEADING_K);
    this.snapHeading = false;
  }

  private updatePitchRoll(alpha: number, beta: number, gamma: number): void {
    const p = cameraPose(alpha, beta, gamma);
    this.pitch = lowPass(this.pitch, p.pitch, PITCH_K);
    this.roll = lowPass(this.roll, p.roll, PITCH_K);
  }

  private onCalibration = (): void => {
    this.needsCalibration = true;
    if (this.calibrationTimer) clearTimeout(this.calibrationTimer);
    this.calibrationTimer = setTimeout(() => {
      this.needsCalibration = false;
      this.emit();
    }, CALIBRATION_FLAG_MS);
    this.emit();
  };

  private onAbsolute = (e: DeviceOrientationEvent): void => {
    if (!Number.isFinite(e.alpha) || !Number.isFinite(e.beta) || !Number.isFinite(e.gamma)) return;
    this.sawAbsolute = true;
    this.consume(e.alpha as number, e.beta as number, e.gamma as number, 'absolute');
  };

  private onRelative = (e: IOSOrientationEvent): void => {
    if (!Number.isFinite(e.beta) || !Number.isFinite(e.gamma)) return;
    const beta = e.beta as number;
    const gamma = e.gamma as number;
    const alpha = Number.isFinite(e.alpha) ? (e.alpha as number) : 0;
    if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
      // iOS: the compass heading is of the device's top edge when flat and of the back
      // camera when upright, which is what we want; pitch still comes from beta/gamma.
      this.touch();
      const rawAcc = e.webkitCompassAccuracy;
      const acc = typeof rawAcc === 'number' && Number.isFinite(rawAcc) ? rawAcc : undefined;
      if (acc !== undefined && acc < 0) {
        // Negative accuracy means the compass is uncalibrated.
        this.accuracy = 45;
        this.needsCalibration = true;
      } else {
        this.accuracy = typeof acc === 'number' ? acc : DEFAULT_ACCURACY;
        if (typeof acc === 'number') this.needsCalibration = false;
      }
      const p = cameraPose(alpha, beta, gamma);
      if (FUSED_HEADING && Number.isFinite(e.alpha)) {
        // Tilted far up/down webkit's heading degenerates: fuse it with the pose heading (see headingFusion).
        const h = this.fuser.update({ webkit: e.webkitCompassHeading, accuracy: acc, alpha, beta, gamma, t: this.now(), screenAngle: screenAngle() });
        if (h !== null) this.smoothHeading(h);
      } else if (Math.abs(p.pitch) <= HOLD_PITCH_DEG) {
        // Straight up/down the compass heading of the camera is ill-defined: hold the last one.
        this.smoothHeading(e.webkitCompassHeading);
      }
      this.source = 'ios';
      this.updatePitchRoll(alpha, beta, gamma);
      this.emit();
      return;
    }
    if (e.absolute === true && !this.sawAbsolute && Number.isFinite(e.alpha)) {
      this.consume(alpha, beta, gamma, 'absolute');
      return;
    }
    // Relative-only event (no usable compass): keep pitch fresh, leave heading unset.
    if (this.source === 'none') {
      this.touch();
      this.updatePitchRoll(alpha, beta, gamma);
      this.emit();
    }
  };

  private consume(alpha: number, beta: number, gamma: number, source: OrientationSource): void {
    this.touch();
    const pose = cameraPose(alpha, beta, gamma);
    if (Math.abs(pose.pitch) <= HOLD_PITCH_DEG) this.smoothHeading(pose.heading);
    this.pitch = lowPass(this.pitch, pose.pitch, PITCH_K);
    this.roll = lowPass(this.roll, pose.roll, PITCH_K);
    this.source = source;
    this.emit();
  }
}
