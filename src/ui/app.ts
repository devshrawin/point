import { BuildingStore } from '../geo/buildings';
import { TargetEstimator } from '../geo/estimator';
import { destination, haversine, type LatLon } from '../geo/math';
import type { TargetEstimate } from '../geo/raycast';
import { Terrain } from '../geo/terrain';
import { PointMap } from '../map/map';
import { loadLocks, saveLocks, type LockedPin } from '../state/locks';
import { loadSettings, saveSettings, type Settings } from '../state/settings';
import { startCamera } from '../sensors/camera';
import { GeoSensor, type Position } from '../sensors/geo';
import { OrientationSensor } from '../sensors/orientation';
import { buildDebugPanel } from './debug';
import { el, formatDistance } from './dom';
import { Hud } from './hud';
import { LocksSheet, SettingsSheet } from './sheets';
import { buildStartScreen } from './start';
import { toast } from './toast';

type View = 'split' | 'map' | 'camera';
const VIEWS: View[] = ['split', 'map', 'camera'];
const VIEW_LABEL: Record<View, string> = { split: 'Split', map: 'Map', camera: 'Camera' };
const NO_SENSOR_TIMEOUT_MS = 2000;
const MAP_UPDATE_MS = 200;

/** Manual distance slider: 0..1000 maps logarithmically to 10 m..50 km. */
const sliderToDist = (v: number): number => 10 * 5000 ** (v / 1000);

export function mountApp(root: HTMLElement): void {
  const settings: Settings = loadSettings();
  let locks: LockedPin[] = loadLocks();
  const orientation = new OrientationSensor();
  const geo = new GeoSensor();
  const terrain = new Terrain();
  const buildings = new BuildingStore();

  let debug = new URLSearchParams(location.search).get('debug') === '1';
  let view: View = 'split';
  let mode: 'auto' | 'manual' = 'auto';
  let manualDist = 1000;
  let autoResult: TargetEstimate | null = null;
  let pos: Position | null = null;
  let map: PointMap | null = null;
  let declAt: LatLon | null = null;
  let dirty = true;
  let lastMapUpdate = 0;

  const applySettings = () => {
    orientation.settings = { useDeclination: settings.useDeclination, headingOffset: settings.headingOffset };
    hud.fov = settings.fov;
    saveSettings(settings);
    estimator.invalidate();
    dirty = true;
  };

  const estimator = new TargetEstimator(
    { terrain, buildings, onWarning: (m) => toast(m, 'warn') },
    (r) => {
      autoResult = r;
      dirty = true;
    },
    (e) => toast(`Elevation lookup failed: ${e.message}`, 'error'),
  );

  const hud = new Hud();
  hud.fov = settings.fov;
  orientation.settings = { useDeclination: settings.useDeclination, headingOffset: settings.headingOffset };

  // ---- DOM ----
  const video = el('video', { class: 'camera', playsinline: true, muted: true, autoplay: true, 'data-testid': 'camera' });
  video.muted = true;
  const cameraPane = el('div', { class: 'pane pane-camera' }, video, hud.root);
  const mapEl = el('div', { class: 'map', 'data-testid': 'map' });
  const recenter = el('button', { class: 'btn recenter hidden', 'data-testid': 'recenter', onclick: () => map?.recenter() }, '⌖ Recenter');
  const mapPane = el('div', { class: 'pane pane-map' }, mapEl, recenter);

  const lockBtn = el('button', { class: 'btn primary', 'data-testid': 'lock-button', onclick: lock }, '📍 Lock');
  const modeBtn = el('button', { class: 'btn', 'data-testid': 'mode-toggle', onclick: toggleMode }, 'Auto');
  const locksBtn = el('button', { class: 'btn', 'data-testid': 'locks-button', onclick: () => locksSheet.show() }, 'Pins ', el('span', { class: 'badge', 'data-testid': 'locks-count', text: String(locks.length) }));
  const viewBtn = el('button', { class: 'btn', 'data-testid': 'view-toggle', onclick: cycleView }, VIEW_LABEL.split);
  const settingsBtn = el('button', { class: 'btn', 'data-testid': 'settings-button', 'aria-label': 'Settings', onclick: () => settingsSheet.show() }, '⚙');

  const manualOut = el('output', { 'data-testid': 'manual-out', text: formatDistance(manualDist) });
  const manualInput = el('input', { type: 'range', min: 0, max: 1000, step: 1, value: Math.round((1000 * Math.log(manualDist / 10)) / Math.log(5000)), 'data-testid': 'manual-slider' });
  manualInput.addEventListener('input', () => {
    manualDist = sliderToDist(parseFloat(manualInput.value));
    manualOut.textContent = formatDistance(manualDist);
    dirty = true;
  });
  const manualRow = el('label', { class: 'row manual hidden' }, el('span', {}, 'Distance'), manualInput, manualOut);

  const debugPanel = buildDebugPanel((heading, pitch) => {
    orientation.setManual({ heading, pitch });
    dirty = true;
  });
  debugPanel.classList.add('hidden');

  const toolbar = el('div', { class: 'toolbar' }, el('div', { class: 'toolbar-row' }, lockBtn, modeBtn, locksBtn, viewBtn, settingsBtn), manualRow, debugPanel);

  const settingsSheet = new SettingsSheet(settings, () => orientation.getDeclination(), (s) => {
    Object.assign(settings, s);
    applySettings();
  });
  const locksSheet = new LocksSheet(
    () => locks,
    (id) => {
      locks = locks.filter((l) => l.id !== id);
      persistLocks();
      locksSheet.render();
    },
    (l) => {
      view = view === 'camera' ? 'split' : view;
      applyView();
      map?.flyTo(l);
    },
    () => {
      locks = [];
      persistLocks();
      locksSheet.render();
    },
  );

  const main = el('main', { class: 'main view-split hidden', 'data-testid': 'main' }, cameraPane, toolbar, mapPane);
  const start = buildStartScreen(() => void onStart());
  root.append(start, main, settingsSheet.root, locksSheet.root);

  // ---- actions ----
  function applyView(): void {
    main.classList.remove(...VIEWS.map((v) => `view-${v}`));
    main.classList.add(`view-${view}`);
    viewBtn.textContent = VIEW_LABEL[view];
    requestAnimationFrame(() => map?.resize());
    setTimeout(() => map?.resize(), 250);
  }
  function cycleView(): void {
    view = VIEWS[(VIEWS.indexOf(view) + 1) % VIEWS.length];
    applyView();
  }
  function toggleMode(): void {
    mode = mode === 'auto' ? 'manual' : 'auto';
    modeBtn.textContent = mode === 'auto' ? 'Auto' : 'Manual';
    manualRow.classList.toggle('hidden', mode === 'auto');
    dirty = true;
  }
  function persistLocks(): void {
    saveLocks(locks);
    locksBtn.querySelector('.badge')!.textContent = String(locks.length);
    map?.setLocks(locks);
  }
  function lock(): void {
    const t = currentTarget();
    const o = orientation.state;
    if (!t || t.method === 'none' || !pos || o.heading === null) {
      toast('Nothing to lock: aim at the ground, a building or a hill', 'warn');
      return;
    }
    locks.push({
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      lat: t.lat,
      lon: t.lon,
      elevation: t.method === 'manual' ? null : t.elevation,
      distance: t.distance,
      bearing: o.heading,
      method: t.method,
    });
    persistLocks();
    toast(`Locked pin at ${formatDistance(t.distance)}`);
  }
  function enableDebug(): void {
    if (!debug) toast('No compass detected: debug controls enabled', 'warn');
    debug = true;
    debugPanel.classList.remove('hidden');
    if (orientation.state.source === 'none') orientation.setManual({ heading: 0, pitch: 0 });
    dirty = true;
  }

  /** Target for display: manual distance is computed instantly; auto uses the async raycast. */
  function currentTarget(): TargetEstimate | null {
    const o = orientation.state;
    if (!pos || o.heading === null) return null;
    if (mode === 'manual') {
      const p = destination(pos, o.heading, manualDist);
      return {
        method: 'manual',
        distance: manualDist,
        lat: p.lat,
        lon: p.lon,
        elevation: 0,
        uncertainty: null,
      };
    }
    return autoResult;
  }

  async function onStart(): Promise<void> {
    // Permission request must run inside the click handler's gesture, before any other await.
    const perm = await orientation.requestPermission();
    if (perm === 'denied' && !debug) toast('Motion & orientation permission denied. Reload and allow it, or use debug mode (?debug=1).', 'error', 8000);
    if (perm === 'unsupported' && !debug) toast('Device orientation is not supported here', 'warn');
    orientation.start();
    geo.start();

    start.classList.add('hidden');
    main.classList.remove('hidden');
    document.body.classList.add('running');
    map = new PointMap(mapEl);
    map.setLocks(locks);
    map.onFollow((f) => recenter.classList.toggle('hidden', f));
    map.onClick((p) => {
      if (debug) {
        geo.setManual(p.lat, p.lon);
        toast('Debug position set');
      }
    });
    if (debug) enableDebug();

    geo.onPosition((p) => {
      pos = p;
      if (!declAt || haversine(declAt, p) > 5000) {
        declAt = { lat: p.lat, lon: p.lon };
        orientation.setLocation(p.lat, p.lon);
      }
      dirty = true;
    });
    geo.onError((e) =>
      toast(e.code === e.PERMISSION_DENIED ? 'Location permission denied: Point cannot work without GPS' : `Location error: ${e.message}`, 'error', 8000),
    );
    orientation.subscribe(() => (dirty = true));

    startCamera(video).catch((e: Error) => toast(e.message, 'error', 8000));
    setTimeout(() => {
      if (orientation.state.source === 'none') enableDebug();
    }, NO_SENSOR_TIMEOUT_MS);
    requestAnimationFrame(frame);
  }

  function frame(now: number): void {
    requestAnimationFrame(frame);
    if (!dirty) return;
    dirty = false;
    const o = orientation.state;
    if (pos && o.heading !== null && o.pitch !== null) {
      estimator.update({
        lat: pos.lat,
        lon: pos.lon,
        eyeHeight: settings.eyeHeight,
        bearing: o.heading,
        pitch: o.pitch,
        accuracyDeg: o.accuracyDeg,
        useBuildings: settings.buildings,
      });
    }
    const t = currentTarget();
    hud.update(o, t, pos !== null);
    if (map && pos && now - lastMapUpdate >= MAP_UPDATE_MS) {
      lastMapUpdate = now;
      const u = t?.uncertainty;
      map.update({
        user: pos,
        accuracyM: pos.accuracy,
        bearing: o.heading ?? 0,
        accuracyDeg: o.heading === null ? 0 : o.accuracyDeg,
        target: t && t.method !== 'none'
          ? {
              pos: t,
              near: u ? u.nearDist : t.distance,
              far: u ? u.farDist : t.distance,
              farOpen: u?.farOpen ?? false,
            }
          : null,
      });
    } else if (map && pos) dirty = true; // retry once the map throttle elapses
  }
}
