import { declutter, poiPriority, type LabelInput } from './declutter';
import type { Poi } from './pois';
import { projectToScreen, type ArCamera, type ArPose } from './project';

export interface ArLayer {
  update(pose: ArPose, camera: ArCamera, pois: Poi[]): void;
  setOnSelect(cb: ((poi: Poi) => void) | null): void;
  destroy(): void;
}

export interface ArLayerOptions {
  maxLabels?: number;
  /** Hide POIs farther than this (m). Default 60 km. */
  maxDistanceM?: number;
  /** Optional per-POI visibility filter (e.g. line-of-sight results). Return false to hide. */
  filter?: (poi: Poi) => boolean;
}

const STYLE_ID = 'pt-ar-style';
const CSS = `
.pt-ar-root{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:2}
.pt-ar-item{position:absolute;left:0;top:0;will-change:transform;pointer-events:none}
.pt-ar-dot{position:absolute;left:-3px;top:-3px;width:6px;height:6px;border-radius:50%;background:#fff;box-shadow:0 0 0 1px rgba(0,0,0,.6)}
.pt-ar-leader{position:absolute;left:0;top:0;width:1px;background:rgba(255,255,255,.8);transform-origin:0 0;box-shadow:0 0 1px rgba(0,0,0,.6)}
.pt-ar-pill{position:absolute;left:0;top:0;box-sizing:border-box;padding:3px 8px;border:0;border-radius:10px;background:rgba(0,0,0,.62);color:#fff;font:600 12px/1.25 system-ui,sans-serif;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:auto;touch-action:manipulation;cursor:pointer}
.pt-ar-pill small{display:block;font-weight:400;font-size:11px}
`;

export const LABEL_HEIGHT = 36;

export function estimateLabelWidth(name: string, sub: string): number {
  return Math.min(220, Math.max(60, Math.max(name.length * 7.2, sub.length * 6.2) + 16));
}

export function formatDistance(m: number): string {
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
}

interface Item {
  root: HTMLDivElement;
  dot: HTMLDivElement;
  leader: HTMLDivElement;
  pill: HTMLButtonElement;
  text: string;
  poi: Poi;
}

export function createArLayer(container: HTMLElement, options: ArLayerOptions = {}): ArLayer {
  const doc = container.ownerDocument;
  if (!doc.getElementById(STYLE_ID)) {
    const s = doc.createElement('style');
    s.id = STYLE_ID;
    s.textContent = CSS;
    doc.head.appendChild(s);
  }
  const root = doc.createElement('div');
  root.className = 'pt-ar-root';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Labels in view'); // plain group, deliberately not a live region: labels move every frame
  container.appendChild(root);

  const items = new Map<string, Item>();
  let onSelect: ((poi: Poi) => void) | null = null;
  let pending: { pose: ArPose; camera: ArCamera; pois: Poi[] } | null = null;
  let raf = 0;
  let lastKey = '';
  let lastPois: Poi[] | null = null;
  let destroyed = false;

  const schedule = (): void => {
    if (!raf && !destroyed) raf = requestAnimationFrame(render);
  };

  function makeItem(poi: Poi): Item {
    const el = doc.createElement('div');
    el.className = 'pt-ar-item';
    const dot = doc.createElement('div');
    dot.className = 'pt-ar-dot';
    const leader = doc.createElement('div');
    leader.className = 'pt-ar-leader';
    const pill = doc.createElement('button');
    pill.type = 'button';
    pill.className = 'pt-ar-pill';
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      const it = items.get(poi.id);
      if (it && onSelect) onSelect(it.poi);
    });
    el.append(leader, dot, pill);
    root.appendChild(el);
    return { root: el, dot, leader, pill, text: '', poi };
  }

  function render(): void {
    raf = 0;
    if (destroyed || !pending) return;
    const { pose, camera, pois } = pending;
    const labels: LabelInput[] = [];
    const meta = new Map<string, { poi: Poi; name: string; sub: string }>();
    const maxD = options.maxDistanceM ?? 60000;
    for (const poi of pois) {
      if (options.filter && !options.filter(poi)) continue;
      const top = (poi.elev ?? pose.eyeElev) + (poi.heightAboveGround ?? 0);
      const pr = projectToScreen(pose, { lat: poi.lat, lon: poi.lon, elev: top }, camera, 20);
      if (!pr.visible || pr.distance > maxD) continue;
      const sub = `${formatDistance(pr.distance)}${poi.elev !== undefined ? ` · ${Math.round(poi.elev)} m` : ''}`;
      labels.push({
        id: poi.id,
        x: pr.x,
        y: pr.y,
        width: estimateLabelWidth(poi.name, sub),
        height: LABEL_HEIGHT,
        priority: poiPriority(poi.kind, pr.distance, poi.elev),
      });
      meta.set(poi.id, { poi, name: poi.name, sub });
    }
    const placed = declutter(labels, {
      screenWidth: camera.width,
      screenHeight: camera.height,
      maxLabels: options.maxLabels ?? 25,
    });
    const used = new Set<string>();
    for (const p of placed) {
      const m = meta.get(p.id)!;
      used.add(p.id);
      let it = items.get(p.id);
      if (!it) {
        it = makeItem(m.poi);
        items.set(p.id, it);
      }
      it.poi = m.poi;
      const text = `${m.name}\n${m.sub}`;
      if (it.text !== text) {
        it.text = text;
        it.pill.textContent = '';
        it.pill.append(doc.createTextNode(m.name));
        const small = doc.createElement('small');
        small.textContent = m.sub;
        it.pill.appendChild(small);
        it.pill.setAttribute('aria-label', `${m.name}, ${m.sub.replace(/\s*·\s*/g, ', ')}`);
      }
      it.root.style.display = '';
      it.root.style.transform = `translate3d(${p.anchorX.toFixed(1)}px,${p.anchorY.toFixed(1)}px,0)`;
      const dx = p.left - p.anchorX;
      const dy = p.top - p.anchorY;
      it.pill.style.width = `${p.width}px`;
      it.pill.style.height = `${p.height}px`;
      it.pill.style.transform = `translate(${dx.toFixed(1)}px,${dy.toFixed(1)}px)`;
      if (p.leader) {
        // Line from anchor to bottom-centre of the pill.
        const tx = dx + p.width / 2;
        const ty = dy + p.height;
        const len = Math.hypot(tx, ty);
        const ang = Math.atan2(ty, tx) - Math.PI / 2;
        it.leader.style.display = '';
        it.leader.style.height = `${len.toFixed(1)}px`;
        it.leader.style.transform = `rotate(${ang.toFixed(4)}rad)`;
      } else {
        it.leader.style.display = 'none';
      }
    }
    for (const [id, it] of items) {
      if (!used.has(id)) {
        it.root.remove();
        items.delete(id);
      }
    }
  }

  return {
    update(pose, camera, pois) {
      // Same view and same POI list as the last render: nothing can have moved, skip projection + declutter.
      const q = (v: number): number => Math.round(v * 50);
      const key = `${q(pose.heading)}|${q(pose.pitch)}|${q(pose.roll)}|${pose.lat}|${pose.lon}|${pose.eyeElev}|${camera.width}|${camera.height}|${camera.hfovDeg}`;
      const same = key === lastKey && pois === lastPois && !raf;
      pending = { pose, camera, pois };
      if (same) return;
      lastKey = key;
      lastPois = pois;
      schedule();
    },
    setOnSelect(cb) {
      onSelect = cb;
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      items.clear();
      root.remove();
      onSelect = null;
      pending = null;
    },
  };
}
