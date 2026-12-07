import { describe, expect, it } from 'vitest';
import { activeFloorSpot, forgetFloor, loadFloorSpots, rememberFloor, rememberedFloor, setActiveFloorSpot } from './floors';
import { destination } from '../geo/math';

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe('floor spots', () => {
  const home = { lat: 19.07612, lon: 72.87754 };
  it('remembers a floor per spot and finds it again nearby', () => {
    const s = memStore();
    expect(rememberedFloor(home, s)).toBeNull();
    rememberFloor(home, 13, s, 1);
    expect(rememberedFloor(home, s)?.floor).toBe(13);
    expect(rememberedFloor(destination(home, 90, 40), s)?.floor).toBe(13);
    expect(rememberedFloor(destination(home, 90, 100), s)).toBeNull(); // next building along: not floor 13
    expect(rememberedFloor(destination(home, 90, 400), s)).toBeNull();
    expect(loadFloorSpots(s)[0]).toMatchObject({ lat: 19.0761, lon: 72.8775 });
  });
  it('replaces the floor of the same spot and survives junk', () => {
    const s = memStore();
    rememberFloor(home, 13, s, 1);
    rememberFloor(home, 0, s, 2);
    expect(loadFloorSpots(s)).toHaveLength(1);
    expect(rememberedFloor(home, s)?.floor).toBe(0);
    s.setItem('point.floors.v1', '{bad');
    expect(loadFloorSpots(s)).toEqual([]);
    s.setItem('point.floors.v1', JSON.stringify([{ lat: 'x' }, { lat: 1, lon: 2, floor: 3, t: 4 }]));
    expect(loadFloorSpots(s)).toHaveLength(1);
  });
  it('forgets a spot and tracks where the active manual floor was set', () => {
    const s = memStore();
    rememberFloor(home, 13, s, 1);
    forgetFloor(destination(home, 0, 30), s);
    expect(rememberedFloor(home, s)).toBeNull();
    expect(activeFloorSpot(s)).toBeNull();
    setActiveFloorSpot(home, s);
    expect(activeFloorSpot(s)).toEqual({ lat: 19.0761, lon: 72.8775 });
    setActiveFloorSpot(null, s);
    expect(activeFloorSpot(s)).toBeNull();
  });
});
