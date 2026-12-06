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
