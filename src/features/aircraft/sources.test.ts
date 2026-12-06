import { describe, expect, it } from 'vitest';
import adsblol from './fixtures/adsblol.json';
import airplanes from './fixtures/airplaneslive.json';
import opensky from './fixtures/opensky.json';
import { adsbLol, airplanesLive, openSky, parseOpenSky, parseReadsb } from './sources';

describe('readsb parsing (adsb.lol / airplanes.live)', () => {
  it('parses airborne aircraft and drops position-less ones', () => {
    const list = adsbLol.parse(adsblol, 1_000_000);
    expect(list.find((a) => a.id === 'nopos1')).toBeUndefined();
    const a = list.find((x) => x.id === 'a1b2c3')!;
    expect(a.callsign).toBe('UAL123');
    expect(a.altM).toBeCloseTo(11300 * 0.3048, 3); // geometric preferred
    expect(a.speedMps).toBeCloseTo(420.5 * 0.514444, 3);
    expect(a.vertRateMps).toBeCloseTo(-600 * 0.00508, 4);
    expect(a.type).toBe('B738');
    expect(a.reg).toBe('N12345');
    expect(a.onGround).toBe(false);
    // client receive clock minus `seen_pos`, NOT the server `now`
    expect(a.lastSeenTs).toBe(1_000_000 - 1500);
  });
  it('handles ground aircraft and falls back to baro altitude', () => {
    const g = parseReadsb(adsblol, 0).find((x) => x.id === 'a3e65d')!;
    expect(g.onGround).toBe(true);
    expect(g.altM).toBe(0);
    const b = parseReadsb({ ac: [{ hex: 'ABCDEF', lat: 1, lon: 2, alt_baro: 1000 }] }, 5000)[0]!;
    expect(b.id).toBe('abcdef');
    expect(b.altM).toBeCloseTo(304.8, 3);
    expect(b.lastSeenTs).toBe(5000);
  });
  it('airplanes.live shares the format', () => {
    expect(airplanesLive.parse(airplanes, 0).length).toBe(adsbLol.parse(adsblol, 0).length);
  });
  it('rejects bad payloads', () => {
    expect(() => parseReadsb({}, 0)).toThrow();
  });
  it('builds URLs with nm radius', () => {
    expect(adsbLol.buildUrl(40.64, -73.78, 40)).toBe('https://api.adsb.lol/v2/point/40.6400/-73.7800/22');
    expect(airplanesLive.buildUrl(0, 0, 1000)).toContain('/250');
  });
});

describe('OpenSky parsing', () => {
  it('parses state vectors in SI units', () => {
    const list = openSky.parse(opensky, 10_000);
    expect(list.map((a) => a.id)).toEqual(['a1b2c3', 'abc123']);
    const a = list[0]!;
    expect(a.callsign).toBe('UAL123');
    expect(a.altM).toBe(11200); // geo preferred
    expect(a.speedMps).toBe(216.3);
    expect(a.lastSeenTs).toBe(10_000 - 2000); // time(server) - time_position = 2 s
    expect(list[1]!.onGround).toBe(true);
    expect(list[1]!.callsign).toBeUndefined();
  });
  it('ignores a skewed server clock for readsb ages', () => {
    const [x] = parseReadsb({ now: 1, ac: [{ hex: 'a', lat: 1, lon: 2, seen: 3 }] }, 50_000);
    expect(x!.lastSeenTs).toBe(47_000);
  });
  it('handles null states and bad payloads', () => {
    expect(parseOpenSky({ states: null }, 0)).toEqual([]);
    expect(() => parseOpenSky({}, 0)).toThrow();
  });
  it('builds a bbox query', () => {
    const u = new URL(openSky.buildUrl(40, -74, 50));
    expect(Number(u.searchParams.get('lamax')) - Number(u.searchParams.get('lamin'))).toBeCloseTo(2 * 50 / 111.32, 2);
  });
});
