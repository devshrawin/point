import { describe, expect, it, vi } from 'vitest';
import { clampCanvasSize, coverSourceRect, dataUrlToBlob, infoLines } from './compose';
import { dmsRationals, encodeAscii, formatOffset, exifOffset, insertExif, parseExif } from './exif';
import { createDbCache, createGallery, createMemoryStore, withFallback, type ShotStore } from './gallery';
import type { CaptureInfo } from './types';

// Minimal valid 1x1 JPEG.
const TINY_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const tiny = (): Uint8Array => Uint8Array.from(atob(TINY_B64), (c) => c.charCodeAt(0));

const info = (over: Partial<CaptureInfo> = {}): CaptureInfo => ({
  me: { lat: 47.3769, lon: 8.5417, altM: 408.25 },
  target: { lat: 46.5, lon: 9.1, distanceM: 2400, method: 'terrain', elevationM: 1234 },
  heading: 123.45,
  pitch: 2,
  time: new Date(2024, 5, 7, 14, 30, 9).getTime(),
  ...over,
});

describe('coverSourceRect', () => {
  it('crops sides when video is wider than pane', () => {
    const r = coverSourceRect(1920, 1080, 400, 800);
    expect(r.sh).toBeCloseTo(1080);
    expect(r.sw).toBeCloseTo(540);
    expect(r.sx).toBeCloseTo((1920 - 540) / 2);
    expect(r.sy).toBeCloseTo(0);
  });
  it('crops top/bottom when video is taller than pane', () => {
    const r = coverSourceRect(1080, 1920, 800, 400);
    expect(r.sw).toBeCloseTo(1080);
    expect(r.sh).toBeCloseTo(540);
    expect(r.sy).toBeCloseTo((1920 - 540) / 2);
  });
  it('is identity for same aspect', () => {
    expect(coverSourceRect(640, 480, 320, 240)).toEqual({ sx: 0, sy: 0, sw: 640, sh: 480 });
  });
});

describe('exif', () => {
  it('round-trips GPS, direction, date, description', () => {
    const src = tiny();
    const out = insertExif(src, info());
    expect(out[2]).toBe(0xff);
    expect(out[3]).toBe(0xe1);
    expect(out.length).toBeGreaterThan(src.length);
    const p = parseExif(out)!;
    expect(p.software).toBe('Point');
    expect(p.dateTimeOriginal).toBe('2024:06:07 14:30:09');
    expect(p.description).toContain('46.500000,9.100000');
    expect(p.description).toContain('2400 m');
    expect(p.gps.latRef).toBe('N');
    expect(p.gps.lonRef).toBe('E');
    expect(p.gps.lat).toBeCloseTo(47.3769, 5);
    expect(p.gps.lon).toBeCloseTo(8.5417, 5);
    expect(p.gps.alt).toBeCloseTo(408.25, 2);
    expect(p.gps.altRef).toBe(0);
    expect(p.gps.dir).toBeCloseTo(123.45, 2);
    expect(p.gps.dirRef).toBe('T');
    // rest of JPEG preserved
    // JFIF APP0 is replaced by the Exif APP1; everything after it is preserved.
    const app0 = src[2] === 0xff && src[3] === 0xe0 ? 2 + ((src[4]! << 8) | src[5]!) : 0;
    const rest = src.slice(2 + app0);
    expect(Array.from(out.slice(out.length - rest.length))).toEqual(Array.from(rest));
    expect(out[2]).toBe(0xff);
    expect(out[3]).toBe(0xe1);
  });
  it('handles S/W refs and below sea level', () => {
    const p = parseExif(insertExif(tiny(), info({ me: { lat: -33.86, lon: -151.2, altM: -10 }, heading: -90 })))!;
    expect(p.gps.latRef).toBe('S');
    expect(p.gps.lonRef).toBe('W');
    expect(p.gps.lat).toBeCloseTo(33.86, 5);
    expect(p.gps.lon).toBeCloseTo(151.2, 5);
    expect(p.gps.altRef).toBe(1);
    expect(p.gps.alt).toBeCloseTo(10, 2);
    expect(p.gps.dir).toBeCloseTo(270, 2);
  });
  it('works without target/alt', () => {
    const p = parseExif(insertExif(tiny(), info({ target: undefined, me: { lat: 1, lon: 2 } })))!;
    expect(p.description).toBe('No target');
    expect(p.gps.alt).toBeUndefined();
  });
  it('dms carries seconds rollover', () => {
    const r = dmsRationals(10.99999999);
    expect(r[0][0] + r[1][0] / 60 + r[2][0] / 10000 / 3600).toBeCloseTo(11, 4);
    expect(r[1][0]).toBeLessThan(60);
  });
  it('rejects non-JPEG', () => {
    expect(() => insertExif(new Uint8Array([1, 2, 3, 4]), info())).toThrow();
  });
});

describe('infoLines', () => {
  it('includes distance, method and coords', () => {
    const l = infoLines(info()).join('\n');
    expect(l).toContain('2.40 km');
    expect(l).toContain('terrain');
    expect(l).toContain('47.37690°N');
  });
});

describe('gallery', () => {
  const blob = new Blob(['x']);
  it('evicts oldest beyond max and lists newest first', async () => {
    const g = createGallery(createMemoryStore(), 3);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await g.add({ blob, thumbBlob: blob, meta: info(), createdAt: 1000 + i })).id);
    const list = await g.list();
    expect(list.map((s) => s.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(await g.get(ids[0])).toBeUndefined();
  });
  it('removes', async () => {
    const g = createGallery(createMemoryStore());
    const s = await g.add({ blob, thumbBlob: blob, meta: info() });
    await g.remove(s.id);
    expect(await g.list()).toEqual([]);
  });
});

describe('exif mandatory tags', () => {
  it('writes ExifVersion, resolution, UTC GPS date/time and offset', () => {
    const t = Date.UTC(2024, 5, 7, 23, 59, 58);
    const p = parseExif(insertExif(tiny(), info({ time: t })))!;
    expect(p.exifVersion).toBe('0232');
    expect(p.xResolution).toBe(72);
    expect(p.yResolution).toBe(72);
    expect(p.resolutionUnit).toBe(2);
    expect(p.yCbCrPositioning).toBe(1);
    expect(p.gps.dateStamp).toBe('2024:06:07');
    expect(p.gps.timeStamp).toEqual([23, 59, 58]);
    expect(p.offsetTimeOriginal).toBe(exifOffset(t));
    expect(p.offsetTimeOriginal).toMatch(/^[+-]\d\d:\d\d$/);
  });
  it('formats offsets', () => {
    expect(formatOffset(0)).toBe('+00:00');
    expect(formatOffset(330)).toBe('+05:30');
    expect(formatOffset(-210)).toBe('-03:30');
  });
  it('omits direction for NaN or unreliable heading', () => {
    for (const over of [{ heading: NaN }, { headingUnreliable: true }]) {
      const p = parseExif(insertExif(tiny(), info(over)))!;
      expect(p.gps.dir).toBeUndefined();
      expect(p.gps.dirRef).toBeUndefined();
      expect(p.gps.lat).toBeCloseTo(47.3769, 4);
    }
  });
  it('maps non-ASCII and NUL to ? ', () => {
    expect(Array.from(encodeAscii('aé\u0000ü'))).toEqual([0x61, 0x3f, 0x3f, 0x3f, 0]);
  });
});

describe('compose helpers', () => {
  it('clamps canvas size to side and pixel limits', () => {
    const a = clampCanvasSize(400, 800, 2);
    expect(a).toMatchObject({ width: 800, height: 1600 });
    const b = clampCanvasSize(5000, 3000, 2);
    expect(b.width).toBeLessThanOrEqual(4096);
    expect(b.height).toBeLessThanOrEqual(4096);
    expect(b.width * b.height).toBeLessThanOrEqual(16_777_216);
    const c = clampCanvasSize(4000, 4000, 2);
    expect(c.width * c.height).toBeLessThanOrEqual(16_777_216);
    expect(clampCanvasSize(1, 1, 0)).toMatchObject({ width: 1, height: 1 });
  });
  it('rejects non-JPEG data URLs', () => {
    expect(() => dataUrlToBlob('data:image/png;base64,AAAA', 'image/jpeg')).toThrow();
    expect(dataUrlToBlob('data:image/jpeg;base64,AAAA', 'image/jpeg').type).toBe('image/jpeg');
  });
  it('shows non-finite numbers as a dash', () => {
    const l = infoLines(info({ heading: NaN, pitch: Infinity, me: { lat: NaN, lon: 1 } })).join('\n');
    expect(l).not.toContain('NaN');
    expect(l).not.toContain('Infinity');
    expect(l).toContain('Heading – · Pitch –');
  });
});

describe('gallery storage', () => {
  const blob = new Blob(['x']);
  it('evicts in a single store operation', async () => {
    const inner = createMemoryStore();
    const putEvict = vi.spyOn(inner, 'putEvict');
    const del = vi.spyOn(inner, 'delete');
    const g = createGallery(inner, 2);
    for (let i = 0; i < 4; i++) await g.add({ blob, thumbBlob: blob, meta: info(), createdAt: i });
    expect(putEvict).toHaveBeenCalledTimes(4);
    expect(del).not.toHaveBeenCalled();
    expect((await g.listSummaries()).map((s) => s.createdAt)).toEqual([3, 2]);
    expect(Object.keys((await g.listSummaries())[0]!)).not.toContain('blob');
  });
  it('dbp cache resets on error/close and reopens', async () => {
    let opens = 0;
    const dbs: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    const cache = createDbCache(async () => {
      opens++;
      if (opens === 1) throw new Error('boom');
      const db = { close: vi.fn() };
      dbs.push(db);
      return db;
    });
    await expect(cache.get()).rejects.toThrow('boom');
    const a = await cache.get();
    expect(await cache.get()).toBe(a);
    expect(opens).toBe(2);
    cache.reset(a);
    expect(a.close).toHaveBeenCalled();
    const b = await cache.get();
    expect(b).not.toBe(a);
    cache.reset(a); // stale handle: must not drop the new one
    expect(await cache.get()).toBe(b);
  });
  it('retries once then falls back to memory with persistent=false', async () => {
    const mem = createMemoryStore();
    let calls = 0;
    let resets = 0;
    const primary = {
      ...mem,
      persistent: true,
      reset: () => void resets++,
      putEvict: async () => {
        calls++;
        throw new Error('idb down');
      },
    } as unknown as ShotStore & { reset(): void };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = withFallback(primary, createMemoryStore());
    const g = createGallery(s);
    expect(g.persistent).toBe(true);
    const shot = await g.add({ blob, thumbBlob: blob, meta: info() });
    expect(calls).toBe(2);
    expect(resets).toBe(2);
    expect(g.persistent).toBe(false);
    expect((await g.get(shot.id))?.id).toBe(shot.id);
    warn.mockRestore();
  });
  it('recovers when the retry succeeds', async () => {
    const mem = createMemoryStore();
    let fail = true;
    const primary = {
      ...mem,
      persistent: true,
      reset: () => undefined,
      putEvict: async (sh: Parameters<ShotStore['putEvict']>[0], m: number) => {
        if (fail) {
          fail = false;
          throw new Error('closed');
        }
        return mem.putEvict(sh, m);
      },
    } as unknown as ShotStore & { reset(): void };
    const g = createGallery(withFallback(primary, createMemoryStore()));
    await g.add({ blob, thumbBlob: blob, meta: info() });
    expect(g.persistent).toBe(true);
    expect(await g.list()).toHaveLength(1);
  });
});

describe('withFallback degraded reads', () => {
  const blob = new Blob(['x']);
  const mkPrimary = (mem: ReturnType<typeof createMemoryStore>, failWrites: { on: boolean }) =>
    ({
      ...mem,
      persistent: true,
      reset: () => undefined,
      putEvict: async (sh: Parameters<ShotStore['putEvict']>[0], m: number) => {
        if (failWrites.on) throw new Error('QuotaExceededError');
        return mem.putEvict(sh, m);
      },
    }) as unknown as ShotStore & { reset(): void };

  it('keeps previously stored shots visible after a write failure and merges new in-memory ones', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const disk = createMemoryStore();
    const flag = { on: false };
    const g = createGallery(withFallback(mkPrimary(disk, flag), createMemoryStore()));
    const old = await g.add({ blob, thumbBlob: blob, meta: info(), createdAt: 1 });
    flag.on = true;
    const fresh = await g.add({ blob, thumbBlob: blob, meta: info(), createdAt: 2 });
    expect(g.persistent).toBe(false);
    expect((await g.listSummaries()).map((s) => s.id)).toEqual([fresh.id, old.id]);
    expect((await g.get(old.id))?.id).toBe(old.id);
    await g.remove(old.id);
    expect((await g.listSummaries()).map((s) => s.id)).toEqual([fresh.id]);
    warn.mockRestore();
  });

  it('writes to the primary again once it works and nothing is memory-only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const flag = { on: true };
    const g = createGallery(withFallback(mkPrimary(createMemoryStore(), flag), createMemoryStore()));
    const a = await g.add({ blob, thumbBlob: blob, meta: info(), createdAt: 1 });
    expect(g.persistent).toBe(false);
    await g.remove(a.id); // memory is empty again
    flag.on = false;
    await g.add({ blob, thumbBlob: blob, meta: info(), createdAt: 2 });
    expect(g.persistent).toBe(true);
    warn.mockRestore();
  });
});
