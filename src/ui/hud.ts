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
import { compassPoint, el, formatDistance, signed } from './dom';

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
  dot.append(anim);
  svg.append(path, dot);
  return svg;
}

const LABELS: Record<number, string> = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };

export class Hud {
  readonly root: HTMLElement;
  private readonly tape = el('canvas', { class: 'tape', 'data-testid': 'compass-tape' });
  private readonly heading = el('span', { 'data-testid': 'hud-heading', text: '---' });
  private readonly pitch = el('span', { 'data-testid': 'hud-pitch', text: '---' });
  private readonly acc = el('span', { 'data-testid': 'hud-acc', text: '---' });
  private readonly targetMain = el('span', { class: 'tr-main', text: 'Waiting for GPS and compass…' });
  private readonly targetRange = el('span', { class: 'tr-range' });
  private readonly targetSub = el('div', { class: 'tr-sub' });
  private readonly target = el('div', { class: 'target-readout', 'data-testid': 'hud-target' },
    el('div', { class: 'tr-line' }, this.targetMain, this.targetRange),
    el('span', { class: 'tr-sep', text: ' · ' }),
    this.targetSub,
  );
  /** Row under the readout for contextual buttons (POI lock / clear). */
  readonly actions = el('div', { class: 'hud-actions hidden', 'data-testid': 'hud-actions' });
  private readonly bannerText = el('span', { class: 'banner-text' });
  private readonly bannerFig = figure8();
  readonly banner = el('div', { class: 'banner hidden', 'data-testid': 'calib-banner' },
    this.bannerFig,
    this.bannerText,
    el('button', { class: 'banner-close', 'aria-label': 'Dismiss', 'data-testid': 'calib-dismiss', onclick: () => { this.bannerDismissed = true; this.banner.classList.add('hidden'); } }, '✕'),
  );
  private bannerDismissed = false;
  fov = 53;
  /** Last values written to the DOM: skip no-op writes (each textContent write replaces a text node and dirties layout). */
  private readonly shown = new Map<Node, string>();
  private lastTape = { heading: NaN, w: 0, h: 0, dpr: 0, fov: 0 };
  private tapeCtx: CanvasRenderingContext2D | null = null;

  private setText(node: HTMLElement, v: string): void {
    if (this.shown.get(node) === v) return;
    this.shown.set(node, v);
    node.textContent = v;
  }

  constructor() {
    this.root = el(
      'div',
      { class: 'hud', 'data-testid': 'hud' },
      this.tape,
      this.banner,
      el('div', { class: 'crosshair' }),
      el(
        'div',
        { class: 'readouts' },
        el('div', { class: 'chips' },
          el('span', { class: 'chip' }, 'HDG ', this.heading),
          el('span', { class: 'chip' }, 'PITCH ', this.pitch),
          el('span', { class: 'chip' }, 'ACC ', this.acc),
        ),
        this.target,
        this.actions,
      ),
    );
  }

  update(o: OrientationState, t: UiTarget | null, haveFix: boolean): void {
    this.setText(this.heading, o.heading === null ? '---' : `${Math.round(o.heading)}° ${compassPoint(o.heading)}`);
    this.setText(this.pitch, o.pitch === null ? '---' : `${signed(o.pitch)}°`);
    this.setText(this.acc, `±${Math.round(o.accuracyDeg)}°${o.source === 'manual' ? ' (manual)' : ''}`);
    const d = this.describe(o, t, haveFix);
    this.setText(this.targetMain, d.main);
    this.setText(this.targetRange, d.range ? ` ${d.range}` : '');
    this.setText(this.targetSub, d.sub);
    const method = t?.method ?? 'waiting';
    if (this.target.dataset.method !== method) this.target.dataset.method = method;
    const calib = o.needsCalibration || (o.accuracyDeg > 20 && o.source !== 'manual');
    const warn = calib
      ? 'Move phone in a figure-8'
      : o.pitch !== null && Math.abs(o.pitch) > 80
        ? `Heading frozen: aim ${o.pitch > 0 ? 'lower' : 'higher'} (phone is nearly vertical)`
      : '';
    if (!warn) this.bannerDismissed = false; // re-arm once the condition clears
    this.setText(this.bannerText, calib ? `Move phone in a figure-8 (compass ±${Math.round(o.accuracyDeg)}°)` : warn);
    this.bannerFig.classList.toggle('hidden', !calib);
    this.banner.classList.toggle('hidden', !warn || this.bannerDismissed);
    this.drawTape(o.heading);
  }

  private describe(o: OrientationState, t: UiTarget | null, haveFix: boolean): { main: string; range: string; sub: string } {
    const msg = (main: string) => ({ main, range: '', sub: '' });
    if (!haveFix) return msg('Waiting for GPS…');
    if (o.heading === null || o.pitch === null) return msg('Waiting for compass…');
    if (!t) return msg('Computing…');
    if (t.method === 'none') return msg('No hit · sky / beyond 50 km');
    if (t.method === 'poi') return { main: formatDistance(t.distance), range: '', sub: `poi · ${t.name}` };
    const u = t.uncertainty;
    let range = '';
    if (u && (u.farOpen || Math.abs(u.farDist - u.nearDist) > 1)) {
      range = u.farOpen ? `(${formatDistance(u.nearDist)}+)` : `(${rangeText(u.nearDist, u.farDist)})`;
    }
    const parts = [t.method === 'building' && t.buildingName ? `building: ${t.buildingName}` : t.method];
    if (t.method === 'terrain') parts.push(`elev ${Math.round(t.elevation)} m`);
    return { main: formatDistance(t.distance), range, sub: parts.join(' · ') };
  }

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
