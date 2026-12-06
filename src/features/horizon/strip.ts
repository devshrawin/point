/** Canvas panorama strip of the terrain skyline, centred on the heading (default +-90 deg). */
import { angleDiff, norm360 } from '../../geo/math';
import type { PathPoint } from '../sky';
import type { Poi } from '../ar/pois';
import type { HorizonProfile } from './profile';
import { horizonAlt, skylinePeaks, sunsetText, terrainSunset } from './query';

export interface HorizonStripOptions {
  sunPath?: readonly PathPoint[];
  moonPath?: readonly PathPoint[];
  pois?: readonly Poi[];
  /** Used to compute the sunset text (needs the profile's lat/lon). Ignored if `text` is given. */
  date?: Date;
  /** Override the caption. */
  text?: string;
  /** Visible azimuth span, degrees (default 180; 360 shows the full circle). */
  spanDeg?: number;
}

export interface HorizonStrip {
  update(horizon: HorizonProfile, heading: number, opts?: HorizonStripOptions): void;
  destroy(): void;
}

const CSS = `
.pt-hz-strip{position:relative;width:100%;background:#0b1220;border-radius:8px;overflow:hidden;color:#e8eefc;font:12px system-ui,sans-serif}
.pt-hz-canvas{display:block;width:100%;height:96px}
.pt-hz-text{padding:4px 8px 6px;font-size:12px;line-height:1.3;opacity:.92}
.pt-hz-text:empty{display:none}
`;

const CARDINALS: [number, string][] = [[0, 'N'], [45, 'NE'], [90, 'E'], [135, 'SE'], [180, 'S'], [225, 'SW'], [270, 'W'], [315, 'NW']];

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById('pt-hz-style')) return;
  const el = document.createElement('style');
  el.id = 'pt-hz-style';
  el.textContent = CSS;
  document.head.appendChild(el);
}

/** Draw `pts` (az/alt) as polyline, breaking at azimuth wraps and clipped points. */
function strokePath(
  ctx: CanvasRenderingContext2D,
  pts: readonly PathPoint[],
  X: (az: number) => number | null,
  Y: (alt: number) => number,
): void {
  ctx.beginPath();
  let prevAz: number | null = null;
  let pen = false;
  for (const p of pts) {
    const x = X(p.az);
    if (x === null || p.alt < -8 || (prevAz !== null && Math.abs(angleDiff(p.az, prevAz)) > 20)) {
      pen = false;
    } else {
      if (pen) ctx.lineTo(x, Y(p.alt));
      else ctx.moveTo(x, Y(p.alt));
      pen = true;
    }
    prevAz = p.az;
  }
  ctx.stroke();
}

export function createHorizonStrip(container: HTMLElement): HorizonStrip {
  ensureStyle();
  const root = document.createElement('div');
  root.className = 'pt-hz-strip';
  const canvas = document.createElement('canvas');
  canvas.className = 'pt-hz-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Skyline profile of the terrain around you, with sun, moon and peak markers');
  const text = document.createElement('div');
  text.className = 'pt-hz-text';
  root.append(canvas, text);
  container.appendChild(root);
  const ctx = canvas.getContext('2d');
  let sunsetCache: { key: string; text: string } | null = null;
  let peaksCache: { h: HorizonProfile; pois: readonly Poi[]; peaks: ReturnType<typeof skylinePeaks> } | null = null;

  const update = (h: HorizonProfile, heading: number, opts: HorizonStripOptions = {}): void => {
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 320;
    const hgt = canvas.clientHeight || 96;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const span = Math.min(360, opts.spanDeg ?? 180);
    const centre = span >= 360 ? 180 : heading;
    const X = (az: number): number | null => {
      const d = angleDiff(az, centre);
      return Math.abs(d) > span / 2 + 0.001 ? null : w / 2 + (d / span) * w;
    };
    const Xc = (az: number): number => w / 2 + (angleDiff(az, centre) / span) * w;
    let maxH = 0;
    let minH = 0;
    for (let i = 0; i < h.count; i++) {
      maxH = Math.max(maxH, h.angles[i]!);
      minH = Math.min(minH, h.angles[i]!);
    }
    const lo = Math.min(-2, minH - 0.5);
    const hi = Math.min(60, Math.max(maxH + 6, 14));
    const bottomPad = 14;
    const Y = (alt: number): number => (hgt - bottomPad) * (1 - (alt - lo) / (hi - lo));

    const sky = ctx.createLinearGradient(0, 0, 0, hgt);
    sky.addColorStop(0, '#16213b');
    sky.addColorStop(1, '#3a4a6b');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, hgt);

    // Sun / moon paths (behind the silhouette).
    ctx.lineWidth = 1.5;
    if (opts.sunPath) {
      ctx.strokeStyle = '#ffc94d';
      strokePath(ctx, opts.sunPath, X, Y);
    }
    if (opts.moonPath) {
      ctx.strokeStyle = '#cfd8ea';
      ctx.setLineDash([4, 3]);
      strokePath(ctx, opts.moonPath, X, Y);
      ctx.setLineDash([]);
    }

    // Silhouette: one column per pixel pair.
    ctx.beginPath();
    ctx.moveTo(0, hgt);
    const stepPx = 2;
    for (let x = 0; x <= w + stepPx; x += stepPx) {
      const az = centre + ((x - w / 2) / w) * span;
      ctx.lineTo(x, Y(horizonAlt(h, az)));
    }
    ctx.lineTo(w, hgt);
    ctx.closePath();
    ctx.fillStyle = '#05080f';
    ctx.fill();
    ctx.strokeStyle = '#7f93b8';
    ctx.lineWidth = 1;
    ctx.stroke();

    // 0 degree line.
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.beginPath();
    ctx.moveTo(0, Y(0));
    ctx.lineTo(w, Y(0));
    ctx.stroke();

    // POI ticks.
    ctx.font = '10px system-ui,sans-serif';
    ctx.textAlign = 'center';
    if (opts.pois?.length) {
      let lastRight = -1e9;
      if (!peaksCache || peaksCache.h !== h || peaksCache.pois !== opts.pois) {
        peaksCache = { h, pois: opts.pois, peaks: skylinePeaks(h, opts.pois) };
      }
      for (const pk of peaksCache.peaks) {
        const x = X(pk.az);
        if (x === null) continue;
        const y = Y(pk.alt);
        ctx.strokeStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x, y - 6);
        ctx.stroke();
        const label = pk.poi.name;
        const tw = ctx.measureText(label).width;
        if (x - tw / 2 > lastRight + 2 && y - 9 > 8) {
          ctx.fillStyle = '#ffffff';
          ctx.fillText(label, x, y - 8);
          lastRight = x + tw / 2;
        }
      }
    }

    // Cardinal ticks.
    ctx.fillStyle = '#c8d3ea';
    ctx.strokeStyle = '#c8d3ea';
    for (const [az, name] of CARDINALS) {
      const x = X(az);
      if (x === null) continue;
      ctx.beginPath();
      ctx.moveTo(x, hgt - bottomPad);
      ctx.lineTo(x, hgt - bottomPad + 4);
      ctx.stroke();
      ctx.fillText(name, x, hgt - 2);
    }

    // Heading marker.
    const hx = Xc(norm360(heading));
    ctx.fillStyle = '#ff5a4d';
    ctx.strokeStyle = '#ff5a4d';
    ctx.beginPath();
    ctx.moveTo(hx, 0);
    ctx.lineTo(hx, hgt - bottomPad);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(hx - 5, 0);
    ctx.lineTo(hx + 5, 0);
    ctx.lineTo(hx, 7);
    ctx.fill();

    // Caption.
    let caption = opts.text;
    if (caption === undefined && opts.date) {
      const key = `${h.lat},${h.lon},${h.eyeElev},${Math.floor(opts.date.getTime() / 3_600_000)}`;
      if (!sunsetCache || sunsetCache.key !== key) {
        sunsetCache = { key, text: sunsetText(terrainSunset(h, opts.date)) };
      }
      caption = sunsetCache.text;
    }
    if (text.textContent !== (caption ?? '')) text.textContent = caption ?? '';
  };

  return {
    update,
    destroy: () => root.remove(),
  };
}
