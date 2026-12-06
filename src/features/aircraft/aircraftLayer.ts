import { Extrapolator } from './extrapolate';
import { edgeAnchor, observe, project, type Geo } from './geometry';
import { FT_TO_M } from './sources';
import type { Aircraft, CameraInfo, Observer, Pose } from './types';

export interface AircraftLayer {
  update(pose: Pose, camera: CameraInfo, nowMs?: number): void;
  setData(list: Aircraft[], nowMs?: number): void;
  setObserver(obs: Observer): void;
  setOnSelect(cb: ((a: Aircraft | null) => void) | null): void;
  /** Programmatically select (show detail card) or deselect (null). */
  select(id: string | null): void;
  destroy(): void;
}

const STYLE_ID = 'pt-air-style';
const MAX_LABELS = 25;
const MAX_EDGE = 3;

const CSS = `
.pt-air-root{position:absolute;inset:0;overflow:hidden;pointer-events:none;font:12px/1.25 system-ui,sans-serif;color:#fff}
.pt-air-label{position:absolute;left:0;top:0;pointer-events:auto;cursor:pointer;padding:3px 6px;border-radius:6px;color:inherit;font:inherit;text-align:left;
 background:rgba(10,20,40,.72);border:1px solid rgba(120,200,255,.6);white-space:nowrap;transform:translate(-50%,-100%);will-change:transform}
.pt-air-label.pt-air-sel{border-color:#ffd24a;background:rgba(60,45,0,.8)}
.pt-air-cs{display:block;font-weight:600}
.pt-air-sub{display:block;font-size:11px}
.pt-air-arrow{display:inline-block;margin-left:4px;transition:none}
.pt-air-edge{position:absolute;left:0;top:0;width:28px;height:28px;margin:-14px 0 0 -14px;pointer-events:none;will-change:transform}
.pt-air-edge i{position:absolute;inset:0;display:block;font-style:normal;text-align:center;line-height:28px;font-size:18px;color:#7fd0ff;text-shadow:0 0 3px #000}
.pt-air-edge b{position:absolute;left:50%;top:100%;transform:translateX(-50%);font-size:11px;font-weight:600;text-shadow:0 0 3px #000;white-space:nowrap;background:rgba(8,12,18,.78);padding:1px 6px;border-radius:6px}
.pt-air-card{position:absolute;left:8px;right:8px;bottom:8px;pointer-events:auto;padding:10px 12px;border-radius:10px;
 background:rgba(10,20,40,.92);border:1px solid rgba(120,200,255,.6);max-width:420px;margin:0 auto}
.pt-air-card h3{margin:0 0 4px;font-size:15px}
.pt-air-card dl{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin:0}
.pt-air-card dt{opacity:.7}.pt-air-card dd{margin:0}
.pt-air-card a{color:#7fd0ff;margin-right:12px}
.pt-air-close{position:absolute;right:2px;top:0;min-width:44px;min-height:44px;background:none;border:0;color:#fff;font-size:20px;cursor:pointer}
@media(prefers-reduced-motion:reduce){.pt-air-arrow{transition:none}}
`;

export function fmtAlt(altM: number): string {
  const ft = Math.round(altM / FT_TO_M / 100) * 100;
  return `${ft.toLocaleString('en-US')} ft / ${Math.round(altM / 10) * 10} m`;
}
export function fmtDist(m: number): string {
  return m < 10_000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`;
}

interface LabelEl {
  el: HTMLButtonElement;
  name: HTMLSpanElement;
  sub: HTMLSpanElement;
  arrow: HTMLSpanElement;
  aria: string;
}

export function createAircraftLayer(container: HTMLElement): AircraftLayer {
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  const root = document.createElement('div');
  root.className = 'pt-air-root';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Aircraft in view');
  container.appendChild(root);

  const ex = new Extrapolator();
  let observer: Observer | null = null;
  let onSelect: ((a: Aircraft | null) => void) | null = null;
  let selectedId: string | null = null;
  let current = new Map<string, Aircraft>();
  const labels = new Map<string, LabelEl>();
  const edges: { el: HTMLDivElement; arrow: HTMLElement; txt: HTMLElement; label: string; width: number }[] = [];
  let card: HTMLDivElement | null = null;
  let lastNow = Date.now();

  function select(id: string | null): void {
    selectedId = id;
    renderCard();
    onSelect?.(id ? current.get(id) ?? null : null);
  }

  function renderCard(): void {
    card?.remove();
    card = null;
    const a = selectedId ? current.get(selectedId) : undefined;
    if (!a) return;
    card = document.createElement('div');
    card.className = 'pt-air-card';
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', 'Aircraft details');
    const rows: [string, string][] = [
      ['Type', a.type ?? '—'],
      ['Reg', a.reg ?? '—'],
      ['Altitude', fmtAlt(a.altM)],
      ['Speed', a.speedMps === undefined ? '—' : `${Math.round(a.speedMps * 1.94384)} kt / ${Math.round(a.speedMps * 3.6)} km/h`],
      ['Track', a.trackDeg === undefined ? '—' : `${Math.round(a.trackDeg)}°`],
      ['Vert. rate', a.vertRateMps === undefined ? '—' : `${Math.round(a.vertRateMps / 0.00508)} ft/min`],
      ['Squawk', a.squawk ?? '—'],
      ['ICAO hex', a.id.toUpperCase()],
    ];
    const h = document.createElement('h3');
    h.textContent = a.callsign ?? a.id.toUpperCase();
    const close = document.createElement('button');
    close.className = 'pt-air-close';
    close.textContent = '×';
    close.type = 'button';
    close.setAttribute('aria-label', 'Close aircraft details');
    close.addEventListener('click', () => select(null));
    const dl = document.createElement('dl');
    for (const [k, v] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
    const links = document.createElement('div');
    links.style.marginTop = '6px';
    for (const [text, href] of [
      ['ADS-B Exchange', `https://globe.adsbexchange.com/?icao=${encodeURIComponent(a.id)}`],
      ['adsb.lol', `https://adsb.lol/?icao=${encodeURIComponent(a.id)}`],
    ] as const) {
      const l = document.createElement('a');
      l.href = href;
      l.target = '_blank';
      l.rel = 'noopener noreferrer';
      l.textContent = text;
      links.appendChild(l);
    }
    card.append(close, h, dl, links);
    root.appendChild(card);
  }

  function getLabel(id: string): LabelEl {
    let l = labels.get(id);
    if (l) return l;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'pt-air-label';
    const cs = document.createElement('span');
    cs.className = 'pt-air-cs';
    const name = document.createElement('span');
    const arrow = document.createElement('span');
    arrow.className = 'pt-air-arrow';
    arrow.textContent = '➤';
    cs.append(name, arrow);
    const sub = document.createElement('span');
    sub.className = 'pt-air-sub';
    el.append(cs, sub);
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      select(selectedId === id ? null : id);
    });
    root.appendChild(el);
    l = { el, name, sub, arrow, aria: '' };
    labels.set(id, l);
    return l;
  }

  function getEdge(i: number) {
    let e = edges[i];
    if (e) return e;
    const el = document.createElement('div');
    el.className = 'pt-air-edge';
    el.setAttribute('aria-hidden', 'true'); // off-screen duplicates of aircraft already listed as buttons
    const arrow = document.createElement('i');
    arrow.textContent = '▲';
    const txt = document.createElement('b');
    el.append(arrow, txt);
    root.appendChild(el);
    e = { el, arrow, txt, label: '', width: -1 };
    edges[i] = e;
    return e;
  }

  function render(pose: Pose, cam: CameraInfo, nowMs: number): void {
    lastNow = nowMs;
    const list = ex.get(nowMs);
    current = new Map(list.map((a) => [a.id, a]));
    if (selectedId && !current.has(selectedId)) select(null);
    if (!observer) return;

    interface Item {
      a: Aircraft;
      g: Geo;
      p: ReturnType<typeof project>;
    }
    const items: Item[] = [];
    for (const a of list) {
      if (a.onGround) continue;
      const g = observe(observer, a);
      if (g.elevation < -3) continue; // below horizon
      items.push({ a, g, p: project(g.azimuth, g.elevation, pose, cam) });
    }
    items.sort((x, y) => x.g.slant - y.g.slant);

    const visible = items.filter((i) => i.p.onScreen).slice(0, MAX_LABELS);
    const keep = new Set<string>();
    for (const { a, g, p } of visible) {
      keep.add(a.id);
      const l = getLabel(a.id);
      l.el.style.display = '';
      l.el.style.transform = `translate(${p.x.toFixed(1)}px,${p.y.toFixed(1)}px) translate(-50%,-100%)`;
      const sel = a.id === selectedId;
      if (l.el.classList.contains('pt-air-sel') !== sel) l.el.classList.toggle('pt-air-sel', sel);
      const name = a.callsign ?? a.id.toUpperCase();
      if (l.name.textContent !== name) l.name.textContent = name;
      const sub = `${fmtAlt(a.altM)} · ${fmtDist(g.groundDist)}`;
      if (l.sub.textContent !== sub) l.sub.textContent = sub;
      const aria = `${name}, ${sub.replace(/\s*·\s*/g, ', ')}`;
      if (l.aria !== aria) {
        l.aria = aria;
        l.el.setAttribute('aria-label', aria);
      }
      l.el.setAttribute('aria-pressed', String(sel));
      if (a.trackDeg !== undefined) {
        // ➤ points right (east); rotate so it points along track relative to screen-up (approx. heading-up).
        l.arrow.style.transform = `rotate(${(a.trackDeg - pose.heading - 90).toFixed(0)}deg)`;
        l.arrow.style.display = '';
      } else l.arrow.style.display = 'none';
    }
    for (const [id, l] of labels) {
      if (keep.has(id)) continue;
      if (!current.has(id)) {
        l.el.remove();
        labels.delete(id);
      } else l.el.style.display = 'none';
    }

    const off = items.filter((i) => !i.p.onScreen).slice(0, MAX_EDGE);
    for (let i = 0; i < Math.max(edges.length, off.length); i++) {
      const it = off[i];
      if (!it) {
        edges[i]!.el.style.display = 'none';
        continue;
      }
      const e = getEdge(i);
      const pt = edgeAnchor(it.p.screenAngle, cam.width, cam.height, 26);
      e.el.style.display = '';
      e.el.style.transform = `translate(${pt.x.toFixed(1)}px,${pt.y.toFixed(1)}px)`;
      e.arrow.style.transform = `rotate(${((it.p.screenAngle * 180) / Math.PI).toFixed(0)}deg)`;
      const label = `${it.a.callsign ?? it.a.id.toUpperCase()} ${fmtDist(it.g.groundDist)}`;
      if (e.label !== label) {
        e.label = label;
        e.txt.textContent = label;
        e.width = -1; // re-measure lazily
      }
      // Keep the text label fully inside the pane (the arrow itself stays on the edge).
      // offsetWidth forces a synchronous layout, so only measure after the text changed.
      if (e.width < 0) e.width = e.txt.offsetWidth;
      const hw = e.width / 2;
      const cx = Math.max(hw + 6, Math.min(cam.width - hw - 6, pt.x));
      e.txt.style.transform = `translateX(calc(-50% + ${(cx - pt.x).toFixed(1)}px))`;
      const below = pt.y < cam.height / 2;
      e.txt.style.top = below ? '100%' : 'auto';
      e.txt.style.bottom = below ? 'auto' : '100%';
    }
  }

  return {
    update: (pose, cam, nowMs = Date.now()) => render(pose, cam, nowMs),
    setData(list, nowMs = Date.now()) {
      ex.setData(list, nowMs);
      current = new Map(ex.get(nowMs).map((a) => [a.id, a]));
      lastNow = nowMs;
      if (selectedId) renderCard();
    },
    setObserver: (o) => {
      observer = o;
    },
    setOnSelect: (cb) => {
      onSelect = cb;
    },
    select,
    destroy() {
      root.remove();
      labels.clear();
      edges.length = 0;
      onSelect = null;
      void lastNow;
    },
  };
}
