// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { effectiveHfov } from './fov';

describe('effectiveHfov', () => {
  it('is unchanged when aspect ratios match', () => {
    expect(effectiveHfov(53, 1080, 1440, 300, 400)).toBeCloseTo(53, 6);
  });
  it('is unchanged when the pane is taller (width fits exactly after cover)', () => {
    // pane aspect narrower than video: height fits, width is cropped
    expect(effectiveHfov(53, 1080, 1440, 300, 600)).toBeLessThan(53);
  });
  it('crops horizontally for a narrow pane', () => {
    // video 3:4, pane 1:2 -> s = 600/1440, visible width fraction = 300/(1080*s) = 300/450
    const frac = 300 / 450;
    const expected = (2 * Math.atan(frac * Math.tan((53 * Math.PI) / 360)) * 180) / Math.PI;
    expect(effectiveHfov(53, 1080, 1440, 300, 600)).toBeCloseTo(expected, 6);
  });
  it('is unchanged when the pane is wider (vertical crop only)', () => {
    expect(effectiveHfov(53, 1080, 1440, 400, 300)).toBeCloseTo(53, 6);
  });
  it('falls back on unknown sizes', () => {
    expect(effectiveHfov(53, 0, 0, 300, 400)).toBe(53);
    expect(effectiveHfov(53, 1080, 1440, 0, 0)).toBe(53);
  });
});
