import { describe, expect, it } from 'vitest';
import { cameraPose } from './pose';
import { circularLowPass, lowPass } from './filters';

describe('cameraPose', () => {
  it('upright phone (beta 90): heading = 360 - alpha, pitch 0', () => {
    for (const alpha of [0, 90, 200, 359]) {
      const p = cameraPose(alpha, 90, 0);
      expect(p.pitch).toBeCloseTo(0, 6);
      expect((p.heading + alpha) % 360).toBeCloseTo(0, 6);
      expect(p.roll).toBeCloseTo(0, 6);
    }
  });

  it('tilting the top back (beta > 90) raises the camera', () => {
    expect(cameraPose(0, 100, 0).pitch).toBeCloseTo(10, 6);
    expect(cameraPose(0, 80, 0).pitch).toBeCloseTo(-10, 6);
  });

  it('heading is stable when pitched (unlike 360-alpha at large gamma)', () => {
    // Pointing east (heading 90) with a 30° upward tilt: alpha=270, beta=120, gamma=0
    const p = cameraPose(270, 120, 0);
    expect(p.heading).toBeCloseTo(90, 5);
    expect(p.pitch).toBeCloseTo(30, 5);
  });

  it('roll: right edge raised gives positive roll', () => {
    expect(cameraPose(0, 90, -20).roll).toBeGreaterThan(0);
    expect(cameraPose(0, 90, 20).roll).toBeLessThan(0);
  });
});

describe('filters', () => {
  it('circular low-pass crosses 0/360 the short way', () => {
    const v = circularLowPass(350, 10, 0.5);
    expect(v).toBeCloseTo(0, 6);
    expect(circularLowPass(null, 400, 0.5)).toBe(40);
  });
  it('low-pass', () => {
    expect(lowPass(null, 5, 0.5)).toBe(5);
    expect(lowPass(0, 10, 0.25)).toBe(2.5);
  });
});

describe('headingUnreliable', () => {
  it('flags near-vertical cameras only', () => {
    expect(cameraPose(0, 90, 0).headingUnreliable).toBe(false);
    expect(cameraPose(0, 160, 0).headingUnreliable).toBe(false); // pitch 70
    expect(cameraPose(0, 175, 0).headingUnreliable).toBe(true); // pitch 85
    expect(cameraPose(0, 5, 0).headingUnreliable).toBe(true); // pointing down
  });
});

// Independent reference: build R = Rz(a) Rx(b) Ry(g) as explicit 3x3 matrices, rotate the camera axis (-Z).
type V3 = [number, number, number];
type M3 = [V3, V3, V3];
const rad = (d: number): number => (d * Math.PI) / 180;
const mul = (a: M3, b: M3): M3 => a.map((r) => [0, 1, 2].map((c) => r[0] * b[0][c] + r[1] * b[1][c] + r[2] * b[2][c])) as M3;
const Rz = (t: number): M3 => [[Math.cos(t), -Math.sin(t), 0], [Math.sin(t), Math.cos(t), 0], [0, 0, 1]];
const Rx = (t: number): M3 => [[1, 0, 0], [0, Math.cos(t), -Math.sin(t)], [0, Math.sin(t), Math.cos(t)]];
const Ry = (t: number): M3 => [[Math.cos(t), 0, Math.sin(t)], [0, 1, 0], [-Math.sin(t), 0, Math.cos(t)]];
const apply = (m: M3, v: V3): V3 => [0, 1, 2].map((r) => m[r][0] * v[0] + m[r][1] * v[1] + m[r][2] * v[2]) as V3;

describe('cameraPose vs independent rotation-matrix reference', () => {
  let seed = 12345;
  const rnd = (): number => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  it('matches forward-vector heading/pitch for random attitudes', () => {
    for (let i = 0; i < 500; i++) {
      const a = rnd() * 360, b = rnd() * 360 - 180, g = rnd() * 180 - 90;
      const R = mul(mul(Rz(rad(a)), Rx(rad(b))), Ry(rad(g)));
      const f = apply(R, [0, 0, -1]); // east, north, up
      const pitch = (Math.asin(f[2]) * 180) / Math.PI;
      const p = cameraPose(a, b, g);
      expect(p.pitch).toBeCloseTo(pitch, 6);
      if (Math.abs(pitch) < 89) {
        const heading = ((Math.atan2(f[0], f[1]) * 180) / Math.PI + 360) % 360;
        const d = Math.abs(((p.heading - heading + 540) % 360) - 180);
        expect(d).toBeLessThan(1e-6);
      }
      const right = apply(R, [1, 0, 0]);
      expect(p.roll).toBeCloseTo((Math.asin(right[2]) * 180) / Math.PI, 6);
    }
  });
  it('known attitudes: upright north, east, tilted up/down, face-up, face-down', () => {
    expect(cameraPose(0, 90, 0).heading).toBeCloseTo(0, 6);
    expect(cameraPose(270, 90, 0).heading).toBeCloseTo(90, 6); // alpha counter-clockwise: 270 -> east
    expect(cameraPose(180, 90, 0).heading).toBeCloseTo(180, 6);
    expect(cameraPose(90, 90, 0).heading).toBeCloseTo(270, 6);
    expect(cameraPose(0, 0, 0).pitch).toBeCloseTo(-90, 6); // flat face-up: camera looks at the ground
    expect(cameraPose(0, 180, 0).pitch).toBeCloseTo(90, 6); // face-down: camera looks at the sky
    expect(cameraPose(0, 135, 0).pitch).toBeCloseTo(45, 6);
  });
  it('landscape (beta~0, |gamma|~90, camera horizontal): pitch 0, roll +-90', () => {
    const l = cameraPose(0, 0, 90);
    expect(l.pitch).toBeCloseTo(0, 6);
    expect(Math.abs(l.roll)).toBeCloseTo(90, 6);
  });
  it('heading wraps into [0,360) and never NaN for finite or extreme input', () => {
    for (const [a, b, g] of [[-720, 90, 0], [1e6, 90, 0], [0, 90, 90], [0, 180, 0], [359.9999, 90, 0], [0, 400, -200]]) {
      const p = cameraPose(a, b, g);
      expect(Number.isFinite(p.heading) && Number.isFinite(p.pitch) && Number.isFinite(p.roll)).toBe(true);
      expect(p.heading).toBeGreaterThanOrEqual(0);
      expect(p.heading).toBeLessThan(360);
    }
  });
});

describe('filters robustness', () => {
  it('recover from a poisoned (non-finite) previous value', () => {
    expect(circularLowPass(NaN, 123, 0.2)).toBe(123);
    expect(lowPass(NaN, 5, 0.2)).toBe(5);
    expect(lowPass(Infinity, 5, 0.2)).toBe(5);
  });
  it('circular low-pass converges through the wrap in both directions', () => {
    let v = 359;
    for (let i = 0; i < 80; i++) v = circularLowPass(v, 1, 0.15);
    expect(Math.min(v, 360 - v)).toBeLessThan(1.1);
    let w = 1;
    for (let i = 0; i < 80; i++) w = circularLowPass(w, 359, 0.15);
    expect(Math.min(w, 360 - w)).toBeLessThan(1.1);
  });
});
