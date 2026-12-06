import type { OrientationState } from '../sensors/orientation';
import type { TargetEstimate } from '../geo/raycast';

/** A POI chosen by tapping its AR label. */
export interface PoiTarget {
  method: 'poi';
  distance: number;
  lat: number;
  lon: number;
  elevation: number;
  name: string;
  uncertainty: null;
  buildingName?: undefined;
}
export type UiTarget = TargetEstimate | PoiTarget;
import type { Poi } from '../features/ar';
import { compassPoint, el, formatDistance, signed } from './dom';
import { disclosure } from './disclosure';

/** Plain-language distance: "2.4 km away", "about 350 m away". */
export function friendlyDistance(m: number): string {
  if (m < 1000) return `about ${m < 100 ? Math.max(5, Math.round(m / 5) * 5) : Math.round(m / 10) * 10} m away`;
  return `${m < 10_000 ? (m / 1000).toFixed(1) : Math.round(m / 1000)} km away`;
}

/** How sure we are, in words. Wide near/far range or a poor compass means "Rough guess". */
export function confidenceWords(t: UiTarget, accuracyDeg: number): string {
  if (t.method === 'poi') return 'Pretty sure';
  if (t.method === 'manual') return 'Set by you';
  if (t.method === 'none') return '';
  const u = t.uncertainty;
  if (accuracyDeg > 25) return 'Rough guess';
  if (!u) return 'Pretty sure';
  if (u.farOpen) return 'Rough guess';
  return (u.farDist - u.nearDist) / Math.max(1, t.distance) <= 0.25 ? 'Pretty sure' : 'Rough guess';
}

/** Nearest known place to the target, if one is close enough to be what the user is looking at. */
export function nearestPoiName(pois: readonly Poi[], lat: number, lon: number, distance: number): string | null {
  const k = Math.cos((lat * Math.PI) / 180);
  const limit = Math.max(400, distance * 0.1);
  let best: string | null = null;
  let bestD = limit;
  for (const p of pois) {
    const d = Math.hypot((p.lat - lat) * 111195, (p.lon - lon) * 111195 * k);
    if (d < bestD) {
      bestD = d;
      best = p.name;
    }
  }
  return best;
}

/** "2.1–2.9 km" style range; unit is shown only once when both ends share it. */
function rangeText(a: number, b: number): string {
  const fa = formatDistance(a);
  const fb = formatDistance(b);
  const ua = fa.split(' ')[1];
  return ua === fb.split(' ')[1] ? `${fa.split(' ')[0]}–${fb.split(' ')[0]}` : `${fa}–${fb}`;
}

/** Small animated figure-8 (CSS-animated dot along an SVG lemniscate). */
function figure8(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 48 24');
  svg.setAttribute('class', 'fig8');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  const d = 'M24 12 C24 2 4 2 4 12 C4 22 24 22 24 12 C24 2 44 2 44 12 C44 22 24 22 24 12 Z';
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('opacity', '0.45');
  const dot = document.createElementNS(ns, 'circle');
  dot.setAttribute('r', '3.2');
  dot.setAttribute('fill', 'currentColor');
  dot.setAttribute('class', 'fig8-dot');
  const anim = document.createElementNS(ns, 'animateMotion');
  anim.setAttribute('dur', '2.4s');
  anim.setAttribute('repeatCount', 'indefinite');
  anim.setAttribute('path', d);
  svg.append(path, dot);
  // SMIL ignores CSS media queries: honour prefers-reduced-motion here (dot rests on the figure).
  const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const sync = (): void => {
    if (mq?.matches) anim.remove();
    else dot.append(anim);
  };
  sync();
  mq?.addEventListener?.('change', sync);
  return svg;
}

@@MID@@
  private drawTape(heading: number | null): void {
    const c = this.tape;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    // Redraw only when the tape would look different (0.1 deg is far below a pixel at any FOV).
    const hq = heading === null ? NaN : Math.round(heading * 10);
    const lt = this.lastTape;
    if (Object.is(lt.heading, hq) && lt.w === w && lt.h === h && lt.dpr === dpr && lt.fov === this.fov) return;
    this.lastTape = { heading: hq, w, h, dpr, fov: this.fov };
    if (c.width !== Math.round(w * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const g = (this.tapeCtx ??= c.getContext('2d')!);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(8,12,18,0.55)';
    g.fillRect(0, 0, w, h);
    g.fillStyle = '#fff';
    g.strokeStyle = '#fff';
    g.textAlign = 'center';
    g.font = '600 12px system-ui, sans-serif';
    if (heading !== null) {
      const span = Math.max(50, this.fov * 1.3); // degrees across the tape
      const pxPerDeg = w / span;
      const start = Math.floor((heading - span / 2) / 5) * 5;
      for (let d = start; d <= heading + span / 2; d += 5) {
        const x = w / 2 + (d - heading) * pxPerDeg;
        const n = ((d % 360) + 360) % 360;
        const major = n % 15 === 0;
        g.globalAlpha = major ? 1 : 0.6;
        g.beginPath();
        g.moveTo(x, h);
        g.lineTo(x, h - (major ? 14 : 8));
        g.stroke();
        if (n % 45 === 0) {
          g.fillStyle = n === 0 ? '#ff5a4f' : '#fff';
          g.font = '700 14px system-ui, sans-serif';
          g.fillText(LABELS[n], x, h - 18);
        } else if (n % 15 === 0) {
          g.fillStyle = '#fff';
          g.font = '600 11px system-ui, sans-serif';
          g.fillText(String(n), x, h - 18);
        }
      }
      g.globalAlpha = 1;
    } else {
      g.fillText('compass unavailable', w / 2, h / 2);
    }
    g.fillStyle = '#ffd23f';
    g.beginPath();
    g.moveTo(w / 2 - 6, 0);
    g.lineTo(w / 2 + 6, 0);
    g.lineTo(w / 2, 9);
    g.fill();
  }
}
