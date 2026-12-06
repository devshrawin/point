import { describe, expect, it } from 'vitest';
import { declutter, poiPriority, type LabelInput } from './declutter';

describe('declutter', () => {
  it('places without overlap and caps count', () => {
    const labels: LabelInput[] = [];
    for (let i = 0; i < 60; i++) {
      labels.push({ id: `l${i}`, x: 300 + (i % 5) * 10, y: 700 + (i % 3) * 5, width: 90, height: 36, priority: i });
    }
    const out = declutter(labels, { screenWidth: 600, screenHeight: 800, maxLabels: 25 });
    expect(out.length).toBeGreaterThan(5);
    expect(out.length).toBeLessThanOrEqual(25);
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i], b = out[j];
        const overlap = a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
        expect(overlap).toBe(false);
      }
    }
    for (const p of out) {
      expect(p.top).toBeGreaterThanOrEqual(0);
      expect(p.left).toBeGreaterThanOrEqual(0);
      expect(p.left + p.width).toBeLessThanOrEqual(600);
    }
  });
  it('highest priority gets the closest slot; stacked ones get leaders', () => {
    const out = declutter(
      [
        { id: 'lo', x: 200, y: 300, width: 80, height: 30, priority: 1 },
        { id: 'hi', x: 200, y: 300, width: 80, height: 30, priority: 9 },
      ],
      { screenWidth: 400, screenHeight: 600 },
    );
    const hi = out.find((o) => o.id === 'hi')!;
    const lo = out.find((o) => o.id === 'lo')!;
    expect(hi.top).toBeGreaterThan(lo.top);
    expect(lo.leader).toBe(true);
  });
  it('priority favours big peaks and nearness', () => {
    expect(poiPriority('peak', 10000, 4000)).toBeGreaterThan(poiPriority('peak', 10000, 500));
    expect(poiPriority('peak', 1000, 2000)).toBeGreaterThan(poiPriority('peak', 20000, 2000));
    expect(poiPriority('peak', 10000, 2000)).toBeGreaterThan(poiPriority('building', 10000));
  });
});
