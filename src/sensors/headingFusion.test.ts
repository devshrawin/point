import { describe, expect, it } from 'vitest';
import { angleDiff, norm360 } from '../geo/math';
import { blendAngles, FUSE_POSE_ONLY_PITCH_DEG, FUSE_LEARN_MAX_PITCH_DEG, HeadingFuser, poseWeight, stepOffset, wrap180 } from './headingFusion';
import { cameraPose } from './pose';

/** Upright-ish phone (gamma 0) looking at `heading` with elevation `pitch`: W3C alpha=-heading, beta=90+pitch. */
function attitude(heading: number, pitch: number, gamma = 0): { alpha: number; beta: number; gamma: number } {
  return { alpha: norm360(-heading), beta: 90 + pitch, gamma };
}

const err = (a: number, b: number): number => Math.abs(angleDiff(a, b));

describe('helpers', () => {
  it('poseWeight is 0/1 at the ends and monotonic in between', () => {
    expect(poseWeight(0)).toBe(0);
    expect(poseWeight(FUSE_LEARN_MAX_PITCH_DEG)).toBe(0);
    expect(poseWeight(FUSE_POSE_ONLY_PITCH_DEG)).toBe(1);
    expect(poseWeight(89)).toBe(1);
    let prev = 0;
    for (let p = 40; p <= 60; p += 1) {
      const w = poseWeight(p);
      expect(w).toBeGreaterThanOrEqual(prev);
      prev = w;
    }
  });
  it('wrap180 and stepOffset handle the +-180 seam', () => {
    expect(wrap180(190)).toBeCloseTo(-170);
    expect(wrap180(-180)).toBe(180);
    // prev 179, sample -179 (= 181): the short arc is +2, never -358
    const o = stepOffset(179, -179, 100);
    expect(Math.abs(o)).toBeGreaterThan(178.5);
    expect(Math.abs(angleDiff(o, -179))).toBeLessThan(0.1);
    expect(stepOffset(null, 270, 1)).toBeCloseTo(-90);
    expect(Math.abs(stepOffset(170, -170, 0.016) - 170)).toBeLessThan(0.1); // slow
  });
  it('blendAngles goes the short way across 0/360', () => {
    expect(blendAngles(350, 10, 0.5)).toBeCloseTo(0, 5);
    expect(blendAngles(10, 350, 0.5)).toBeCloseTo(0, 5);
  });
});

interface Sweep {
  /** Reference-frame rotation applied to alpha (iOS alpha is relative to an arbitrary start). */
  ref: number;
  /** webkit heading reported at a given true pitch/heading. */
  webkit: (h: number, p: number, i: number) => number | null;
}

/** Runs a 60 Hz sweep; returns max error and max step of the output. */
function run(fuser: HeadingFuser, sweep: Sweep, path: (t: number) => { h: number; p: number; g?: number }, seconds: number, t0 = 0, noise = 0.3): { maxErr: number; maxStep: number; nulls: number; last: number | null } {
  let prev: number | null = null;
  let maxErr = 0;
  let maxStep = 0;
  let nulls = 0;
  let last: number | null = null;
  for (let i = 0; i < seconds * 60; i++) {
    const t = i / 60;
    const { h, p, g = 0 } = path(t);
    const a = attitude(h, p, g);
    const truth = cameraPose(a.alpha, a.beta, a.gamma).heading; // magnetic-frame camera heading (webkit's frame)
    const jitter = noise * Math.sin(i * 12.9898);
    const out = fuser.update({ webkit: sweep.webkit(truth, p, i), alpha: norm360(a.alpha + sweep.ref + jitter), beta: a.beta, gamma: a.gamma, t: t0 * 1000 + t * 1000 });
    if (out === null) {
      nulls++;
      continue;
    }
    last = out;
    maxErr = Math.max(maxErr, err(out, truth));
    if (prev !== null) maxStep = Math.max(maxStep, err(out, prev));
    prev = out;
  }
  return { maxErr, maxStep, nulls, last };
}

/** webkit is fine up to 45 deg, then flips 180 and wobbles (the failure we guard against). */
const flaky = (h: number, p: number, i: number): number => (Math.abs(p) < 45 ? h + 0.4 * Math.sin(i * 3.7) : norm360(h + 180 + 25 * Math.sin(i * 0.3)));

describe('HeadingFuser', () => {
  it('upright steady: passes webkit through and learns the reference offset', () => {
    const f = new HeadingFuser();
    const r = run(f, { ref: 70, webkit: (h) => h }, () => ({ h: 123, p: 0 }), 3);
    expect(r.maxErr).toBeLessThan(0.5);
    expect(f.offset).not.toBeNull();
  });

  it('vertical then tilted up to 80 while yawing: continuous, no 180 flips, error < 3 deg', () => {
    for (const ref of [0, 70, -100, 179, 180, -179, 250]) {
      const f = new HeadingFuser();
      const path = (t: number): { h: number; p: number } => {
        if (t < 4) return { h: 20 + 5 * t, p: 0 }; // upright, slow yaw (learning phase)
        if (t < 12) return { h: 40 + 40 * (t - 4), p: ((t - 4) / 8) * 80 }; // yaw 40/s while tilting to 80
        return { h: 360 + 40 * (t - 12), p: 80 - ((t - 12) / 4) * 80 }; // and back down
      };
      const r = run(f, { ref, webkit: flaky }, path, 16);
      expect(r.maxErr, `ref=${ref}`).toBeLessThan(3);
      expect(r.maxStep, `ref=${ref}`).toBeLessThan(5); // 40 deg/s at 60 Hz is 0.7 deg/step
    }
  });

  it('tilting down (negative pitch, phone aimed at the ground) works too', () => {
    const f = new HeadingFuser();
    const path = (t: number): { h: number; p: number } => (t < 3 ? { h: 300, p: 0 } : { h: 300 + 20 * (t - 3), p: -Math.min(80, 20 * (t - 3)) });
    const r = run(f, { ref: -40, webkit: flaky }, path, 10);
    expect(r.maxErr).toBeLessThan(3);
  });

  it('with roll (gamma) the pose heading still tracks', () => {
    const f = new HeadingFuser();
    const path = (t: number): { h: number; p: number; g: number } => ({ h: 200 + 10 * t, p: t < 3 ? 0 : Math.min(70, 15 * (t - 3)), g: 12 });
    const r = run(f, { ref: 33, webkit: (h, p, i) => (Math.abs(p) < 45 ? h + 0.3 * Math.sin(i) : h + 170) }, path, 8);
    expect(r.maxErr).toBeLessThan(3);
  });

  it('first use at high pitch with no offset: falls back to webkit up to 80, holds beyond', () => {
    const f = new HeadingFuser();
    const a = attitude(100, 65);
    expect(f.update({ webkit: 101, alpha: a.alpha, beta: a.beta, gamma: 0, t: 0 })).toBe(101);
    const b = attitude(100, 83);
    expect(f.update({ webkit: 5, alpha: b.alpha, beta: b.beta, gamma: 0, t: 16 })).toBeNull();
    expect(f.offset).toBeNull();
  });

  it('holds (null) when nearly vertical even with an offset; no webkit available uses pose + offset', () => {
    const f = new HeadingFuser();
    const a0 = attitude(50, 0);
    for (let i = 0; i < 5; i++) f.update({ webkit: 50, alpha: a0.alpha + 30, beta: a0.beta, gamma: 0, t: i * 16 });
    expect(f.offset).not.toBeNull();
    const a = attitude(50, 88);
    expect(f.update({ webkit: null, alpha: a.alpha + 30, beta: a.beta, gamma: 0, t: 200 })).toBeNull();
    const b = attitude(60, 70);
    expect(err(f.update({ webkit: null, alpha: b.alpha + 30, beta: b.beta, gamma: 0, t: 216 }) as number, 60)).toBeLessThan(0.5);
  });

  it('does not learn while rotating fast, nor from uncalibrated (negative accuracy) samples', () => {
    const f = new HeadingFuser();
    // fast yaw 200 deg/s with a wrong webkit
    for (let i = 0; i < 60; i++) {
      const a = attitude(i * 3.3, 0);
      f.update({ webkit: 0, alpha: a.alpha, beta: a.beta, gamma: 0, t: i * 16.7 });
    }
    expect(f.offset).toBeNull();
    const g = new HeadingFuser();
    const a = attitude(10, 0);
    for (let i = 0; i < 10; i++) g.update({ webkit: 99, accuracy: -1, alpha: a.alpha, beta: a.beta, gamma: 0, t: i * 16.7 });
    expect(g.offset).toBeNull();
  });

  it('drift: offset follows a slowly moving reference (decay toward fresh samples)', () => {
    const f = new HeadingFuser();
    // alpha reference drifts 0.1 deg/s for 60 s while upright; then tilt: error must stay small
    let maxErr = 0;
    for (let i = 0; i < 60 * 60; i++) {
      const t = i / 60;
      const a = attitude(80, 0);
      f.update({ webkit: 80, alpha: a.alpha + 0.1 * t, beta: a.beta, gamma: 0, t: t * 1000 });
    }
    const tEnd = 60;
    for (let i = 0; i < 120; i++) {
      const a = attitude(80, 75);
      const out = f.update({ webkit: 260, alpha: a.alpha + 0.1 * tEnd, beta: a.beta, gamma: 0, t: (tEnd + i / 60) * 1000 }) as number;
      maxErr = Math.max(maxErr, err(out, 80));
    }
    expect(maxErr).toBeLessThan(3);
  });

  it('an outlier webkit glitch at low pitch is ignored, a persistent change resyncs', () => {
    const f = new HeadingFuser();
    const a = attitude(10, 0);
    for (let i = 0; i < 120; i++) f.update({ webkit: 10, alpha: a.alpha, beta: a.beta, gamma: 0, t: i * 16.7 });
    const before = f.offset as number;
    let t = 120 * 16.7;
    for (let i = 0; i < 20; i++, t += 16.7) f.update({ webkit: 100, alpha: a.alpha, beta: a.beta, gamma: 0, t });
    expect(f.offset).toBeCloseTo(before, 3);
    for (let i = 0; i < 120; i++, t += 16.7) f.update({ webkit: 100, alpha: a.alpha, beta: a.beta, gamma: 0, t });
    expect(err((f.offset as number) + 10, 100 + 0)).toBeLessThan(1); // adopted the new frame
  });

  it('a screen rotation pauses learning briefly', () => {
    const f = new HeadingFuser();
    const a = attitude(10, 0);
    for (let i = 0; i < 5; i++) f.update({ webkit: 10, alpha: a.alpha, beta: a.beta, gamma: 0, t: i * 16, screenAngle: 0 });
    const o = f.offset as number;
    for (let i = 5; i < 30; i++) f.update({ webkit: 77, alpha: a.alpha, beta: a.beta, gamma: 0, t: i * 16, screenAngle: 90 });
    expect(f.offset).toBe(o);
  });

  it('reset forgets the offset', () => {
    const f = new HeadingFuser();
    const a = attitude(10, 0);
    for (let i = 0; i < 5; i++) f.update({ webkit: 10, alpha: a.alpha, beta: a.beta, gamma: 0, t: i * 16 });
    expect(f.offset).not.toBeNull();
    f.reset();
    expect(f.offset).toBeNull();
  });
});
