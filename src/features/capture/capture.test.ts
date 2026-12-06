import { describe, expect, it } from 'vitest';
import { coverSourceRect, infoLines } from './compose';
import { dmsRationals, insertExif, parseExif } from './exif';
import { createGallery, createMemoryStore } from './gallery';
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
