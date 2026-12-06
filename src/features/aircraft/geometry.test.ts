import { describe, expect, it } from 'vitest';
import { curvatureDrop, destination } from '../../geo/math';
import { edgeAnchor, observe, project } from './geometry';

const obs = { lat: 45, lon: 7, eyeElev: 0 };
const cam = { hfovDeg: 60, width: 600, height: 800 };

describe('observe', () => {
  it('aircraft 10 km north at 3000 m', () => {
    const p = destination(obs, 0, 10_000);
    const g = observe(obs, { ...p, altM: 3000 });
    expect(g.groundDist).toBeCloseTo(10_000, -1);
    expect(g.azimuth).toBeLessThan(0.01 + 0);
    const expected = (Math.atan((3000 - curvatureDrop(10_000)) / 10_000) * 180) / Math.PI;
    expect(g.elevation).toBeCloseTo(expected, 2);
    expect(g.slant).toBeCloseTo(Math.hypot(10_000, 3000), -1);
  });
  it('azimuth east', () => {
    const p = destination(obs, 90, 5000);
    expect(observe(obs, { ...p, altM: 0 }).azimuth).toBeCloseTo(90, 1);
  });
  it('curvature lowers distant targets', () => {
    const p = destination(obs, 0, 200_000);
    expect(observe(obs, { ...p, altM: 0 }).elevation).toBeLessThan(-0.5);
  });
});

describe('project', () => {
  it('centre', () => {
    const r = project(90, 20, { heading: 90, pitch: 20, roll: 0 }, cam);
    expect(r.onScreen).toBe(true);
    expect(r.x).toBeCloseTo(300, 3);
    expect(r.y).toBeCloseTo(400, 3);
  });
  it('right and up', () => {
    const r = project(100, 10, { heading: 90, pitch: 0, roll: 0 }, cam);
    expect(r.x).toBeGreaterThan(300);
    expect(r.y).toBeLessThan(400);
  });
  it('edge of FOV matches hfov', () => {
    const r = project(120, 0, { heading: 90, pitch: 0, roll: 0 }, cam); // +30deg = half hfov
    expect(r.x).toBeCloseTo(600, 3);
  });
  it('off-screen and behind', () => {
    expect(project(180, 0, { heading: 0, pitch: 0, roll: 0 }, cam).inFront).toBe(false);
    const r = project(90, 0, { heading: 0, pitch: 0, roll: 0 }, cam);
    expect(r.onScreen).toBe(false);
    expect(r.screenAngle).toBeCloseTo(Math.PI / 2, 3); // to the right
  });
  it('roll rotates the world', () => {
    // device rolled 90deg clockwise: a target above the horizon appears to the left
    const r = project(0, 10, { heading: 0, pitch: 0, roll: -90 }, cam);
    expect(r.x).toBeLessThan(300);
  });
});

describe('edgeAnchor', () => {
  it('places arrows on the margin', () => {
    const r = edgeAnchor(Math.PI / 2, 600, 800, 20);
    expect(r.x).toBeCloseTo(580, 3);
    expect(r.y).toBeCloseTo(400, 3);
    const up = edgeAnchor(0, 600, 800, 20);
    expect(up.y).toBeCloseTo(20, 3);
  });
});
