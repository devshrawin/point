import { describe, expect, it } from 'vitest';
import { destination } from '../../geo/math';
import { checkVisibility, lineOfSight } from './visibility';

const eye = { lat: 46, lon: 8, elev: 1000 };
const target = { ...destination(eye, 90, 10000), elev: 1500 };
// Ridge at ~5 km east of the eye.
const ridge = (h: number) => (lat: number, lon: number) => {
  const d = Math.hypot((lon - eye.lon) * 111320 * Math.cos((46 * Math.PI) / 180), (lat - eye.lat) * 110574);
  return d > 4500 && d < 5500 ? h : 500;
};

describe('lineOfSight', () => {
  it('visible over flat terrain', async () => {
    const r = await lineOfSight(eye, target, () => 500);
    expect(r.visible).toBe(true);
    expect(r.minClearance).toBeGreaterThan(0);
  });
  it('blocked by a tall ridge', async () => {
    const r = await lineOfSight(eye, target, ridge(1600));
    expect(r.visible).toBe(false);
    expect(r.minClearance).toBeLessThan(0);
  });
  it('clear over a low ridge', async () => {
    expect((await lineOfSight(eye, target, ridge(1100))).visible).toBe(true);
  });
  it('curvature hides distant low targets', async () => {
    const far = { ...destination(eye, 90, 60000), elev: 500 };
    expect((await lineOfSight({ ...eye, elev: 520 }, far, () => 500)).visible).toBe(false);
  });
  it('caps samples and handles async/unknown terrain', async () => {
    let n = 0;
    await lineOfSight(eye, target, async () => { n++; return null; }, { maxSamples: 1000 });
    expect(n).toBeLessThanOrEqual(64);
  });
  it('checkVisibility limits candidates by priority', async () => {
    const c = [0, 1, 2, 3].map((i) => ({ id: `p${i}`, ...target, priority: i }));
    const m = await checkVisibility(eye, c, ridge(1600), { maxCandidates: 2 });
    expect([...m.keys()].sort()).toEqual(['p2', 'p3']);
  });
});
