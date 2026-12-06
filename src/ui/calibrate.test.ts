import { describe, expect, it } from 'vitest';
import { accuracyProgress, CoverageTracker } from './calibrate';

describe('CoverageTracker', () => {
  it('completes after a figure-8 sweep', () => {
    const c = new CoverageTracker();
    for (let i = 0; i < 40; i++) c.add((i * 20) % 360, 40 * Math.sin(i / 6), 40 * Math.sin(i / 3));
    expect(c.done).toBe(true);
    expect(c.progress).toBe(1);
  });
  it('stays incomplete when held still', () => {
    const c = new CoverageTracker();
    for (let i = 0; i < 100; i++) c.add(10 + (i % 3), 80, 2);
    expect(c.done).toBe(false);
    expect(c.progress).toBeLessThan(0.97);
  });
});

describe('accuracyProgress', () => {
  it('maps accuracy to fill', () => {
    expect(accuracyProgress(45)).toBe(0);
    expect(accuracyProgress(15)).toBe(1);
    expect(accuracyProgress(5)).toBe(1);
    expect(accuracyProgress(30)).toBeCloseTo(0.5);
  });
});
