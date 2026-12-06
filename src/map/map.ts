import { LngLatBounds, Map as MapLibreMap, setWorkerUrl, type ExpressionSpecification, type GeoJSONSource } from 'maplibre-gl';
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

const SKY_LINE_M = 5000;

export class PointMap {
  readonly map: MapLibreMap;
  private following = true;
  private ready = false;
  private pending: (() => void)[] = [];
  private onFollowChange: (following: boolean) => void = () => undefined;
  private lastUser: LatLon | null = null;
  private posKey = '';
  private lastCenter = '';
  private zoomBucket = 0;
  private shotTimer: ReturnType<typeof setTimeout> | undefined;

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
          { id: 'bg', type: 'background', paint: { 'background-color': '#0f1722' } },
          { id: 'osm', type: 'raster', source: 'osm' },
        ],
      },
      center: [0, 20],
      zoom: 2,
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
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
  }

  private addLayers(): void {
    const m = this.map;
    for (const id of ['accuracy', 'band', 'cone', 'line', 'tri', 'target', 'user', 'locks', 'shot']) {
      m.addSource(id, { type: 'geojson', data: empty() });
    }
    m.addLayer({ id: 'accuracy-fill', type: 'fill', source: 'accuracy', paint: { 'fill-color': '#4cc2ff', 'fill-opacity': 0.15 } });
    m.addLayer({ id: 'cone-fill', type: 'fill', source: 'cone', paint: { 'fill-color': '#ff5a4f', 'fill-opacity': 0.14 } });
    m.addLayer({ id: 'cone-outline', type: 'line', source: 'cone', paint: { 'line-color': '#ff5a4f', 'line-width': 1, 'line-opacity': 0.6 } });
    m.addLayer({ id: 'band-fill', type: 'fill', source: 'band', paint: { 'fill-color': '#ffb020', 'fill-opacity': 0.4 } });
    m.addLayer({ id: 'line', type: 'line', source: 'line', paint: { 'line-color': '#ff5a4f', 'line-width': 2.5, 'line-dasharray': [2, 1.5] } });
    const kind = (k: string) => ['==', ['get', 'kind'], k] as ExpressionSpecification;
    m.addLayer({ id: 'tri-ellipse', type: 'fill', source: 'tri', filter: kind('ellipse'), paint: { 'fill-color': '#b184ff', 'fill-opacity': 0.25 } });
    m.addLayer({ id: 'tri-ellipse-line', type: 'line', source: 'tri', filter: kind('ellipse'), paint: { 'line-color': '#b184ff', 'line-width': 1.5 } });
    m.addLayer({ id: 'tri-ray', type: 'line', source: 'tri', filter: kind('ray'), paint: { 'line-color': '#b184ff', 'line-width': 2.5 } });
    m.addLayer({ id: 'tri-fix', type: 'circle', source: 'tri', filter: kind('fix'), paint: { 'circle-radius': 8, 'circle-color': '#b184ff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    m.addLayer({ id: 'locks', type: 'circle', source: 'locks', paint: { 'circle-radius': 7, 'circle-color': '#ffd23f', 'circle-stroke-color': '#000', 'circle-stroke-width': 2 } });
    m.addLayer({ id: 'target', type: 'circle', source: 'target', paint: { 'circle-radius': 9, 'circle-color': '#ff5a4f', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    m.addLayer({ id: 'shot', type: 'circle', source: 'shot', paint: { 'circle-radius': 10, 'circle-color': '#b184ff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
    m.addLayer({ id: 'user', type: 'circle', source: 'user', paint: { 'circle-radius': 8, 'circle-color': '#2d8cff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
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
      if (!b.isEmpty()) this.map.fitBounds(b, { padding: 50, maxZoom: 16, duration: 500 });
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

  private setFollowing(v: boolean): void {
    if (this.following === v) return;
    this.following = v;
    this.onFollowChange(v);
  }

  recenter(): void {
    this.setFollowing(true);
    if (this.lastUser) this.map.easeTo({ center: [this.lastUser.lon, this.lastUser.lat], duration: 400 });
  }

  /** Call when the container size changed (layout toggle). */
  resize(): void {
    this.map.resize();
  }

  onClick(fn: (p: LatLon) => void): void {
    this.map.on('click', (e) => fn({ lat: e.lngLat.lat, lon: e.lngLat.lng }));
  }

  update(v: MapView): void {
    this.whenReady(() => this.render(v));
  }

  private render(v: MapView): void {
    const { user } = v;
    if (!user) return;
    const firstFix = this.lastUser === null;
    this.lastUser = user;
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

    const coneLen = v.target ? (v.target.farOpen ? lineLen * 1.5 : v.target.far) : SKY_LINE_M;
    const a0 = v.bearing - v.accuracyDeg;
    const a1 = v.bearing + v.accuracyDeg;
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

    if (this.following) {
      const zoom = this.zoomToFit(user, v.target ? lineLen : SKY_LINE_M);
      const bucket = Math.round(zoom * 2);
      const opts = { center: [user.lon, user.lat] as [number, number] };
      if (firstFix) {
        this.zoomBucket = bucket;
        this.map.jumpTo({ ...opts, zoom });
      } else if (bucket !== this.zoomBucket) {
        this.zoomBucket = bucket;
        this.map.easeTo({ ...opts, zoom, duration: 400 });
      } else if (posKey !== this.lastCenter) {
        this.lastCenter = posKey;
        this.map.easeTo({ ...opts, duration: 250 });
      }
    }
  }

  /** (MapLibre uses 512 px tiles.) Zoom at which a circle of radius `dist` around the user fits the smaller map dimension. */
  private zoomToFit(user: LatLon, dist: number): number {
    const c = this.map.getContainer();
    const half = Math.max(80, Math.min(c.clientWidth, c.clientHeight) / 2) * 0.85;
    const mpp = Math.max(dist, 30) / half;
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
      if (!b.isEmpty()) this.map.fitBounds(b, { padding: 60, maxZoom: 16, duration: 500 });
    });
  }

  flyTo(p: LatLon): void {
    this.setFollowing(false);
    this.map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(this.map.getZoom(), 14), duration: 500 });
  }
}

function haversineApprox(a: LatLon, b: LatLon): number {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const dx = (b.lon - a.lon) * 111195 * k;
  const dy = (b.lat - a.lat) * 111195;
  return Math.hypot(dx, dy);
}
