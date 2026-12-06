/** Minimal EXIF (APP1) writer: little-endian TIFF with IFD0, Exif IFD and GPS IFD. */

import type { CaptureInfo } from './types';

const BYTE = 1;
const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const UNDEFINED = 7;
const TYPE_SIZE: Record<number, number> = { [BYTE]: 1, [ASCII]: 1, [SHORT]: 2, [LONG]: 4, [RATIONAL]: 8, [UNDEFINED]: 1 };

interface Entry {
  tag: number;
  type: number;
  count: number;
  data: Uint8Array;
}

/** NUL-terminated 7-bit ASCII; anything outside 0x01..0x7f (incl. NUL, non-ASCII) becomes '?'. */
export function encodeAscii(s: string): Uint8Array {
  const data = new Uint8Array(s.length + 1);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    data[i] = c > 0 && c < 0x80 ? c : 0x3f;
  }
  return data;
}
const ascii = (tag: number, s: string): Entry => {
  const data = encodeAscii(s);
  return { tag, type: ASCII, count: data.length, data };
};
const short = (tag: number, v: number): Entry => {
  const data = new Uint8Array(2);
  new DataView(data.buffer).setUint16(0, v, true);
  return { tag, type: SHORT, count: 1, data };
};
const undef = (tag: number, b: number[]): Entry => ({ tag, type: UNDEFINED, count: b.length, data: Uint8Array.from(b) });
const bytes = (tag: number, b: number[]): Entry => ({ tag, type: BYTE, count: b.length, data: Uint8Array.from(b) });
const rationals = (tag: number, vals: Array<[number, number]>): Entry => {
  const data = new Uint8Array(vals.length * 8);
  const dv = new DataView(data.buffer);
  vals.forEach(([n, d], i) => {
    dv.setUint32(i * 8, n >>> 0, true);
    dv.setUint32(i * 8 + 4, d >>> 0, true);
  });
  return { tag, type: RATIONAL, count: vals.length, data };
};
const long = (tag: number, v: number): Entry => {
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, v, true);
  return { tag, type: LONG, count: 1, data };
};

const pad2 = (n: number): string => String(n).padStart(2, '0');
export function exifDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}:${pad2(d.getMonth() + 1)}:${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** "+HH:MM" for an offset in minutes east of UTC (OffsetTimeOriginal format). */
export function formatOffset(minutesEast: number): string {
  const m = Math.round(minutesEast);
  const a = Math.abs(m);
  return `${m < 0 ? '-' : '+'}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}
/** Local timezone offset at `ms` as "+HH:MM". */
export function exifOffset(ms: number): string {
  return formatOffset(-new Date(ms).getTimezoneOffset());
}
/** UTC date "YYYY:MM:DD" (GPSDateStamp). */
export function gpsDateStamp(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}:${pad2(d.getUTCMonth() + 1)}:${pad2(d.getUTCDate())}`;
}
/** UTC time as [h, m, s] (GPSTimeStamp). */
export function gpsTimeParts(ms: number): [number, number, number] {
  const d = new Date(ms);
  return [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
}

/** Degrees to [deg, min, sec] rationals (seconds with 1e-4 precision). */
export function dmsRationals(absDeg: number): Array<[number, number]> {
  let d = Math.floor(absDeg);
  let m = Math.floor((absDeg - d) * 60);
  let s = Math.round(((absDeg - d) * 60 - m) * 60 * 10000);
  if (s >= 600000) {
    s -= 600000;
    m += 1;
  }
  if (m >= 60) {
    m -= 60;
    d += 1;
  }
  return [
    [d, 1],
    [m, 1],
    [s, 10000],
  ];
}

const ifdSize = (entries: Entry[]): number =>
  2 + entries.length * 12 + 4 + entries.reduce((a, e) => a + (e.data.length > 4 ? (e.data.length + 1) & ~1 : 0), 0);

function writeIfd(out: Uint8Array, dv: DataView, at: number, entries: Entry[]): void {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  dv.setUint16(at, sorted.length, true);
  let extra = at + 2 + sorted.length * 12 + 4;
  sorted.forEach((e, i) => {
    const p = at + 2 + i * 12;
    dv.setUint16(p, e.tag, true);
    dv.setUint16(p + 2, e.type, true);
    dv.setUint32(p + 4, e.count, true);
    if (e.data.length <= 4) out.set(e.data, p + 8);
    else {
      dv.setUint32(p + 8, extra, true);
      out.set(e.data, extra);
      extra += (e.data.length + 1) & ~1;
    }
  });
  dv.setUint32(at + 2 + sorted.length * 12, 0, true);
}

/** Builds the TIFF structure (without the "Exif\0\0" prefix). */
export function buildTiff(info: CaptureInfo): Uint8Array {
  const { me, target } = info;
  const desc = target
    ? `Target ${target.lat.toFixed(6)},${target.lon.toFixed(6)} distance ${Math.round(target.distanceM)} m`
    : 'No target';

  const gps: Entry[] = [
    bytes(0x0000, [2, 3, 0, 0]),
    ascii(0x0001, me.lat >= 0 ? 'N' : 'S'),
    rationals(0x0002, dmsRationals(Math.abs(me.lat))),
    ascii(0x0003, me.lon >= 0 ? 'E' : 'W'),
    rationals(0x0004, dmsRationals(Math.abs(me.lon))),
  ];
  if (me.altM != null && Number.isFinite(me.altM)) {
    gps.push(bytes(0x0005, [me.altM < 0 ? 1 : 0]), rationals(0x0006, [[Math.round(Math.abs(me.altM) * 100), 100]]));
  }
  // Direction only when the heading is a real, trustworthy number.
  if (Number.isFinite(info.heading) && !info.headingUnreliable) {
    const dir = ((info.heading % 360) + 360) % 360;
    gps.push(ascii(0x0010, 'T'), rationals(0x0011, [[Math.round(dir * 100), 100]]));
  }
  // GPS date/time are UTC by spec.
  const [uh, um, us] = gpsTimeParts(info.time);
  gps.push(
    rationals(0x0007, [
      [uh, 1],
      [um, 1],
      [us, 1],
    ]),
    ascii(0x001d, gpsDateStamp(info.time)),
  );

  const exif: Entry[] = [
    undef(0x9000, [0x30, 0x32, 0x33, 0x32]), // ExifVersion "0232"
    ascii(0x9003, exifDateTime(info.time)),
    ascii(0x9011, exifOffset(info.time)),
  ];
  const ifd0: Entry[] = [
    ascii(0x010e, desc),
    rationals(0x011a, [[72, 1]]),
    rationals(0x011b, [[72, 1]]),
    short(0x0128, 2),
    ascii(0x0131, 'Point'),
    short(0x0213, 1),
    long(0x8769, 0),
    long(0x8825, 0),
  ];

  const ifd0At = 8;
  const exifAt = ifd0At + ifdSize(ifd0);
  const gpsAt = exifAt + ifdSize(exif);
  const total = gpsAt + ifdSize(gps);
  for (const e of ifd0) {
    if (e.tag === 0x8769) new DataView(e.data.buffer).setUint32(0, exifAt, true);
    if (e.tag === 0x8825) new DataView(e.data.buffer).setUint32(0, gpsAt, true);
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set([0x49, 0x49, 0x2a, 0x00]);
  dv.setUint32(4, 8, true);
  writeIfd(out, dv, ifd0At, ifd0);
  writeIfd(out, dv, exifAt, exif);
  writeIfd(out, dv, gpsAt, gps);
  return out;
}

/** Returns a new JPEG with an EXIF APP1 segment inserted right after SOI (replacing a JFIF APP0 if present). */
export function insertExif(jpeg: Uint8Array, info: CaptureInfo): Uint8Array {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('Not a JPEG');
  const tiff = buildTiff(info);
  const segLen = 2 + 6 + tiff.length;
  if (segLen > 0xffff) throw new Error('EXIF too large');
  // Exif files carry APP1 directly after SOI and no JFIF APP0, so drop a leading JFIF segment.
  let rest = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0 && jpeg.length > 11 &&
      jpeg[6] === 0x4a && jpeg[7] === 0x46 && jpeg[8] === 0x49 && jpeg[9] === 0x46) {
    rest = 4 + ((jpeg[4]! << 8) | jpeg[5]!);
  }
  const body = jpeg.subarray(rest);
  const out = new Uint8Array(2 + 2 + segLen + body.length);
  out.set([0xff, 0xd8, 0xff, 0xe1, segLen >> 8, segLen & 0xff, 0x45, 0x78, 0x69, 0x66, 0, 0], 0);
  out.set(tiff, 12);
  out.set(body, 12 + tiff.length);
  return out;
}

export async function addExifToBlob(blob: Blob, info: CaptureInfo): Promise<Blob> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  return new Blob([insertExif(buf, info) as BlobPart], { type: 'image/jpeg' });
}

// ---- Parser (used by tests, handy for debugging) ----

export interface ParsedExif {
  description?: string;
  software?: string;
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  exifVersion?: string;
  xResolution?: number;
  yResolution?: number;
  resolutionUnit?: number;
  yCbCrPositioning?: number;
  gps: {
    /** GPSDateStamp "YYYY:MM:DD" (UTC). */
    dateStamp?: string;
    /** GPSTimeStamp [h, m, s] (UTC). */
    timeStamp?: [number, number, number];
    latRef?: string;
    lat?: number;
    lonRef?: string;
    lon?: number;
    altRef?: number;
    alt?: number;
    dirRef?: string;
    dir?: number;
  };
}

export function parseExif(jpeg: Uint8Array): ParsedExif | null {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 <= jpeg.length && jpeg[p] === 0xff) {
    const marker = jpeg[p + 1];
    const len = (jpeg[p + 2] << 8) | jpeg[p + 3];
    if (marker === 0xe1 && String.fromCharCode(...jpeg.subarray(p + 4, p + 8)) === 'Exif') {
      return parseTiff(jpeg.subarray(p + 10, p + 2 + len));
    }
    p += 2 + len;
  }
  return null;
}

function parseTiff(t: Uint8Array): ParsedExif | null {
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  if (dv.getUint16(0, false) !== 0x4949 || dv.getUint16(2, true) !== 42) return null;
  const readIfd = (at: number): Map<number, { type: number; count: number; off: number }> => {
    const m = new Map<number, { type: number; count: number; off: number }>();
    const n = dv.getUint16(at, true);
    for (let i = 0; i < n; i++) {
      const p = at + 2 + i * 12;
      const type = dv.getUint16(p + 2, true);
      const count = dv.getUint32(p + 4, true);
      const size = (TYPE_SIZE[type] ?? 1) * count;
      m.set(dv.getUint16(p, true), { type, count, off: size <= 4 ? p + 8 : dv.getUint32(p + 8, true) });
    }
    return m;
  };
  const str = (e?: { count: number; off: number }): string | undefined =>
    e ? String.fromCharCode(...t.subarray(e.off, e.off + e.count - 1)) : undefined;
  const rat = (e: { off: number }, i: number): number => dv.getUint32(e.off + i * 8, true) / dv.getUint32(e.off + i * 8 + 4, true);
  const ifd0 = readIfd(dv.getUint32(4, true));
  const res: ParsedExif = { gps: {} };
  res.description = str(ifd0.get(0x010e));
  res.software = str(ifd0.get(0x0131));
  const u16 = (e?: { off: number }): number | undefined => (e ? dv.getUint16(e.off, true) : undefined);
  res.xResolution = ifd0.has(0x011a) ? rat(ifd0.get(0x011a)!, 0) : undefined;
  res.yResolution = ifd0.has(0x011b) ? rat(ifd0.get(0x011b)!, 0) : undefined;
  res.resolutionUnit = u16(ifd0.get(0x0128));
  res.yCbCrPositioning = u16(ifd0.get(0x0213));
  const ex = ifd0.get(0x8769);
  if (ex) {
    const ei = readIfd(dv.getUint32(ex.off, true));
    res.dateTimeOriginal = str(ei.get(0x9003));
    res.offsetTimeOriginal = str(ei.get(0x9011));
    const ev = ei.get(0x9000);
    if (ev) res.exifVersion = String.fromCharCode(...t.subarray(ev.off, ev.off + ev.count));
  }
  const g = ifd0.get(0x8825);
  if (g) {
    const gi = readIfd(dv.getUint32(g.off, true));
    const dms = (e?: { off: number }): number | undefined => (e ? rat(e, 0) + rat(e, 1) / 60 + rat(e, 2) / 3600 : undefined);
    res.gps.latRef = str(gi.get(1));
    res.gps.lat = dms(gi.get(2));
    res.gps.lonRef = str(gi.get(3));
    res.gps.lon = dms(gi.get(4));
    const ar = gi.get(5);
    if (ar) res.gps.altRef = t[ar.off];
    const al = gi.get(6);
    if (al) res.gps.alt = rat(al, 0);
    res.gps.dirRef = str(gi.get(0x10));
    const d = gi.get(0x11);
    if (d) res.gps.dir = rat(d, 0);
    res.gps.dateStamp = str(gi.get(0x1d));
    const ts = gi.get(0x07);
    if (ts) res.gps.timeStamp = [rat(ts, 0), rat(ts, 1), rat(ts, 2)];
  }
  return res;
}
