// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { OrientationSensor } from './orientation';
import { declinationReady } from './declination';

type Ev = Record<string, unknown>;
function fire(type: string, props: Ev): void {
  window.dispatchEvent(Object.assign(new Event(type), props));
}
const abs = (alpha: number | null, beta: number | null, gamma: number | null): void => fire('deviceorientationabsolute', { alpha, beta, gamma, absolute: true });

let sensor: OrientationSensor | null = null;
function make(): { s: OrientationSensor; clock: { t: number } } {
  const s = new OrientationSensor();
  const clock = { t: 0 };
  s.now = () => clock.t;
  s.settings = { useDeclination: false, headingOffset: 0 };
  s.start();
  sensor = s;
  return { s, clock };
}
afterEach(() => sensor?.stop());

describe('OrientationSensor (Android absolute path)', () => {
  it('upright facing east: heading 90, pitch 0', () => {
    const { s } = make();
    abs(270, 90, 0);
    expect(s.state.heading).toBeCloseTo(90, 5);
    expect(s.state.pitch).toBeCloseTo(0, 5);
    expect(s.state.source).toBe('absolute');
  });

  it('ignores null / NaN / Infinity samples and never poisons the state', () => {
    const { s } = make();
    abs(270, 90, 0);
    abs(NaN, 90, 0);
    abs(null, 90, 0);
    abs(10, Infinity, 0);
    fire('deviceorientation', { alpha: 0, beta: NaN, gamma: 0, absolute: false });
    abs(270, 90, 0);
    expect(s.state.heading).toBeCloseTo(90, 5);
    expect(Number.isFinite(s.state.pitch ?? NaN)).toBe(true);
  });

  it('smooths across the 0/360 wrap the short way', () => {
    const { s, clock } = make();
    abs(1, 90, 0); // heading 359
    for (let i = 0; i < 100; i++) {
      clock.t += 16;
      abs(359, 90, 0); // heading 1
    }
    const h = s.state.heading as number;
    expect(Math.min(h, 360 - h)).toBeLessThan(1.5);
  });

  it('applies declination exactly once, and only when enabled; offset is additive', async () => {
    await declinationReady();
    const { s } = make();
    s.setLocation(47.6, -122.3); // ~ +15 deg east
    const decl = s.getDeclination();
    expect(decl).toBeGreaterThan(10);
    abs(0, 90, 0); // magnetic heading 0
    expect(s.state.heading).toBeCloseTo(0, 5);
    s.settings = { useDeclination: true, headingOffset: 0 };
    expect(s.state.heading).toBeCloseTo(decl, 5);
    s.settings = { useDeclination: true, headingOffset: 5 };
    expect(s.state.heading).toBeCloseTo(decl + 5, 5);
  });

  it('holds the heading near vertical instead of spinning', () => {
    const { s, clock } = make();
    abs(270, 90, 0);
    const before = s.state.heading;
    clock.t += 16;
    abs(10, 178, 0); // camera ~88 deg up: heading ill-defined
    expect(s.state.heading).toBeCloseTo(before as number, 6);
    expect(s.state.pitch as number).toBeGreaterThan(5);
  });

  it('snaps to the live reading after a long gap (page was backgrounded)', () => {
    const { s, clock } = make();
    abs(270, 90, 0); // east
    clock.t += 10_000;
    abs(0, 90, 0); // now north
    expect(s.state.heading).toBeCloseTo(0, 5);
    clock.t += 16;
    abs(0, 120, 0);
    clock.t += 16;
    // no gap: pitch low-passes (30 deg target, k=0.25 from 0)
    expect(s.state.pitch as number).toBeLessThan(10);
  });

  it('stop() removes every listener', () => {
    const { s } = make();
    s.stop();
    abs(270, 90, 0);
    expect(s.state.heading).toBeNull();
  });
});

describe('OrientationSensor (iOS path)', () => {
  it('uses webkitCompassHeading and its accuracy; negative accuracy means needs calibration', () => {
    const { s } = make();
    fire('deviceorientation', { alpha: 123, beta: 90, gamma: 0, absolute: false, webkitCompassHeading: 200, webkitCompassAccuracy: 10 });
    expect(s.state.source).toBe('ios');
    expect(s.state.heading).toBeCloseTo(200, 5);
    expect(s.state.accuracyDeg).toBe(10);
    expect(s.state.needsCalibration).toBe(false);
    fire('deviceorientation', { alpha: 123, beta: 90, gamma: 0, absolute: false, webkitCompassHeading: 200, webkitCompassAccuracy: -1 });
    expect(s.state.needsCalibration).toBe(true);
    expect(s.state.accuracyDeg).toBe(45);
    fire('deviceorientation', { alpha: 123, beta: 90, gamma: 0, absolute: false, webkitCompassHeading: 200, webkitCompassAccuracy: NaN });
    expect(Number.isFinite(s.state.accuracyDeg)).toBe(true);
  });

  it('a null alpha does not drop the sample', () => {
    const { s } = make();
    fire('deviceorientation', { alpha: null, beta: 90, gamma: 0, absolute: false, webkitCompassHeading: 45, webkitCompassAccuracy: 10 });
    expect(s.state.heading).toBeCloseTo(45, 5);
  });

  it('relative-only events (no compass) give pitch but never a heading', () => {
    const { s } = make();
    fire('deviceorientation', { alpha: 10, beta: 100, gamma: 0, absolute: false });
    expect(s.state.heading).toBeNull();
    expect(s.state.pitch as number).toBeCloseTo(10, 5);
  });

  it('end to end: webkit flips at high pitch, the smoothed heading stays on the true one', () => {
    const { s, clock } = make();
    const ios = (h: number, p: number, webkit: number): void => fire('deviceorientation', { alpha: (360 - h + 50) % 360, beta: 90 + p, gamma: 0, absolute: false, webkitCompassHeading: webkit, webkitCompassAccuracy: 10 });
    for (let i = 0; i < 120; i++) {
      clock.t += 16;
      ios(100, 0, 100);
    }
    let worst = 0;
    for (let i = 0; i < 240; i++) {
      clock.t += 16;
      const p = Math.min(78, i * 0.5);
      const h = 100 + i * 0.25;
      ios(h, p, p > 50 ? (h + 180) % 360 : h); // webkit flips by 180
      worst = Math.max(worst, Math.abs(((s.state.heading as number) - h + 540) % 360 - 180));
    }
    expect(worst).toBeLessThan(6); // smoother lag only
  });
});
