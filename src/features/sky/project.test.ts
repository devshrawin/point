import { describe, expect, it } from 'vitest';
import { project } from './project';

const cam = { hfovDeg: 60, width: 600, height: 800 };
const lvl = { heading: 90, pitch: 0, roll: 0 };

describe('projection', () => {
  it('center of view maps to screen center', () => {
    const p = project(90, 0, lvl, cam);
    expect(p.x).toBeCloseTo(300, 6);
    expect(p.y).toBeCloseTo(400, 6);
    expect(p.onScreen).toBe(true);
  });
  it('half hfov to the right lands on the right edge', () => {
    const p = project(120, 0, lvl, cam);
    expect(p.x).toBeCloseTo(600, 4);
  });
  it('objects to the right/up land right/up (y decreases upward)', () => {
    const p = project(100, 10, lvl, cam);
    expect(p.x).toBeGreaterThan(300);
    expect(p.y).toBeLessThan(400);
  });
  it('behind the camera is not in front', () => {
    const p = project(270, 0, lvl, cam);
    expect(p.inFront).toBe(false);
    expect(p.onScreen).toBe(false);
  });
  it('pitching up moves a horizon point down the screen', () => {
    const p = project(90, 0, { ...lvl, pitch: 20 }, cam);
    expect(p.y).toBeGreaterThan(400);
  });
  it('pitch: target at pitch angle is centered', () => {
    const p = project(90, 35, { ...lvl, pitch: 35 }, cam);
    expect(p.x).toBeCloseTo(300, 6);
    expect(p.y).toBeCloseTo(400, 6);
  });
  it('roll +90 (right edge up): a point above the axis appears to the right', () => {
    const p = project(90, 10, { ...lvl, roll: 90 }, cam);
    expect(p.x).toBeGreaterThan(300);
    expect(p.y).toBeCloseTo(400, 3);
  });
  it('wraps heading across north', () => {
    const p = project(5, 0, { heading: 355, pitch: 0, roll: 0 }, cam);
    expect(p.x).toBeGreaterThan(300);
    expect(p.onScreen).toBe(true);
  });
});
