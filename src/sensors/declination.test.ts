import { describe, expect, it } from 'vitest';
import { declinationReady, getDeclination } from './declination';

describe('declination', () => {
  it('matches known WMM values roughly', async () => {
    expect(getDeclination(0, 0)).toBe(0); // not loaded yet
    await declinationReady();
    // Seattle ~ +15° E, Boston ~ -14° W (2025)
    expect(getDeclination(47.6, -122.3, new Date('2025-06-01'))).toBeGreaterThan(13);
    expect(getDeclination(42.36, -71.06, new Date('2025-06-01'))).toBeLessThan(-12);
  });
  it('is finite for any input', () => {
    expect(Number.isFinite(getDeclination(0, 0))).toBe(true);
  });
});
