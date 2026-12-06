import { describe, expect, it, vi } from 'vitest';
import { createPoiService, parseOverpass } from './pois';

const fixture = {
  elements: [
    { type: 'node', id: 1, lat: 46.1, lon: 8.1, tags: { natural: 'peak', name: 'Piz Test', ele: '3012' } },
    { type: 'node', id: 2, lat: 46.2, lon: 8.2, tags: { natural: 'peak', name: 'No Ele' } },
    { type: 'node', id: 3, lat: 46.0, lon: 8.0, tags: { place: 'village', name: 'Dorf' } },
    { type: 'way', id: 4, center: { lat: 46.05, lon: 8.05 }, tags: { man_made: 'tower', name: 'Turm', height: '120 m' } },
    { type: 'way', id: 5, center: { lat: 46.06, lon: 8.06 }, tags: { building: 'yes', name: 'Hochhaus', height: '50' } },
    { type: 'node', id: 6, lat: 46.3, lon: 8.3, tags: { historic: 'castle', name: 'Burg' } },
    { type: 'node', id: 7, lat: 46.3, lon: 8.3, tags: { natural: 'peak' } },
    { type: 'node', id: 8, lat: 46.3, lon: 8.3, tags: { amenity: 'cafe', name: 'Cafe' } },
  ],
};

describe('parseOverpass', () => {
  const pois = parseOverpass(fixture);
  it('parses kinds and drops unnamed/unknown', () => {
    expect(pois.map((p) => p.id)).toEqual(['node/1', 'node/2', 'node/3', 'way/4', 'way/5', 'node/6']);
    expect(pois[0]).toMatchObject({ name: 'Piz Test', kind: 'peak', elev: 3012 });
    expect(pois[1].elev).toBeUndefined();
    expect(pois[2]).toMatchObject({ kind: 'place', subtype: 'village' });
    expect(pois[3]).toMatchObject({ kind: 'tower', lat: 46.05, heightAboveGround: 120 });
    expect(pois[4]).toMatchObject({ kind: 'building', heightAboveGround: 50 });
    expect(pois[5].kind).toBe('landmark');
  });
  it('tolerates garbage', () => {
    expect(parseOverpass(null)).toEqual([]);
    expect(parseOverpass({})).toEqual([]);
  });
});

describe('createPoiService', () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  it('caches by grid, fills elevation, rate-limits', async () => {
    let t = 0;
    const fetcher = vi.fn(async () => fixture);
    const elevationAt = vi.fn(async () => 2500);
    const s = createPoiService({ fetcher, elevationAt, now: () => t, storage: store() });
    const a = await s.getPois(46.0, 8.0);
    expect(a.find((p) => p.id === 'node/2')?.elev).toBe(2500);
    await s.getPois(46.001, 8.001);
    expect(fetcher).toHaveBeenCalledTimes(1);
    t = 5000;
    expect(await s.getPois(47.5, 9.5)).toEqual([]); // rate limited, nothing cached
    expect(fetcher).toHaveBeenCalledTimes(1);
    t = 31000;
    await s.getPois(47.5, 9.5);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('uses storage across instances and expires after TTL', async () => {
    let t = 0;
    const st = store();
    const f1 = vi.fn(async () => fixture);
    await createPoiService({ fetcher: f1, now: () => t, storage: st }).getPois(46, 8);
    const f2 = vi.fn(async () => fixture);
    const s2 = createPoiService({ fetcher: f2, now: () => t, storage: st });
    await s2.getPois(46, 8);
    expect(f2).not.toHaveBeenCalled();
    t = 25 * 3600 * 1000;
    await s2.getPois(46, 8);
    expect(f2).toHaveBeenCalledTimes(1);
  });
  it('falls back to cache on fetch failure', async () => {
    const s = createPoiService({ fetcher: async () => { throw new Error('x'); }, storage: store() });
    expect(await s.getPois(1, 1)).toEqual([]);
  });
  describe('storage eviction', () => {
    const mk = (limit = Infinity) => {
      const data = new Map<string, string>();
      return {
        data,
        get length() { return data.size; },
        key: (i: number) => [...data.keys()][i] ?? null,
        getItem: (k: string) => data.get(k) ?? null,
        removeItem: (k: string) => void data.delete(k),
        setItem(k: string, v: string) {
          let total = v.length;
          for (const [kk, vv] of data) if (kk !== k) total += vv.length;
          if (total > limit) throw new DOMException('q', 'QuotaExceededError');
          data.set(k, v);
        },
      };
    };
    it('keeps at most N cells, evicting oldest', async () => {
      let t = 0;
      const st = mk();
      const s = createPoiService({ fetcher: async () => fixture, now: () => (t += 60000), storage: st, minIntervalMs: 0, maxStoredCells: 3 });
      for (let i = 0; i < 6; i++) await s.getPois(10 + i, 5);
      const cells = Object.keys(JSON.parse(st.data.get('pt-ar-pois:__index') as string));
      expect(cells.length).toBe(3);
      expect([...st.data.keys()].filter((k) => !k.endsWith('__index')).length).toBe(3);
    });
    it('purges and retries once on quota', async () => {
      const st = mk(1500);
      st.data.set('pt-ar-pois:junk', 'y'.repeat(1400));
      const s = createPoiService({ fetcher: async () => fixture, now: () => 1, storage: st });
      await s.getPois(46, 8);
      expect(st.data.has('pt-ar-pois:junk')).toBe(false);
      const s2 = createPoiService({ fetcher: vi.fn(async () => fixture), now: () => 2, storage: st });
      expect((await s2.getPois(46, 8)).length).toBe(6);
    });
  });
});
