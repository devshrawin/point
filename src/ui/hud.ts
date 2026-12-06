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

const LABELS: Record<number, string> = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
const DETAILS_KEY = 'point.hud.details.v1';
/** Head/tilt speed (deg/s) above which we ask the user to hold still. */
const MOVING_DEG_PER_S = 30;
const SETTLE_MS = 450;

interface Described {
  /** One calm sentence when there is no answer yet ("Point at something far away"). */
  status: string;
  name: string;
  distance: string;
  confidence: string;
  /** Technical details (shown only under "Details"). */
  method: string;
  elev: string;
  range: string;
  spot: string;
}

const NO_ANSWER: Described = { status: '', name: '', distance: '', confidence: '', method: '—', elev: '—', range: '—', spot: '—' };

export class Hud {
  readonly root: HTMLElement;
  private readonly tape = el('canvas', { class: 'tape', 'data-testid': 'compass-tape', 'aria-hidden': 'true' });
  private readonly heading = el('span', { 'data-testid': 'hud-heading', text: '---' });
  private readonly pitch = el('span', { 'data-testid': 'hud-pitch', text: '---' });
  private readonly acc = el('span', { 'data-testid': 'hud-acc', text: '---' });
  private readonly dMethod = el('span', { 'data-testid': 'hud-method', text: '—' });
  private readonly dElev = el('span', { 'data-testid': 'hud-elev', text: '—' });
  private readonly dRange = el('span', { 'data-testid': 'hud-range', text: '—' });
  private readonly dSpot = el('span', { 'data-testid': 'hud-spot', text: '—' });
  private readonly statusLine = el('div', { class: 'hc-status', 'data-testid': 'hud-status', text: 'Finding your location…' });
  private readonly nameLine = el('div', { class: 'hc-name', 'data-testid': 'hud-name' });
  private readonly distLine = el('div', { class: 'hc-dist', 'data-testid': 'hud-distance' });
  private readonly confLine = el('span', { class: 'hc-conf', 'data-testid': 'hud-confidence' });
  /** Visually hidden polite live region for the target readout; written rarely (see announceTarget). */
  private readonly targetLive = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'data-testid': 'hud-target-live' });
  /** Visually hidden assertive region for the calibration / frozen-heading banner; written once per condition. */
  private readonly bannerAlert = el('div', { class: 'sr-only', role: 'alert', 'data-testid': 'hud-alert' });
  private lastAnnounce = { key: '', dist: NaN, at: -Infinity };
  private alertKey = '';
  /** The one big button: frames you and the target on the map. */
  readonly showMapBtn = el('button', { type: 'button', class: 'btn primary hc-primary', 'data-testid': 'show-on-map', disabled: true, onclick: () => this.onShowMap() }, el('span', { 'aria-hidden': 'true' }, '🗺'), ' Show on map');
  /** Set by the app: switch to a map view framed on the current target. */
  onShowMap: () => void = () => undefined;
  /** Nearby places (for naming what you are pointing at). */
  pois: readonly Poi[] = [];
  /** Row inside the card for contextual buttons (POI save / clear). */
  readonly actions = el('div', { class: 'hud-actions hidden', 'data-testid': 'hud-actions' });
  /** Always-visible slot inside the card (manual distance slider lives here while active). */
  readonly manualSlot = el('div', { class: 'hc-manual' });
  /** Inside the collapsible Details block (distance mode toggle lives here). */
  readonly detailsExtra = el('div', { class: 'hc-extra' });
  /** Row above the card for floating camera actions (shutter, "What is that?"). */
  readonly fab = el('div', { class: 'fab-row' });
  private readonly details = disclosure({
    label: 'Details',
    storageKey: DETAILS_KEY,
    testId: 'hud-details-toggle',
    class: 'hc-details',
    content: el('div', { class: 'hc-details-body', 'data-testid': 'hud-details' },
      el('dl', { class: 'hc-grid' },
        ...([
          ['Direction', this.heading],
          ['Tilt', this.pitch],
          ['Compass accuracy', this.acc],
          ['Found by', this.dMethod],
          ['Ground height', this.dElev],
          ['Distance range', this.dRange],
          ['Spot', this.dSpot],
        ] as const).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]),
      ),
      this.detailsExtra,
    ),
  });
  private readonly target = el('div', { class: 'target-readout', role: 'group', 'aria-label': 'Target', 'data-testid': 'hud-target' },
    this.statusLine,
    el('div', { class: 'hc-answer' }, this.nameLine, el('div', { class: 'hc-dist-row' }, this.distLine, this.confLine)),
    this.manualSlot,
    this.showMapBtn,
    this.actions,
    this.details.root,
  );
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
  private motion = { heading: NaN, pitch: NaN, t: 0, movingUntil: 0 };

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
      this.targetLive,
      this.bannerAlert,
      this.banner,
      el('div', { class: 'crosshair' }),
      el('div', { class: 'readouts' }, this.fab, this.target),
    );
  }

  update(o: OrientationState, t: UiTarget | null, haveFix: boolean): void {
    const now = performance.now();
    this.setText(this.heading, o.heading === null ? '---' : `${Math.round(o.heading)}° ${compassPoint(o.heading)}`);
    this.setText(this.pitch, o.pitch === null ? '---' : `${signed(o.pitch)}°`);
    this.setText(this.acc, `±${Math.round(o.accuracyDeg)}°${o.source === 'manual' ? ' (manual)' : ''}`);
    const moving = this.trackMotion(o, now);
    const d = this.describe(o, t, haveFix);
    const answered = d.name !== '';
    this.setText(this.statusLine, moving && answered ? 'Hold steady…' : d.status);
    this.statusLine.classList.toggle('hidden', !(moving && answered) && d.status === '');
    this.setText(this.nameLine, d.name);
    this.setText(this.distLine, d.distance);
    this.setText(this.confLine, d.confidence);
    this.confLine.classList.toggle('hidden', d.confidence === '');
    this.setText(this.dMethod, d.method);
    this.setText(this.dElev, d.elev);
    this.setText(this.dRange, d.range);
    this.setText(this.dSpot, d.spot);
    const method = t?.method ?? 'waiting';
    if (this.target.dataset.method !== method) this.target.dataset.method = method;
    const state = answered ? 'answer' : 'status';
    if (this.target.dataset.state !== state) this.target.dataset.state = state;
    this.target.classList.toggle('moving', moving);
    this.showMapBtn.disabled = !answered;
    const calib = o.needsCalibration || (o.accuracyDeg > 20 && o.source !== 'manual');
    const warn = calib
      ? 'Compass needs a tune-up'
      : o.pitch !== null && Math.abs(o.pitch) > 80
        ? `Phone is nearly upright — tilt it ${o.pitch > 0 ? 'down' : 'up'} a little`
        : '';
    if (!warn) this.bannerDismissed = false; // re-arm once the condition clears
    this.setText(this.bannerText, calib ? 'Compass needs a tune-up: wave your phone in a figure-8' : warn);
    this.bannerFig.classList.toggle('hidden', !calib);
    this.banner.classList.toggle('hidden', !warn || this.bannerDismissed);
    this.announceBanner(calib ? 'calib' : warn, !warn || this.bannerDismissed);
    if (!moving) this.announceTarget(t, d);
    this.drawTape(o.heading);
  }

  /** True while the phone is being swung around (and for a moment after), so the answer is not trusted yet. */
  private trackMotion(o: OrientationState, now: number): boolean {
    const m = this.motion;
    if (o.heading !== null && o.pitch !== null && Number.isFinite(m.heading) && now > m.t) {
      const dh = Math.abs(((o.heading - m.heading + 540) % 360) - 180);
      const dp = Math.abs(o.pitch - m.pitch);
      const dt = (now - m.t) / 1000;
      if (dt > 0.03 && (dh + dp) / dt > MOVING_DEG_PER_S) m.movingUntil = now + SETTLE_MS;
    }
    if (o.heading !== null && o.pitch !== null && (!Number.isFinite(m.heading) || now - m.t > 30)) {
      m.heading = o.heading;
      m.pitch = o.pitch;
      m.t = now;
    }
    return now < m.movingUntil;
  }

  /** role=alert text is set once when a condition appears (not on every accuracy change) and cleared when it goes. */
  private announceBanner(key: string, hidden: boolean): void {
    const k = hidden ? '' : key;
    if (k === this.alertKey) return;
    this.alertKey = k;
    this.bannerAlert.textContent = k === '' ? '' : k === 'calib' ? 'Compass needs a tune-up. Wave your phone in a figure-8.' : k;
  }

  /** Announce the target only when the method changes or distance moves by more than 5%, at most once per 2 s. */
  private announceTarget(t: UiTarget | null, d: Described): void {
    const method = t?.method ?? 'waiting';
    const key = t?.method === 'poi' ? `poi:${t.name}` : method;
    const dist = t && t.method !== 'none' ? t.distance : NaN;
    const a = this.lastAnnounce;
    const now = performance.now();
    const methodChanged = key !== a.key;
    const moved = Number.isFinite(dist) && Number.isFinite(a.dist) && Math.abs(dist - a.dist) > 0.05 * a.dist;
    if (!methodChanged && !moved) return;
    if (now - a.at < 2000) return; // retried on the next frame while the condition still holds
    this.lastAnnounce = { key, dist, at: now };
    this.targetLive.textContent = d.name ? `${d.name}, ${d.distance}${d.confidence ? `, ${d.confidence}` : ''}` : d.status;
  }

  private describe(o: OrientationState, t: UiTarget | null, haveFix: boolean): Described {
    const status = (s: string): Described => ({ ...NO_ANSWER, status: s });
    if (!haveFix) return status('Finding your location…');
    if (o.heading === null || o.pitch === null) return status('Waiting for the compass…');
    if (!t) return status('Point at something far away');
    if (t.method === 'none') return status('Too much sky — tilt down');
    const base = { status: '', distance: friendlyDistance(t.distance), confidence: confidenceWords(t, o.accuracyDeg), spot: `${t.lat.toFixed(5)}, ${t.lon.toFixed(5)}` };
    if (t.method === 'poi') return { ...base, name: t.name, method: 'known place', elev: `${Math.round(t.elevation)} m`, range: '—' };
    if (t.method === 'manual') return { ...base, name: 'Your distance', method: 'manual', elev: '—', range: '—' };
    const u = t.uncertainty;
    let range = '—';
    if (u && (u.farOpen || Math.abs(u.farDist - u.nearDist) > 1)) {
      range = u.farOpen ? `${formatDistance(u.nearDist)} or more` : rangeText(u.nearDist, u.farDist);
    }
    const near = nearestPoiName(this.pois, t.lat, t.lon, t.distance);
    const kind = t.method === 'building' ? (t.buildingName ?? 'Building') : o.pitch >= 0 && t.distance > 800 ? 'Hill or mountain' : 'Ground';
    return { ...base, name: near ?? kind, method: t.method, elev: `${Math.round(t.elevation)} m`, range };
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
        }
      }
      g.globalAlpha = 1;
    } else {
      g.fillText('compass not available', w / 2, h / 2);
    }
    g.fillStyle = '#ffd23f';
    g.beginPath();
    g.moveTo(w / 2 - 6, 0);
    g.lineTo(w / 2 + 6, 0);
    g.lineTo(w / 2, 9);
    g.fill();
  }
}
