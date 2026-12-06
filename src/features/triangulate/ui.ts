import { trapDialog, type DialogHandle } from '../../ui/a11y';
import { createSession, stepText } from './session';
import type { Sighting, Snapshot, TriResult, TriSession } from './session';
import { ellipseRing } from './intersect';
import { formatDistance, formatRelative } from './nav';
import type { NavInfo } from './nav';
import { shareTarget } from './share';

export interface PanelPose {
  lat: number;
  lon: number;
  /** GPS accuracy, metres. */
  accuracy: number;
  /** True compass heading of the camera, degrees. */
  heading: number;
  /** Camera pitch, degrees. */
  pitch: number;
  /** Optional compass 1-sigma in degrees. */
  headingSigmaDeg?: number;
}

export interface SavedPoint {
  lat: number;
  lon: number;
  distance: number;
  /** Semi-major 1-sigma error, metres. */
  errorM: number;
  bearing: number;
}

export interface GeoJSONFeatureCollection {
  type: 'FeatureCollection';
  features: { type: 'Feature'; geometry: { type: string; coordinates: unknown }; properties: Record<string, unknown> }[];
}

export interface PanelDeps {
  getPose(): PanelPose | null;
  onSavePin(point: SavedPoint): void;
  /** Receives two (or n) rays + fix point + ellipse polygon. */
  onShowOnMap(geojson: GeoJSONFeatureCollection): void;
  /** Optional: supply a session (e.g. for tests); defaults to a localStorage-backed one. */
  session?: TriSession;
  /** Poll interval for live position, ms (default 500). */
  pollMs?: number;
}

export interface TriPanel {
  session: TriSession;
  open(): void;
  close(): void;
  destroy(): void;
}

export function resultToGeoJSON(sightings: Sighting[], r: TriResult): GeoJSONFeatureCollection {
  const features: GeoJSONFeatureCollection['features'] = sightings.map((s, i) => ({
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: [
        [s.lon, s.lat],
        [r.lon, r.lat],
      ],
    },
    properties: { kind: 'ray', index: i, bearing: s.bearing },
  }));
  features.push({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [r.lon, r.lat] },
    properties: { kind: 'fix', distance: r.distance, errorM: r.errorM },
  });
  features.push({
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [ellipseRing(r, r.errorEllipse, 1)] },
    properties: { kind: 'ellipse', sigma: 1 },
  });
  return { type: 'FeatureCollection', features };
}

const CSS = `
.pt-tri-sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.pt-tri-sheet{visibility:hidden;position:fixed;left:0;right:0;bottom:0;z-index:50;background:rgba(18,20,24,.96);color:#f2f4f7;
 border-radius:16px 16px 0 0;padding:12px 16px calc(14px + env(safe-area-inset-bottom));font:14px/1.35 system-ui,sans-serif;
 box-shadow:0 -4px 20px rgba(0,0,0,.4);transform:translateY(100%);transition:transform .2s ease,visibility 0s .2s;max-height:60vh;overflow:auto}
.pt-tri-sheet.pt-tri-open{transform:translateY(0);visibility:visible;transition-delay:0s}
@media(prefers-reduced-motion:reduce){.pt-tri-sheet{transition:none}.pt-tri-arrow svg{transition:none}}
.pt-tri-close{position:absolute;right:8px;top:6px;width:44px;height:44px;border:0;background:none;color:#f2f4f7;font-size:24px}
.pt-tri-handle{width:36px;height:4px;border-radius:2px;background:#555;margin:0 auto 8px}
.pt-tri-step{margin-right:44px;font-size:15px;font-weight:600;margin-bottom:8px}
.pt-tri-warn{color:#ffb84d}
.pt-tri-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}
.pt-tri-cell{background:#23272e;border-radius:8px;padding:6px 10px}
.pt-tri-cell b{display:block;font-size:17px}
.pt-tri-cell span{font-size:11px;color:#9aa4b2}
.pt-tri-good b{color:#5fd68a}.pt-tri-bad b{color:#ffb84d}
.pt-tri-row{display:flex;gap:8px;flex-wrap:wrap}
.pt-tri-btn{flex:1;min-width:90px;min-height:44px;border:0;border-radius:10px;padding:12px;background:#2a62d6;color:#fff;font:inherit;font-weight:600}
.pt-tri-btn.pt-tri-alt{background:#2c313a}
.pt-tri-btn:disabled{opacity:.45}
.pt-tri-result{background:#1c2a22;border-radius:10px;padding:10px 12px;margin-bottom:10px}
.pt-tri-big{font-size:24px;font-weight:700}
.pt-tri-arrow{display:flex;align-items:center;gap:12px;color:#f2f4f7;font:14px system-ui,sans-serif}
.pt-tri-arrow svg{width:56px;height:56px;transition:transform .15s linear}
.pt-tri-arrow-dist{font-size:20px;font-weight:700}
`;

let cssInjected = false;
function injectCss(): void {
  if (cssInjected || typeof document === 'undefined') return;
  const el = document.createElement('style');
  el.setAttribute('data-pt-tri', '');
  el.textContent = CSS;
  document.head.appendChild(el);
  cssInjected = true;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function cell(label: string, value: string, cls = ''): HTMLElement {
  const c = el('div', `pt-tri-cell ${cls}`.trim());
  c.append(el('b', '', value), el('span', '', label));
  return c;
}

export function createTriangulatePanel(container: HTMLElement, deps: PanelDeps): TriPanel {
  injectCss();
  const session = deps.session ?? createSession();
  const root = el('div', 'pt-tri-sheet');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-labelledby', 'pt-tri-title');
  const title = el('h2', 'pt-tri-sr', 'Triangulate');
  title.id = 'pt-tri-title';
  root.append(title, el('div', 'pt-tri-handle'));
  root.lastElementChild!.setAttribute('aria-hidden', 'true');
  const closeBtn = el('button', 'pt-tri-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close triangulation');
  root.append(closeBtn);
  const body = el('div', 'pt-tri-body');
  root.append(body);
  container.append(root);

  let isOpen = false;
  let dialog: DialogHandle | null = null;
  let destroyed = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const pollPose = (): void => {
    const p = deps.getPose();
    if (p) session.updatePosition({ lat: p.lat, lon: p.lon, accuracy: p.accuracy });
    refreshDisabled();
  };

  /** Poll only while the panel is open, a session is active and the page is visible. */
  const syncPolling = (): void => {
    const hidden = typeof document !== 'undefined' && document.hidden;
    const want = !destroyed && isOpen && !hidden && session.getSnapshot().phase !== 'idle';
    if (want && timer === null) {
      timer = setInterval(pollPose, deps.pollMs ?? 500);
      pollPose();
    } else if (!want && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const record = (): void => {
    const p = deps.getPose();
    if (!p) return;
    const sigma = p.headingSigmaDeg;
    session.recordSighting({
      lat: p.lat,
      lon: p.lon,
      bearing: p.heading,
      accuracy: p.accuracy,
      pitch: p.pitch,
      ...(typeof sigma === 'number' && Number.isFinite(sigma) && sigma > 0 ? { headingSigmaDeg: sigma } : {}),
    });
  };

  const button = (label: string, onClick: () => void, alt = false, disabled = false): HTMLButtonElement => {
    const b = el('button', alt ? 'pt-tri-btn pt-tri-alt' : 'pt-tri-btn', label);
    b.type = 'button';
    b.disabled = disabled;
    b.addEventListener('click', onClick);
    return b;
  };

  // Live references into the currently built DOM so ticks can update in place.
  interface View {
    key: string;
    step: HTMLElement;
    recordBtn: HTMLButtonElement | null;
    baseCell: HTMLElement | null;
    crossCell: HTMLElement | null;
  }
  let view: View | null = null;

  function refreshDisabled(): void {
    if (view?.recordBtn) view.recordBtn.disabled = !deps.getPose();
  }

  const setCell = (c: HTMLElement, label: string, value: string, cls: string): void => {
    c.className = `pt-tri-cell ${cls}`.trim();
    const b = c.firstElementChild as HTMLElement;
    const sp = c.lastElementChild as HTMLElement;
    if (b.textContent !== value) b.textContent = value;
    if (sp.textContent !== label) sp.textContent = label;
  };

  const updateLive = (s: Snapshot): void => {
    if (!view) return;
    const text = stepText(s);
    if (view.step.textContent !== text) view.step.textContent = text;
    view.step.className = s.warning ? 'pt-tri-step pt-tri-warn' : 'pt-tri-step';
    refreshDisabled();
    if (view.baseCell && view.crossCell) {
      const baseOk = s.baseline !== null && s.baseline >= s.minBaseline;
      const crossOk = s.predictedCrossing !== null && s.predictedCrossing >= s.recommendedCrossing;
      setCell(
        view.baseCell,
        `Baseline (aim ≥ ${formatDistance(s.minBaseline)})`,
        s.baseline === null ? '–' : formatDistance(s.baseline),
        s.baseline === null ? '' : baseOk ? 'pt-tri-good' : 'pt-tri-bad',
      );
      setCell(
        view.crossCell,
        `Crossing (aim ≥ ${s.recommendedCrossing}°)`,
        s.predictedCrossing === null ? '–' : `${s.predictedCrossing.toFixed(0)}°`,
        s.predictedCrossing === null ? '' : crossOk ? 'pt-tri-good' : 'pt-tri-bad',
      );
    }
  };

  const structureKey = (s: Snapshot): string => {
    const r = s.result;
    return [
      s.phase,
      s.sightings.length,
      s.warning ?? '',
      r ? `${r.distance.toFixed(1)}/${r.errorM.toFixed(1)}/${r.crossingAngle.toFixed(0)}/${r.n}` : '',
    ].join('|');
  };

  const build = (s: Snapshot, key: string): void => {
    body.replaceChildren();
    const step = el('div', 'pt-tri-step', stepText(s));
    body.append(step);
    const v: View = { key, step, recordBtn: null, baseCell: null, crossCell: null };
    const row = el('div', 'pt-tri-row');
    if (s.phase === 'idle') {
      row.append(button('Start triangulation', () => session.start()));
    } else if (s.phase === 'aim1') {
      v.recordBtn = button('Record sighting', record, false, !deps.getPose());
      row.append(v.recordBtn, button('Cancel', () => session.reset(), true));
    } else if (s.phase === 'moving') {
      const grid = el('div', 'pt-tri-grid');
      v.baseCell = cell('', '');
      v.crossCell = cell('', '');
      grid.append(v.baseCell, v.crossCell);
      body.append(grid);
      v.recordBtn = button(`Record sighting ${s.sightings.length + 1}`, record, false, !deps.getPose());
      row.append(v.recordBtn, button('Cancel', () => session.reset(), true));
    } else if (s.result) {
      const r = s.result;
      const card = el('div', 'pt-tri-result');
      card.append(
        el('div', 'pt-tri-big', formatDistance(r.distance)),
        el('div', '', `± ${formatDistance(r.errorM)} (1σ) · crossing ${r.crossingAngle.toFixed(0)}° · ${r.n} sightings`),
      );
      body.append(card);
      const last = s.sightings[s.sightings.length - 1];
      row.append(
        button('Save as pin', () =>
          deps.onSavePin({ lat: r.lat, lon: r.lon, distance: r.distance, errorM: r.errorM, bearing: last.bearing }),
        ),
        button('Share', () => {
          void shareTarget({ kind: 'point', lat: r.lat, lon: r.lon }).then((res) => {
            if (res.method === 'clipboard' && res.ok) step.textContent = 'Link copied to clipboard.';
          });
        }, true),
        button('Show on map', () => deps.onShowOnMap(resultToGeoJSON(s.sightings, r)), true),
        button('Add sighting', () => session.addAnother(), true),
        button('New', () => session.reset(), true),
      );
    }
    body.append(row);
    view = v;
    if (isOpen && !root.contains(document.activeElement)) dialog?.refocus(); // the focused button was just replaced
  };

  const render = (s: Snapshot): void => {
    const key = structureKey(s);
    if (!view || view.key !== key) build(s, key);
    updateLive(s);
    syncPolling();
  };

  const open = (): void => {
    isOpen = true;
    root.classList.add('pt-tri-open');
    dialog ??= trapDialog(root, close);
    syncPolling();
    if (timer === null) pollPose();
  };
  const close = (): void => {
    isOpen = false;
    root.classList.remove('pt-tri-open');
    dialog?.release();
    dialog = null;
    syncPolling();
  };
  closeBtn.addEventListener('click', close);
  const onVis = (): void => syncPolling();
  document.addEventListener('visibilitychange', onVis);

  const unsub = session.subscribe(render);
  render(session.getSnapshot());

  return {
    session,
    open,
    close,
    destroy() {
      destroyed = true;
      syncPolling();
      document.removeEventListener('visibilitychange', onVis);
      unsub();
      root.remove();
    },
  };
}

export interface NavArrow {
  update(info: NavInfo): void;
  destroy(): void;
}

export function createNavArrow(container: HTMLElement): NavArrow {
  injectCss();
  const wrap = el('div', 'pt-tri-arrow');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M12 2 L19 20 L12 16 L5 20 Z');
  path.setAttribute('fill', '#5fd68a');
  svg.append(path);
  const text = el('div', '');
  const dist = el('div', 'pt-tri-arrow-dist');
  const sub = el('div', '');
  text.append(dist, sub);
  wrap.append(svg, text);
  container.append(wrap);
  return {
    update(info) {
      svg.style.transform = `rotate(${info.relativeAngle}deg)`;
      dist.textContent = formatDistance(info.distance);
      sub.textContent = formatRelative(info.relativeAngle);
    },
    destroy() {
      wrap.remove();
    },
  };
}
