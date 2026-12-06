import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocks, saveLocks } from './locks';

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

describe('saveLocks', () => {
  function quotaStore(poiKeys: string[]) {
    const data = new Map<string, string>(poiKeys.map((k) => [k, 'x']));
    let full = poiKeys.length > 0;
    return {
      data,
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      removeItem: (k: string) => { data.delete(k); if (![...data.keys()].some((x) => x.startsWith('pt-ar-pois:'))) full = false; },
      setItem(k: string, v: string) { if (full) throw new DOMException('q', 'QuotaExceededError'); data.set(k, v); },
    };
  }
  it('returns true on success', () => {
    vi.stubGlobal('localStorage', quotaStore([]));
    expect(saveLocks([])).toBe(true);
  });
  it('purges POI cache and retries on quota', () => {
    const st = quotaStore(['pt-ar-pois:1:2', 'pt-ar-pois:__index', 'other']);
    vi.stubGlobal('localStorage', st);
    expect(saveLocks([pin as never])).toBe(true);
    expect(st.data.has('pt-ar-pois:1:2')).toBe(false);
    expect(st.data.has('other')).toBe(true);
    expect(st.data.has('point.locks.v1')).toBe(true);
  });
  it('returns false when still failing', () => {
    vi.stubGlobal('localStorage', { length: 0, key: () => null, removeItem: () => undefined, getItem: () => null, setItem: () => { throw new Error('q'); } });
    expect(saveLocks([])).toBe(false);
  });
});
