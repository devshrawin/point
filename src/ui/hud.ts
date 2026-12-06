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

const LABELS: Record<number, string> = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };

export class Hud {
  readonly root: HTMLElement;
  private readonly tape = el('canvas', { class: 'tape', 'data-testid': 'compass-tape' });
  private readonly heading = el('span', { 'data-testid': 'hud-heading', text: '---' });
  private readonly pitch = el('span', { 'data-testid': 'hud-pitch', text: '---' });
  private readonly acc = el('span', { 'data-testid': 'hud-acc', text: '---' });
  private readonly target = el('div', { class: 'target-readout', 'data-testid': 'hud-target', text: 'Waiting for GPS and compass…' });
  /** Row under the readout for contextual buttons (POI lock / clear). */
  readonly actions = el('div', { class: 'hud-actions hidden', 'data-testid': 'hud-actions' });
  readonly banner = el('div', { class: 'banner hidden', 'data-testid': 'calib-banner' });
  fov = 63;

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
    this.heading.textContent = o.heading === null ? '---' : `${Math.round(o.heading)}° ${compassPoint(o.heading)}`;
    this.pitch.textContent = o.pitch === null ? '---' : `${signed(o.pitch)}°`;
    this.acc.textContent = `±${Math.round(o.accuracyDeg)}°${o.source === 'manual' ? ' (manual)' : ''}`;
    this.target.textContent = this.describe(o, t, haveFix);
    this.target.dataset.method = t?.method ?? 'waiting';
    const warn = o.needsCalibration
      ? 'Compass needs calibration: wave your phone in a figure-8'
      : o.pitch !== null && Math.abs(o.pitch) > 80
        ? `Heading frozen: aim ${o.pitch > 0 ? 'lower' : 'higher'} (phone is nearly vertical)`
      : o.accuracyDeg > 20 && o.source !== 'manual'
        ? `Low compass accuracy (±${Math.round(o.accuracyDeg)}°): wave your phone in a figure-8`
        : '';
    this.banner.textContent = warn;
    this.banner.classList.toggle('hidden', !warn);
    this.drawTape(o.heading);
  }

  private describe(o: OrientationState, t: UiTarget | null, haveFix: boolean): string {
    if (!haveFix) return 'Waiting for GPS…';
    if (o.heading === null || o.pitch === null) return 'Waiting for compass…';
    if (!t) return 'Computing…';
    if (t.method === 'none') return 'No hit · sky / beyond 50 km';
    if (t.method === 'poi') return `${formatDistance(t.distance)} · poi · ${t.name}`;
    const parts = [formatDistance(t.distance), t.method === 'building' && t.buildingName ? `building: ${t.buildingName}` : t.method];
    if (t.method === 'terrain') parts.push(`elev ${Math.round(t.elevation)} m`);
    return parts.join(' · ');
  }

  private drawTape(heading: number | null): void {
    const c = this.tape;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    if (c.width !== Math.round(w * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const g = c.getContext('2d')!;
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
