import type { LockedPin } from '../../state/locks';

export interface SharedPoint {
  kind: 'point';
  lat: number;
  lon: number;
  name?: string;
}
export interface SharedSighting {
  kind: 'sighting';
  lat: number;
  lon: number;
  bearing: number;
  /** Metres. */
  dist: number;
}
export type ShareData = SharedPoint | SharedSighting;

const r5 = (n: number): number => Number(n.toFixed(5));

export function encodeShare(data: ShareData): string {
  if (data.kind === 'point') {
    const base = `#p=${r5(data.lat)},${r5(data.lon)}`;
    return data.name ? `${base},${encodeURIComponent(data.name)}` : base;
  }
  return `#s=${r5(data.lat)},${r5(data.lon)},${r5(data.bearing)},${r5(data.dist)}`;
}

function nums(parts: string[]): number[] | null {
  const out = parts.map((p) => (p.trim() === '' ? NaN : Number(p)));
  return out.every(Number.isFinite) ? out : null;
}

/** Parse a URL hash (with or without leading '#'). Returns null if not a valid share. */
export function decodeShare(hash: string): ShareData | null {
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  const m = /^([ps])=(.*)$/s.exec(h);
  if (!m) return null;
  const parts = m[2].split(',');
  if (m[1] === 'p') {
    if (parts.length < 2) return null;
    const n = nums(parts.slice(0, 2));
    if (!n || Math.abs(n[0]) > 90 || Math.abs(n[1]) > 180) return null;
    let name: string | undefined;
    if (parts.length > 2) {
      try {
        name = decodeURIComponent(parts.slice(2).join(',')).replace(CTRL, '').slice(0, 100).trim();
      } catch {
        return null;
      }
    }
    return name ? { kind: 'point', lat: n[0], lon: n[1], name } : { kind: 'point', lat: n[0], lon: n[1] };
  }
  if (parts.length !== 4) return null;
  const n = nums(parts);
  if (!n || Math.abs(n[0]) > 90 || Math.abs(n[1]) > 180 || n[3] < 0) return null;
  return { kind: 'sighting', lat: n[0], lon: n[1], bearing: n[2], dist: n[3] };
}

export function buildShareUrl(base: string, data: ShareData): string {
  return base.split('#')[0] + encodeShare(data);
}

export interface ShareResult {
  method: 'share' | 'clipboard' | 'none';
  ok: boolean;
  url: string;
  /** True when the user dismissed the native share sheet. */
  cancelled?: boolean;
}

/** Share via the native sheet when available, else copy the URL to the clipboard. */
export async function shareTarget(
  data: ShareData,
  opts: { baseUrl?: string; title?: string } = {},
): Promise<ShareResult> {
  const base = opts.baseUrl ?? (typeof location !== 'undefined' ? location.href : '');
  const url = buildShareUrl(base, data);
  const title = opts.title ?? (data.kind === 'point' && data.name ? data.name : 'Point');
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  if (nav && typeof nav.share === 'function') {
    try {
      await nav.share({ title, url });
      return { method: 'share', ok: true, url };
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return { method: 'share', ok: false, url, cancelled: true };
      // fall through to clipboard
    }
  }
  if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(url);
      return { method: 'clipboard', ok: true, url };
    } catch {
      /* ignore */
    }
  }
  return { method: 'none', ok: false, url };
}

/** Pin shape accepted by exporters: a LockedPin, loosely (only lat/lon required). */
export type ExportPin = Pick<LockedPin, 'lat' | 'lon'> & Partial<Omit<LockedPin, 'lat' | 'lon'>> & { name?: string };

const pinName = (p: ExportPin, i: number): string => p.name || `Pin ${i + 1}`;

export function pinsToGeoJSON(pins: ExportPin[]): {
  type: 'FeatureCollection';
  features: {
    type: 'Feature';
    geometry: { type: 'Point'; coordinates: number[] };
    properties: Record<string, unknown>;
  }[];
} {
  return {
    type: 'FeatureCollection',
    features: pins.map((p, i) => {
      const coordinates = [p.lon, p.lat];
      if (typeof p.elevation === 'number') coordinates.push(p.elevation);
      const properties: Record<string, unknown> = { name: pinName(p, i) };
      for (const k of ['id', 'ts', 'distance', 'bearing', 'method', 'elevation'] as const) {
        if (p[k] !== undefined && p[k] !== null) properties[k] = p[k];
      }
      return { type: 'Feature', geometry: { type: 'Point', coordinates }, properties };
    }),
  };
}

const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const xmlEsc = (s: string): string =>
  s.replace(CTRL, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function pinsToKML(pins: ExportPin[], docName = 'Point pins'): string {
  const marks = pins.map((p, i) => {
    const desc: string[] = [];
    if (typeof p.distance === 'number') desc.push(`distance ${Math.round(p.distance)} m`);
    if (typeof p.bearing === 'number') desc.push(`bearing ${Math.round(p.bearing)} deg`);
    if (p.method) desc.push(`method ${p.method}`);
    const coords = `${p.lon},${p.lat}${typeof p.elevation === 'number' ? `,${p.elevation}` : ''}`;
    return [
      '    <Placemark>',
      `      <name>${xmlEsc(pinName(p, i))}</name>`,
      desc.length ? `      <description>${xmlEsc(desc.join(', '))}</description>` : '',
      typeof p.ts === 'number' ? `      <TimeStamp><when>${new Date(p.ts).toISOString()}</when></TimeStamp>` : '',
      `      <Point><coordinates>${coords}</coordinates></Point>`,
      '    </Placemark>',
    ]
      .filter(Boolean)
      .join('\n');
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${xmlEsc(docName)}</name>
${marks.join('\n')}
  </Document>
</kml>
`;
}
