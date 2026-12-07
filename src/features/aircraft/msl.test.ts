import { describe, expect, it, vi } from 'vitest';
import { geoidUndulation } from '../../sensors/geoid';
import { createMslConverter } from './msl';

describe('geoid undulation for aircraft', () => {
  it('known N: Zurich ~ +48 m, Mumbai region strongly negative', () => {
    expect(geoidUndulation(47.37, 8.54)).toBeGreaterThan(44);
    expect(geoidUndulation(47.37, 8.54)).toBeLessThan(52);
    expect(geoidUndulation(19.07, 72.88)).toBeLessThan(-50);
  });
  it('converts only ellipsoidal altitudes and caches per 0.5 deg cell', () => {
    const n = vi.fn(() => 48);
    const conv = createMslConverter(n);
    const mk = (id: string, lat: number, e: boolean) => ({ id, lat, lon: 8.5, altM: 1000, onGround: false, lastSeenTs: 0, altEllipsoidal: e });
    const out = conv([mk('a', 47.4, true), mk('b', 47.45, true), mk('c', 47.4, false), mk('d', 49, true)]);
    expect(out.map((x) => x.altM)).toEqual([952, 952, 1000, 952]);
    expect(n).toHaveBeenCalledTimes(2);
  });
  it('elevation angle changes by the expected amount', async () => {
    const { observe } = await import('./geometry');
    const obs = { lat: 47.37, lon: 8.54, eyeElev: 440 };
    const east = { lat: 47.37, lon: 8.54 + 5000 / (111320 * Math.cos((47.37 * Math.PI) / 180)) };
    const raw = observe(obs, { ...east, altM: 1440 }).elevation;
    const msl = observe(obs, { ...east, altM: 1440 - geoidUndulation(47.37, 8.54) }).elevation;
    expect(raw - msl).toBeGreaterThan(0.45); // ~48 m over 5 km = 0.55 deg
  });
});
