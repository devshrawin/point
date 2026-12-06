import { describe, expect, it } from 'vitest';
import { makeScreenProjector, skylineScreenPath } from './overlay';
import type { HorizonProfile } from './profile';

const cam = { hfovDeg: 60, width: 400, height: 800 };

describe('overlay projection', () => {
  it('centre, right of heading, roll', () => {
    const p = makeScreenProjector({ heading: 90, pitch: 0, roll: 0 }, cam)!;
    const c = p(90, 0)!;
    expect(c.x).toBeCloseTo(200, 3);
    expect(c.y).toBeCloseTo(400, 3);
    expect(p(100, 0)!.x).toBeGreaterThan(200);
    expect(p(90, 5)!.y).toBeLessThan(400);
    expect(p(270, 0)).toBeNull();
    // roll +: right edge up => world right-of-centre appears lower on screen
    const r = makeScreenProjector({ heading: 90, pitch: 0, roll: 10 }, cam)!;
    expect(r(100, 0)!.y).toBeGreaterThan(400);
  });

  it('skyline path', () => {
    const h: HorizonProfile = { lat: 0, lon: 0, eyeElev: 0, azStepDeg: 1, count: 360, angles: new Float32Array(360), dists: new Float32Array(360), maxDist: 1, missing: 0 };
    const segs = skylineScreenPath(h, { heading: 0, pitch: 0, roll: 0 }, cam);
    expect(segs.length).toBeGreaterThan(0);
    const mid = segs.flat().find((s) => Math.abs(s.x - 200) < 3)!;
    expect(mid.y).toBeCloseTo(400, 0);
  });
});
