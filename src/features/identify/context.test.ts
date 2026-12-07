import { describe, expect, it } from 'vitest';
import { bucketDistance, angleDiff, bearingDeg, buildContext, distanceM, matchPoi, selectPois } from './context';

const user = { lat: 50, lon: 10 };
// ~1 km away at a given bearing (small-distance approximation)
function at(b: number, km: number, name: string) {
  const r = (b * Math.PI) / 180;
  return { name, lat: user.lat + (km / 111.2) * Math.cos(r), lon: user.lon + (km / (111.2 * Math.cos((50 * Math.PI) / 180))) * Math.sin(r) };
}

describe('angles', () => {
  it('wraps at 0/360', () => {
    expect(angleDiff(359, 1)).toBe(2);
    expect(angleDiff(10, 350)).toBe(20);
    expect(angleDiff(0, 180)).toBe(180);
  });
  it('bearing north/east', () => {
    expect(bearingDeg(0, 0, 1, 0)).toBeCloseTo(0);
    expect(bearingDeg(0, 0, 0, 1)).toBeCloseTo(90);
  });
});

describe('selectPois', () => {
  it('picks within +-10 deg across the north wrap, nearest first', () => {
    const pois = [at(355, 3, 'far-west'), at(5, 1, 'near-east'), at(20, 1, 'out'), at(180, 1, 'behind')];
    expect(selectPois(user, 0, pois).map((p) => p.name)).toEqual(['near-east', 'far-west']);
    expect(selectPois(user, 360, pois).map((p) => p.name)).toEqual(['near-east', 'far-west']);
  });
  it('caps at 8, dedupes names and skips unnamed', () => {
    const pois = Array.from({ length: 12 }, (_, i) => at(0, 1 + i, `p${i}`));
    pois.push({ ...at(0, 0.5, 'p3'), name: 'P3' }, { ...at(0, 0.4, ' '), name: ' ' });
    const out = selectPois(user, 0, pois);
    expect(out).toHaveLength(8);
    expect(out.filter((p) => p.name.toLowerCase() === 'p3')).toHaveLength(1);
    expect(out.every((p) => p.name.trim())).toBe(true);
  });
  it('respects max distance', () => {
    expect(selectPois(user, 0, [at(0, 30, 'x')])).toEqual([]);
  });
});

describe('buildContext', () => {
  it('assembles fields and local time', () => {
    const c = buildContext({
      user,
      heading: -5,
      pitch: 3.04,
      target: { lat: 1, lon: 2, distanceM: 1234.6, elevationM: 80.2, method: 'terrain' },
      pois: [at(355, 2, 'A')],
      now: new Date(2026, 11, 6, 14, 5),
    });
    expect(c.heading).toBe(355);
    expect(c.pitch).toBe(3);
    expect(c.target).toEqual({ lat: 1, lon: 2, elevationM: 80, method: 'terrain' });
    expect(c.pois.map((p) => p.name)).toEqual(['A']);
    expect(c.localTime).toBe('2026-12-06 14:05 (Sunday)');
  });
  it('sends only a coarse (~110 m) home position, and derives POI distance/bearing buckets from that rounded position', () => {
    const c = buildContext({
      user: { lat: 46.502345, lon: 8.007891 },
      heading: 0,
      target: { lat: 46.51234567, lon: 8.00123456 },
      pois: [{ name: 'North', lat: 46.51, lon: 8.007891 }],
    });
    expect(c.user).toEqual({ lat: 46.502, lon: 8.008 });
    expect(c.target).toEqual({ lat: 46.512, lon: 8.001 });
    expect(c.pois[0]!.distanceM).toBe(bucketDistance(distanceM(46.502, 8.008, 46.51, 8.007891)));
    expect(c.pois[0]!.bearingDeg % 5).toBe(0);
  });
  it('cannot be back-projected to the exact position (error >= 60 m with only a 100 m distance bucket)', () => {
    const real = { lat: 46.50049, lon: 8.00049 };
    const heading = 30;
    const dist = 5040;
    const t = { lat: real.lat + (dist * Math.cos((heading * Math.PI) / 180)) / 111195, lon: real.lon + (dist * Math.sin((heading * Math.PI) / 180)) / (111195 * Math.cos((real.lat * Math.PI) / 180)) };
    const c = buildContext({ user: real, heading, target: { ...t, distanceM: dist } });
    expect(JSON.stringify(c)).not.toMatch(/"distanceM"/);
    const back = {
      lat: c.target!.lat - (bucketDistance(dist) * Math.cos((c.heading! * Math.PI) / 180)) / 111195,
      lon: c.target!.lon - (bucketDistance(dist) * Math.sin((c.heading! * Math.PI) / 180)) / (111195 * Math.cos((real.lat * Math.PI) / 180)),
    };
    expect(distanceM(real.lat, real.lon, back.lat, back.lon)).toBeGreaterThanOrEqual(60);
  });
  it('no heading → no pois', () => {
    expect(buildContext({ user, pois: [at(0, 1, 'A')] }).pois).toEqual([]);
  });
});

describe('matchPoi', () => {
  const pois = [{ name: 'Eiffel Tower' }, { name: 'Café du Monde' }];
  it('matches exact, accent/case-insensitive and containment', () => {
    expect(matchPoi('eiffel tower', pois)).toBe(pois[0]);
    expect(matchPoi('The Eiffel Tower (Paris)', pois)).toBe(pois[0]);
    expect(matchPoi('Cafe du Monde', pois)).toBe(pois[1]);
    expect(matchPoi('Oak tree', pois)).toBeNull();
    expect(matchPoi(null, pois)).toBeNull();
  });
});

describe('bucketDistance', () => {
  it('50 m below 1 km, 100 m above', () => {
    expect(bucketDistance(123)).toBe(100);
    expect(bucketDistance(976)).toBe(1000);
    expect(bucketDistance(1234)).toBe(1200);
    expect(bucketDistance(5049)).toBe(5000);
  });
});
