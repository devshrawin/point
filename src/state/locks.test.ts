import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocks } from './locks';

const pin = { id: 'a', ts: 1, lat: 46, lon: 8, elevation: null, distance: 10, bearing: 5, method: 'terrain' };

function stub(raw: string | null) {
  vi.stubGlobal('localStorage', { getItem: () => raw, setItem: () => undefined });
}

afterEach(() => vi.unstubAllGlobals());

describe('loadLocks', () => {
  it('drops corrupt entries and keeps valid ones', () => {
    stub(
      JSON.stringify([pin, null, 5, { ...pin, id: 'b', lat: null }, { ...pin, id: 'c', lon: 'x' }, { ...pin, id: 'd', lat: 95 }, { ...pin, id: 'e', distance: 'far' }, { ...pin, id: 'f', name: 3 }]),
    );
    const l = loadLocks();
    expect(l.map((p) => p.id)).toEqual(['a']);
  });
  it('returns [] for garbage', () => {
    stub('{not json');
    expect(loadLocks()).toEqual([]);
  });
});
