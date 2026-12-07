import { LngLatBounds, Map as MapLibreMap, Marker, setWorkerUrl, type ExpressionSpecification, type GeoJSONSource } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { destination, type LatLon } from '../geo/math';
import type { LockedPin } from '../state/locks';

type FC = GeoJSON.FeatureCollection;
const empty = (): FC => ({ type: 'FeatureCollection', features: [] });
const point = (p: LatLon): GeoJSON.Feature => ({
  type: 'Feature',
  properties: {},
  geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
});

function arc(o: LatLon, from: number, to: number, dist: number): [number, number][] {
  const n = Math.max(2, Math.ceil(Math.abs(to - from) / 3));
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const p = destination(o, from + ((to - from) * i) / n, dist);
    pts.push([p.lon, p.lat]);
  }
  return pts;
}

// Bundlers can't discover MapLibre's worker on their own; point it at the packaged file.
setWorkerUrl(workerUrl);

export interface MapView {
  user: LatLon | null;
  accuracyM: number;
  bearing: number;
  accuracyDeg: number;
  /** Target and its uncertainty band; null when pointing at the sky. */
  target: { pos: LatLon; near: number; far: number; farOpen: boolean } | null;
}

/** Name / height / distance shown next to the target pin in the big map. */
export interface TargetLabel {
  name: string;
  sub: string;
  distance: string;
  /** Pin colour: green when sure, amber when rough. */
  rough: boolean;
  /** White SVG glyph for the pin head (markup we own, never user text). */
  icon?: string;
}

const SKY_LINE_M = 5000;
const BLUE = '#0a84ff';
/** Pixels of the map hidden under the big card's header and buttons. */
const CARD_PAD = { top: 124, bottom: 80, left: 24, right: 24 };
const MINI_PAD = { top: 6, bottom: 6, left: 6, right: 6 };
const MOUNTAIN = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 19.5 9 8.5l3.6 5.6 2.1-3.1 6.8 8.5z" fill="#fff"/></svg>';

/**
 * The one MapLibre map. It lives in the round minimap or in the big map card (the app moves its
 * container); `setDetail` switches between the two looks. Heading-up by default: the direction
 * you are aiming is straight up, so the target sits above the blue dot.
 */
export class PointMap {
  readonly map: MapLibreMap;
  private following = true;
  private headingUp = true;
  private detail = false;
  private ready = false;
  private pending: (() => void)[] = [];
  private onFollowChange: (following: boolean) => void = () => undefined;
  private lastUser: LatLon | null = null;
  private lastView: MapView | null = null;
  private posKey = '';
  private camKey = '';
  private heading = 0;
  private shotTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pin: Marker;
  private readonly pill: Marker;
  private readonly pinName: HTMLElement;
  private readonly pinSub: HTMLElement;
  private readonly pillText: HTMLElement;
  private readonly pinHead: HTMLElement;
  private label: TargetLabel | null = null;

  constructor(container: HTMLElement) {
    this.map = new MapLibreMap({
      container,
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            maxzoom: 19,
            attribution: '© OpenStreetMap contributors',
          },
        },
        layers: [
          { id: 'bg', type: 'background', paint: { 'background-color': '#f2efe9' } },
          { id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-saturation': -0.25, 'raster-contrast': -0.05 } },
        ],
      },
      center: [0, 20],
      zoom: 2,
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
      fadeDuration: 0,
    });
    this.map.touchZoomRotate.disableRotation();
    // Compact attribution starts expanded; keep it a small collapsed (i) button (re-collapse after resize/load).
    const collapse = (): void => container.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
    collapse();
    this.map.once('load', collapse);
    this.map.once('idle', collapse);
    this.map.on('load', () => {
      this.addLayers();
      this.ready = true;
      this.pending.forEach((fn) => fn());
      this.pending = [];
    });
    // originalEvent is only set for user gestures, not programmatic moves.
    this.map.on('dragstart', (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) this.setFollowing(false);
    });
    this.map.on('zoomstart', (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) this.setFollowing(false);
    });

    // Target pin + name (big map only) and the distance pill half-way along the sight line.
    this.pinName = document.createElement('b');
    this.pinSub = document.createElement('span');
    const pinEl = document.createElement('div');
    pinEl.className = 'pm-pin';
    pinEl.setAttribute('aria-hidden', 'true');
    const head = (this.pinHead = document.createElement('i'));
    head.innerHTML = MOUNTAIN;
    const txt = document.createElement('div');
    txt.className = 'pm-pin-text';
    txt.append(this.pinName, this.pinSub);
    pinEl.append(head, txt);
    this.pin = new Marker({ element: pinEl, anchor: 'bottom' }).setLngLat([0, 0]);
    this.pillText = document.createElement('span');
    const pillEl = document.createElement('div');
    pillEl.className = 'pm-pill';
    pillEl.setAttribute('aria-hidden', 'true');
    pillEl.append(this.pillText);
    this.pill = new Marker({ element: pillEl, anchor: 'center' }).setLngLat([0, 0]);
  }

  private addLayers(): void {
    const m = this.map;
    for (const id of ['accuracy', 'band', 'cone', 'line', 'tri', 'target', 'user', 'locks', 'shot']) {
      m.addSource(id, { type: 'geojson', data: empty() });
    }
    m.addLayer({ id: 'accuracy-fill', type: 'fill', source: 'accuracy', paint: { 'fill-color': BLUE, 'fill-opacity': 0.12 } });
    m.addLayer({ id: 'cone-fill', type: 'fill', source: 'cone', paint: { 'fill-color': BLUE, 'fill-opacity': 0.16 } });
    m.addLayer({ id: 'band-fill', type: 'fill', source: 'band', paint: { 'fill-color': BLUE, 'fill-opacity': 0.14 } });
    m.addLayer({
      id: 'line',
      type: 'line',
      source: 'line',
      layout: { 'line-cap': 'round' },
      paint: { 'line-color': BLUE, 'line-width': 3, 'line-dasharray': [0.1, 2.4] },
    });
    const kind = (k: string) => ['==', ['get', 'kind'], k] as ExpressionSpecification;
    m.addLayer({ id: 'tri-ellipse', type: 'fill', source: 'tri', filter: kind('ellipse'), paint: { 'fill-color': '#b184ff', 'fill-opacity': 0.25 } });
    m.addLayer({ id: 'tri-ellipse-line', type: 'line', source: 'tri', filter: kind('ellipse'), paint: { 'line-color': '#8e5cf0', 'line-width': 1.5 } });
    m.addLayer({ id: 'tri-ray', type: 'line', source: 'tri', filter: kind('ray'), paint: { 'line-color': '#8e5cf0', 'line-width': 2.5 } });
    m.addLayer({ id: 'tri-fix', type: 'circle', source: 'tri', filter: kind('fix'), paint: { 'circle-radius': 8, 'circle-color': '#8e5cf0', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    m.addLayer({ id: 'locks', type: 'circle', source: 'locks', paint: { 'circle-radius': 6, 'circle-color': '#ff453a', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
    m.addLayer({ id: 'target', type: 'circle', source: 'target', paint: { 'circle-radius': 7, 'circle-color': '#34c759', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    m.addLayer({ id: 'shot', type: 'circle', source: 'shot', paint: { 'circle-radius': 10, 'circle-color': '#b184ff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    m.addLayer({ id: 'user-halo', type: 'circle', source: 'user', paint: { 'circle-radius': 16, 'circle-color': BLUE, 'circle-opacity': 0.16 } });
    m.addLayer({ id: 'user', type: 'circle', source: 'user', paint: { 'circle-radius': 7, 'circle-color': BLUE, 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    this.applyDetail();
  }

  /** Runs once the style has loaded (immediately if it already has). */
  whenLoaded(fn: () => void): void {
    this.whenReady(fn);
  }

  /** Draws triangulation rays / fix / error ellipse and zooms to them. */
  showTri(fc: FC): void {
    this.whenReady(() => {
      this.setData('tri', fc);
      const b = new LngLatBounds();
      const add = (c: unknown): void => {
        if (Array.isArray(c) && typeof c[0] === 'number') b.extend([c[0], c[1] as number]);
        else if (Array.isArray(c)) c.forEach(add);
      };
      for (const f of fc.features) if (f.geometry.type !== 'Polygon') add((f.geometry as GeoJSON.LineString).coordinates);
      this.setFollowing(false);
      if (!b.isEmpty()) this.fit(b, 50, { bearing: 0 });
    });
  }

  clearTri(): void {
    this.whenReady(() => this.setData('tri', empty()));
  }

  private whenReady(fn: () => void): void {
    if (this.ready) fn();
    else this.pending.push(fn);
  }

  /** Last payload per source: setData re-tiles the whole source in the worker, so skip identical updates. */
  private readonly sent = new Map<string, string>();

  private setData(id: string, data: FC): void {
    const key = JSON.stringify(data);
    if (this.sent.get(id) === key) return;
    const src = this.map.getSource(id) as GeoJSONSource | undefined;
    if (!src) return;
    this.sent.set(id, key);
    src.setData(data);
  }

  onFollow(fn: (following: boolean) => void): void {
    this.onFollowChange = fn;
  }

  /** Map bearing changes (for the north button). */
  onRotate(fn: (bearing: number) => void): void {
    this.map.on('rotate', () => fn(this.map.getBearing()));
  }

  isFollowing(): boolean {
    return this.following;
  }

  private setFollowing(v: boolean): void {
    if (this.following === v) return;
    this.following = v;
    this.onFollowChange(v);
  }

  /** Back to following you (heading-up), framed on you and the target. */
  recenter(): void {
    this.setFollowing(true);
    this.camKey = '';
    if (this.lastView) this.whenReady(() => this.render(this.lastView!, true));
  }

  /** Heading-up (the way you aim is up) or north-up. */
  setHeadingUp(on: boolean): void {
    this.headingUp = on;
    if (!this.following) this.map.easeTo({ bearing: on ? this.heading : 0, duration: 300 });
    this.recenter();
  }

  isHeadingUp(): boolean {
    return this.headingUp;
  }

  /** Big map (pin with name, distance pill, attribution) or the small round minimap. */
  setDetail(on: boolean): void {
    if (this.detail === on) return;
    this.detail = on;
    this.camKey = '';
    this.whenReady(() => this.applyDetail());
    this.syncMarkers();
  }

  private applyDetail(): void {
    const m = this.map;
    const d = this.detail;
    m.setPaintProperty('line', 'line-width', d ? 3 : 2.5);
    m.setPaintProperty('user', 'circle-radius', d ? 7 : 5);
    m.setPaintProperty('user', 'circle-stroke-width', d ? 3 : 2);
    m.setPaintProperty('user-halo', 'circle-radius', d ? 16 : 9);
    m.setPaintProperty('target', 'circle-radius', d ? 6 : 5);
    m.setPaintProperty('target', 'circle-stroke-width', d ? 2 : 2);
    m.setLayoutProperty('target', 'visibility', d && this.label ? 'none' : 'visible');
    m.setLayoutProperty('locks', 'visibility', d ? 'visible' : 'none');
  }

  /** Call when the container size changed. */
  resize(): void {
    this.map.resize();
    this.camKey = '';
    if (this.lastView) this.whenReady(() => this.render(this.lastView!, true));
  }

  onClick(fn: (p: LatLon) => void): void {
    this.map.on('click', (e) => fn({ lat: e.lngLat.lat, lon: e.lngLat.lng }));
  }

  /** Name and distance next to the target pin (big map); null hides them. */
  setTargetLabel(l: TargetLabel | null): void {
    const prev = this.label;
    this.label = l;
    if (l) {
      if (this.pinName.textContent !== l.name) this.pinName.textContent = l.name;
      if (this.pinSub.textContent !== l.sub) this.pinSub.textContent = l.sub;
      if (this.pillText.textContent !== l.distance) this.pillText.textContent = l.distance;
      this.pin.getElement().classList.toggle('rough', l.rough);
      const icon = l.icon ?? MOUNTAIN;
      if (this.pinHead.dataset.icon !== icon) {
        this.pinHead.dataset.icon = icon;
        this.pinHead.innerHTML = icon;
      }
    }
    if (!prev !== !l) {
      this.syncMarkers();
      this.whenReady(() => this.applyDetail());
    }
  }

  private markersOn = false;
  private syncMarkers(): void {
    const on = this.detail && this.label !== null && this.lastView?.target != null;
    if (on === this.markersOn) return;
    this.markersOn = on;
    if (on) {
      this.pin.addTo(this.map);
      this.pill.addTo(this.map);
    } else {
      this.pin.remove();
      this.pill.remove();
    }
  }

  update(v: MapView): void {
    this.lastView = v;
    this.whenReady(() => this.render(v, false));
  }

  /** Smooth heading-up rotation between (throttled) full updates. */
  setHeading(h: number): void {
    this.heading = h;
    if (!this.ready || !this.following || !this.headingUp) return;
    const cur = this.map.getBearing();
    if (Math.abs(((h - cur + 540) % 360) - 180) < 0.3) return;
    this.map.jumpTo({ bearing: h });
  }

  private pad(extra = 0): { top: number; bottom: number; left: number; right: number } {
    const p = this.detail ? CARD_PAD : MINI_PAD;
    // Mid-transition the container can still be minimap-sized: shrink the padding so the map always fits.
    const c = this.map.getContainer();
    const k = Math.min(1, (c.clientWidth * 0.6) / (p.left + p.right + 2 * extra || 1), (c.clientHeight * 0.6) / (p.top + p.bottom + 2 * extra || 1));
    const f = (n: number): number => Math.max(0, Math.floor(n * k));
    return { top: f(p.top + extra), bottom: f(p.bottom + extra), left: f(p.left + extra), right: f(p.right + extra) };
  }

  /**
   * fitBounds adds the camera's current padding (set by the follow view) to the padding option, which can
   * leave no room at all ("Map cannot fit within canvas"). Clear the camera padding first.
   */
  private fit(b: LngLatBounds, extra: number, opts: { bearing?: number }): void {
    this.map.resize();
    this.map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    this.map.fitBounds(b, { padding: this.pad(extra), maxZoom: 16, duration: 500, ...opts });
  }

  private render(v: MapView, force: boolean): void {
    const { user } = v;
    if (!user) return;
    this.lastUser = user;
    this.heading = v.bearing;
    const posKey = `${user.lat},${user.lon},${v.accuracyM}`;
    if (posKey !== this.posKey) {
      // Position only changes on GPS fixes: don't rebuild the 120-point accuracy ring on every heading tick.
      this.posKey = posKey;
      this.setData('user', { type: 'FeatureCollection', features: [point(user)] });
      this.setData('accuracy', {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [arc(user, 0, 360, Math.max(v.accuracyM, 3))] } }],
      });
    }

    const reach = v.target ? v.target.pos : null;
    const lineLen = reach ? Math.max(1, haversineApprox(user, reach)) : SKY_LINE_M;
    const end = reach ?? destination(user, v.bearing, SKY_LINE_M);
    this.setData('line', {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[user.lon, user.lat], [end.lon, end.lat]] } }],
    });
    this.setData('target', { type: 'FeatureCollection', features: v.target ? [point(v.target.pos)] : [] });

    const coneLen = v.target ? (v.target.farOpen ? lineLen * 1.25 : Math.max(v.target.far, lineLen) * 1.05) : SKY_LINE_M;
    const spread = Math.max(4, v.accuracyDeg);
    const a0 = v.bearing - spread;
    const a1 = v.bearing + spread;
    const wedge: [number, number][] = [[user.lon, user.lat], ...arc(user, a0, a1, coneLen), [user.lon, user.lat]];
    this.setData('cone', { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [wedge] } }] });

    if (v.target && v.target.far > v.target.near) {
      const outer = arc(user, a0, a1, v.target.far);
      const inner = arc(user, a0, a1, v.target.near).reverse();
      this.setData('band', {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[...outer, ...inner, outer[0]]] } }],
      });
    } else this.setData('band', empty());

    this.syncMarkers();
    if (reach) {
      this.pin.setLngLat([reach.lon, reach.lat]);
      const mid = destination(user, v.bearing, lineLen / 2);
      this.pill.setLngLat([mid.lon, mid.lat]);
    }

    if (this.following) {
      // Frame you and the target (or a 5 km sight line): centre half-way, zoom so the line fills ~70%.
      const mid = destination(user, v.bearing, lineLen / 2);
      const zoom = this.zoomToFit(user, lineLen);
      const bucket = Math.round(zoom * 4) / 4;
      const key = `${mid.lat.toFixed(5)},${mid.lon.toFixed(5)},${bucket},${this.detail},${this.headingUp}`;
      if (force || key !== this.camKey) {
        this.camKey = key;
        this.map.jumpTo({ center: [mid.lon, mid.lat], zoom: bucket, bearing: this.headingUp ? v.bearing : 0, padding: this.pad() });
      } else if (this.headingUp) this.setHeading(v.bearing);
    }
  }

  /** (MapLibre uses 512 px tiles.) Zoom at which a line of `dist` metres fills ~70% of the visible map. */
  private zoomToFit(user: LatLon, dist: number): number {
    const c = this.map.getContainer();
    const p = this.pad();
    const h = c.clientHeight - p.top - p.bottom;
    const w = c.clientWidth - p.left - p.right;
    const span = Math.max(40, this.headingUp ? h : Math.min(w, h)) * (this.detail ? 0.72 : 0.62);
    const mpp = Math.max(dist, 30) / span;
    const z = Math.log2((78271.52 * Math.cos((user.lat * Math.PI) / 180)) / mpp);
    return Math.max(3, Math.min(17, z));
  }

  setLocks(locks: LockedPin[]): void {
    this.whenReady(() =>
      this.setData('locks', { type: 'FeatureCollection', features: locks.map((l) => point(l)) }),
    );
  }

  /** Shows a temporary marker (default 20 s) and flies to it. */
  showShotMarker(p: LatLon, ms = 20_000): void {
    this.whenReady(() => {
      this.setData('shot', { type: 'FeatureCollection', features: [point(p)] });
      clearTimeout(this.shotTimer);
      this.shotTimer = setTimeout(() => this.setData('shot', empty()), ms);
    });
    this.flyTo(p);
  }

  /** Zooms so all the given points are visible (e.g. you and the target). */
  fitTo(points: LatLon[]): void {
    this.whenReady(() => {
      const b = new LngLatBounds();
      for (const p of points) b.extend([p.lon, p.lat]);
      this.setFollowing(false);
      if (!b.isEmpty()) this.fit(b, 40, {});
    });
  }

  flyTo(p: LatLon): void {
    this.setFollowing(false);
    this.whenReady(() => this.map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(this.map.getZoom(), 14), duration: 500, padding: this.pad() }));
  }

  /** Last known user position (for tests / recentering). */
  get user(): LatLon | null {
    return this.lastUser;
  }
}

function haversineApprox(a: LatLon, b: LatLon): number {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const dx = (b.lon - a.lon) * 111195 * k;
  const dy = (b.lat - a.lat) * 111195;
  return Math.hypot(dx, dy);
}
