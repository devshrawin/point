import { norm360 } from '../geo/math';
import { getDeclination, onDeclinationReady } from './declination';
import { circularLowPass, lowPass } from './filters';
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
    if (e.alpha === null || e.beta === null || e.gamma === null) return;
    this.sawAbsolute = true;
    this.consume(e.alpha, e.beta, e.gamma, 'absolute');
  };

  private onRelative = (e: IOSOrientationEvent): void => {
    if (e.beta === null || e.gamma === null) return;
    if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
      // iOS: the compass heading is of the device's top edge when flat and of the back
      // camera when upright, which is what we want; pitch still comes from beta/gamma.
      const acc = e.webkitCompassAccuracy;
      if (typeof acc === 'number' && acc < 0) {
        // Negative accuracy means the compass is uncalibrated.
        this.accuracy = 45;
        this.needsCalibration = true;
      } else {
        this.accuracy = typeof acc === 'number' ? acc : DEFAULT_ACCURACY;
        if (typeof acc === 'number') this.needsCalibration = false;
      }
      const p = cameraPose(e.alpha ?? 0, e.beta, e.gamma);
      // Straight up/down the compass heading of the camera is ill-defined: hold the last one.
      if (Math.abs(p.pitch) <= HOLD_PITCH_DEG) this.magHeading = circularLowPass(this.magHeading, e.webkitCompassHeading, HEADING_K);
      this.source = 'ios';
      this.updatePitchRoll(e.alpha ?? 0, e.beta, e.gamma);
      this.emit();
      return;
    }
    if (e.absolute === true && !this.sawAbsolute && e.alpha !== null) {
      this.consume(e.alpha, e.beta, e.gamma, 'absolute');
      return;
    }
    // Relative-only event (no usable compass): keep pitch fresh, leave heading unset.
    if (this.source === 'none') {
      this.updatePitchRoll(e.alpha ?? 0, e.beta, e.gamma);
      this.emit();
    }
  };

  private consume(alpha: number, beta: number, gamma: number, source: OrientationSource): void {
    const pose = cameraPose(alpha, beta, gamma);
    if (Math.abs(pose.pitch) <= HOLD_PITCH_DEG) this.magHeading = circularLowPass(this.magHeading, pose.heading, HEADING_K);
    this.pitch = lowPass(this.pitch, pose.pitch, PITCH_K);
    this.roll = lowPass(this.roll, pose.roll, PITCH_K);
    this.source = source;
    this.emit();
  }
}
