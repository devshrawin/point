import { describe, expect, it } from 'vitest';
import { destination } from '../../geo/math';
import { projectToScreen, type ArCamera, type ArPose } from './project';

const cam: ArCamera = { hfovDeg: 60, width: 1000, height: 2000 };
const pose: ArPose = { lat: 46, lon: 8, eyeElev: 1000, heading: 0, pitch: 0, roll: 0 };
const at = (brg: number, d: number, elev: number) => ({ ...destination(pose, brg, d), elev });

describe('projectToScreen', () => {
  it('straight ahead at eye level is centred', () => {
    const p = projectToScreen(pose, at(0, 1000, 1000 + 0.0785), cam);
    expect(p.x).toBeCloseTo(500, 0);
    expect(p.y).toBeCloseTo(1000, 0);
    expect(p.visible).toBe(true);
    expect(p.distance).toBeCloseTo(1000, -1);
  });
  it('10 degrees right follows pinhole formula', () => {
    const t = at(10, 2000, 1000 + (2000 * 2000) / (2 * 6371000) * 0.87);
    const p = projectToScreen(pose, t, cam);
    const expected = 500 + (Math.tan((10 * Math.PI) / 180) / Math.tan((30 * Math.PI) / 180)) * 500;
    expect(p.x).toBeCloseTo(expected, 0);
    expect(p.y).toBeCloseTo(1000, 0);
    expect(p.bearing).toBeCloseTo(10, 1);
  });
  it('behind is not visible', () => {
    const p = projectToScreen(pose, at(180, 1000, 1000), cam);
    expect(p.visible).toBe(false);
    expect(p.inFront).toBe(false);
  });
  it('target above eye appears higher (smaller y); pitch up moves it down', () => {
    const t = at(0, 5000, 1500);
    const a = projectToScreen(pose, t, cam);
    expect(a.elevAngle).toBeGreaterThan(5);
    expect(a.y).toBeLessThan(1000);
    const b = projectToScreen({ ...pose, pitch: 5 }, t, cam);
    expect(b.y).toBeGreaterThan(a.y);
  });
  it('curvature lowers distant targets', () => {
    const near = projectToScreen(pose, at(0, 50000, 1000), cam);
    expect(near.elevAngle).toBeLessThan(-0.1);
  });
  it('roll rotates the scene (right edge up lowers right-side targets)', () => {
    const t = at(10, 2000, 1000 + 2000 * 2000 / (2 * 6371000) * 0.87);
    const flat = projectToScreen(pose, t, cam);
    const rolled = projectToScreen({ ...pose, roll: 20 }, t, cam);
    expect(rolled.y).toBeGreaterThan(flat.y);
    const dx = flat.x - 500, dy = flat.y - 1000;
    const r = (20 * Math.PI) / 180;
    // image rotates clockwise on screen by roll
    expect(rolled.x - 500).toBeCloseTo(dx * Math.cos(r) - dy * Math.sin(r), 0);
    expect(rolled.y - 1000).toBeCloseTo(dx * Math.sin(r) + dy * Math.cos(r), 0);
  });
  it('heading wraps correctly', () => {
    const p = projectToScreen({ ...pose, heading: 350 }, at(350, 1000, 1000), cam);
    expect(p.x).toBeCloseTo(500, 0);
  });
});
