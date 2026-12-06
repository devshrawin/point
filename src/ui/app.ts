import { BuildingStore } from '../geo/buildings';
import { TargetEstimator } from '../geo/estimator';
import { angleDiff, bearingTo, destination, haversine, type LatLon } from '../geo/math';
import type { TargetEstimate } from '../geo/raycast';
import { Terrain } from '../geo/terrain';
import {
  addAircraftLayer,
  createAircraftController,
  createAircraftLayer,
  DEFAULT_PROVIDERS,
  proxyProvider,
  type AircraftController,
  type AircraftMapLayer,
} from '../features/aircraft';
import { createCaptureButton, createGallerySheet, getGallery, takeCapture, type CaptureLabel } from '../features/capture';
import { computeHorizon, createHorizonOverlay, type HorizonProfile } from '../features/horizon';
import { checkVisibility, createArLayer, createPoiService, poiPriority, type Poi } from '../features/ar';
import { createHeightPanel, createSkyLayer, type UiPose } from '../features/sky';
import {
  createNavArrow,
  createTriangulatePanel,
  decodeShare,
  navInfo,
  pinsToGeoJSON,
  pinsToKML,
  shareTarget,
  type NavArrow,
} from '../features/triangulate';
import { PointMap } from '../map/map';
import { loadLocks, saveLocks, type LockedPin } from '../state/locks';
import { loadSettings, saveSettings, type Settings } from '../state/settings';
import { startCamera } from '../sensors/camera';
import { GeoSensor, type Position } from '../sensors/geo';
import { HeightTracker, heightToFloor } from '../sensors/height';
import { OrientationSensor, type OrientationState } from '../sensors/orientation';
import { buildDebugPanel } from './debug';
import { effectiveHfov } from './fov';
import { el, formatDistance } from './dom';
import { Hud, type PoiTarget, type UiTarget } from './hud';
import { HorizonSheet, LocksSheet, MoreSheet, SettingsSheet } from './sheets';
import { buildStartScreen } from './start';
import { showFirstRunHint } from './hint';
import { showCalibration, startCalibrationWatch } from './calibrate';
import { toast } from './toast';
import { IdentifyError, getGeminiKey, buildContext, identifyTarget, createIdentifyButton, createIdentifyCard, errorMessage, type CandidatePoi } from '../features/identify';

type View = 'split' | 'map' | 'camera';
const VIEWS: View[] = ['split', 'map', 'camera'];
const VIEW_LABEL: Record<View, string> = { split: 'Split', map: 'Map', camera: 'Camera' };
const NO_SENSOR_TIMEOUT_MS = 2000;
const MAP_UPDATE_MS = 200;
/** Layers are refreshed at least this often even without sensor events (aircraft dead reckoning, sun). */
const LAYER_MS = 100;
const POI_REFRESH_M = 1000;
/** Max heading change between the raycast input and the live heading for a Lock to be accepted. */
const LOCK_MAX_STALE_DEG = 1.5;
const LOCK_MAX_STALE_PITCH_DEG = 0.3;
const PENDING_LOCK_TIMEOUT_MS = 2000;
const SETTINGS_DEBOUNCE_MS = 150;
const GROUND_RECHECK_M = 20;
/** Recompute the horizon only after moving this far (m). */
const HORIZON_MOVE_M = 500;

/** Manual distance slider: 0..1000 maps logarithmically to 10 m..50 km. */
const sliderToDist = (v: number): number => 10 * 5000 ** (v / 1000);

interface Pose {
  heading: number;
  pitch: number;
  roll: number;
  headingUnreliable: boolean;
}

const ZERO_POSE: Pose & { lat: number; lon: number; eyeElev: number } = { lat: 0, lon: 0, eyeElev: 0, heading: 0, pitch: 0, roll: 0, headingUnreliable: false };

export function mountApp(root: HTMLElement): void {
  const settings: Settings = loadSettings();
  let locks: LockedPin[] = loadLocks();
  const orientation = new OrientationSensor();
  const geo = new GeoSensor();
  const terrain = new Terrain(undefined, { maxBytes: 24 * 1024 * 1024 }); // ~192 tiles
  const buildings = new BuildingStore();

  const debugQuery = new URLSearchParams(location.search).get('debug') === '1';
  let debug = debugQuery;
  let view: View = 'split';
  let mode: 'auto' | 'manual' = 'auto';
  let manualDist = 1000;
  let autoResult: TargetEstimate | null = null;
  let poiTarget: Poi | null = null;
  let pendingLock = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let mapDirty = true;
  let hfov = settings.fov;
  let prevShowPois = settings.showPois;
  const heightTracker = new HeightTracker(undefined, () => updateAutoHeight());
  /** Last auto eye height (m) adopted (>2 m hysteresis); null = ground/unknown, fall back to settings.eyeHeight. */
  let autoHeight: number | null = null;
  let heightToasted = false;
  let prevEyeHeight = effectiveEyeHeight();
  let settingsTimer: ReturnType<typeof setTimeout> | undefined;
  let pos: Position | null = null;
  let map: PointMap | null = null;
  let declAt: LatLon | null = null;
  let dirty = true;
  let lastMapUpdate = 0;
  let lastLayer = 0;
  let started = false;
  let stream: MediaStream | null = null;
  let camW = 0;
  let camH = 0;
  let groundElev: number | null = null;
  let groundAt: LatLon | null = null;
  let groundBusy = false;
  let sharedFly: LatLon | null = null;

  function setPending(on: boolean): void {
    pendingLock = on;
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = undefined;
    if (on) {
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        if (!pendingLock) return;
        pendingLock = false;
        toast("Couldn't get a steady fix", 'warn');
      }, PENDING_LOCK_TIMEOUT_MS);
    }
  }

  const orientationSettings = () => ({ useDeclination: settings.useDeclination, headingOffset: settings.headingOffset });

  // ---- core services ----
  const estimator = new TargetEstimator(
    { terrain, buildings, onWarning: (m) => toast(m, 'warn') },
    (r) => {
      autoResult = r;
      dirty = true;
      mapDirty = true;
      if (pendingLock) {
        if (r.method === 'none') {
          setPending(false);
          toast("Couldn't get a steady fix", 'warn');
        } else lock();
      }
    },
    (e) => {
      autoResult = null; // never show or lock a stale target after a failed lookup
      setPending(false);
      dirty = true;
      mapDirty = true;
      toast(`Elevation lookup failed: ${e.message}`, 'error');
    },
  );

  const hud = new Hud();
  hud.fov = hfov;
  orientation.settings = orientationSettings();

  // ---- DOM ----
  const video = el('video', { class: 'camera', playsinline: true, muted: true, autoplay: true, 'data-testid': 'camera', 'aria-label': 'Live camera view' });
  video.muted = true;
  const updateFov = (): void => {
    hfov = effectiveHfov(settings.fov, video.videoWidth, video.videoHeight, camW, camH);
    hud.fov = hfov;
    dirty = true;
  };
  video.addEventListener('loadedmetadata', updateFov);
  video.addEventListener('resize', updateFov);
  const cameraPane = el('div', { class: 'pane pane-camera', role: 'region', 'aria-label': 'Camera view' }, video);
  // Layer stack over the video (lowest first): sky, skyline overlay, AR POIs, aircraft, HUD.
  const sky = createSkyLayer(cameraPane);
  const skyline = createHorizonOverlay(cameraPane);
  skyline.setVisible(false);
  const ar = createArLayer(cameraPane, { filter: (p) => !hidden.has(p.id) });
  const airLayer = createAircraftLayer(cameraPane);
  cameraPane.append(hud.root);
  createCaptureButton(hud.fab, {
    onCapture: () => capture(),
  });

  // "What is that?" (AI identify): left of the shutter, only while enabled in settings.
  const idWrap = el('div', { class: 'id-wrap hidden', 'data-testid': 'identify-wrap' });
  hud.fab.prepend(idWrap);
  let identifyCtl: AbortController | null = null;
  const identifyCard = createIdentifyCard(document.body, {
    getPois: () => pois,
    onSetTarget: (p: CandidatePoi) => {
      const poi = pois.find((x) => x.name === p.name && x.lat === p.lat && x.lon === p.lon) ?? pois.find((x) => x.name === p.name);
      if (poi) selectPoi(poi);
    },
    onClose: () => identifyCtl?.abort(),
  });
  const identifyBtn = createIdentifyButton(idWrap, { onPress: () => void runIdentify() });
  identifyBtn.el.dataset.testid = 'identify-button';
  identifyCard.el.dataset.testid = 'identify-card';
  async function runIdentify(): Promise<void> {
    identifyCtl?.abort();
    const ctl = (identifyCtl = new AbortController());
    identifyCard.showLoading();
    identifyBtn.setBusy(true);
    try {
      if (!pos) throw new IdentifyError('capture', 'Waiting for a GPS fix');
      const o = orientation.state;
      const cp = correctedPose(o);
      const t = currentTarget();
      const context = buildContext({
        user: { lat: pos.lat, lon: pos.lon },
        heading: cp?.heading ?? o.heading,
        pitch: cp?.pitch ?? o.pitch,
        target: t && t.method !== 'none'
          ? { lat: t.lat, lon: t.lon, distanceM: t.distance, ...(t.method !== 'manual' ? { elevationM: t.elevation } : {}), method: t.method }
          : null,
        pois,
      });
      const result = await identifyTarget({
        proxyUrl: settings.aircraftProxy,
        provider: settings.identifyProvider,
        geminiKey: settings.identifyProvider === 'gemini-key' ? getGeminiKey() : null,
        geminiModel: settings.geminiModel,
        video,
        pane: { width: cameraPane.clientWidth, height: cameraPane.clientHeight },
        context,
        signal: ctl.signal,
      });
      if (ctl.signal.aborted) return;
      identifyCard.showResult(result);
    } catch (e) {
      if (ctl.signal.aborted || (e instanceof IdentifyError && e.kind === 'aborted')) return;
      identifyCard.showError(e);
      if (e instanceof IdentifyError && e.kind === 'no-proxy') toast(errorMessage(e), 'warn');
    } finally {
      if (identifyCtl === ctl) {
        identifyBtn.setBusy(false);
        identifyCtl = null;
      }
    }
  }

  const navCard = el('div', { class: 'nav-card hidden', 'data-testid': 'nav-card' });
  const measureWrap = el('div', { class: 'measure-wrap hidden', 'data-testid': 'measure-wrap' });
  cameraPane.append(navCard, measureWrap);

  const mapEl = el('div', { class: 'map', 'data-testid': 'map', role: 'region', 'aria-label': 'Map' });
  const recenter = el('button', { class: 'btn recenter hidden', 'data-testid': 'recenter', 'aria-label': 'Recenter map on my position', onclick: () => map?.recenter() }, el('span', { 'aria-hidden': 'true' }, '⌖'), ' Recenter');
  const airAttrib = el('div', { class: 'air-attrib hidden', 'data-testid': 'air-attrib' }, 'Aircraft data: ', el('a', { href: 'https://adsb.lol', target: '_blank', rel: 'noopener noreferrer' }, 'adsb.lol (ODbL)'), ' / adsb.fi');
  const mapPane = el('div', { class: 'pane pane-map' }, mapEl, recenter, airAttrib);

  const tool = (icon: string, label: HTMLElement | string): Node[] => [el('span', { class: 'tool-icon', 'aria-hidden': 'true' }, icon), typeof label === 'string' ? el('span', { class: 'tool-label' }, label) : label];
  const lockBtn = el('button', { class: 'btn tool', 'data-testid': 'lock-button', 'aria-label': 'Save pin', onclick: () => lock() }, ...tool('📍', 'Save pin'));
  const modeBtn = el('button', { class: 'btn small', 'data-testid': 'mode-toggle', 'aria-label': 'Distance mode: Auto', onclick: toggleMode }, 'Auto');
  const locksBtn = el('button', { class: 'btn tool', 'data-testid': 'locks-button', 'aria-haspopup': 'dialog', 'aria-label': `Pins, ${locks.length} saved`, onclick: () => locksSheet.show() }, ...tool('📌', el('span', { class: 'tool-label' }, 'Pins ', el('span', { class: 'badge', 'data-testid': 'locks-count', text: String(locks.length) }))));
  const viewLabel = el('span', { class: 'tool-label', text: VIEW_LABEL.split });
  const viewBtn = el('button', { class: 'btn tool', 'data-testid': 'view-toggle', 'aria-label': `View: ${VIEW_LABEL.split}`, onclick: cycleView }, ...tool('◧', viewLabel));
  const moreBtn = el('button', { class: 'btn tool', 'data-testid': 'more-button', 'aria-label': 'More tools', 'aria-haspopup': 'dialog', onclick: () => moreSheet.show() }, ...tool('⋯', 'More'));

  const manualOut = el('output', { 'data-testid': 'manual-out', text: formatDistance(manualDist) });
  const manualInput = el('input', { type: 'range', min: 0, max: 1000, step: 1, value: Math.round((1000 * Math.log(manualDist / 10)) / Math.log(5000)), 'data-testid': 'manual-slider' });
  manualInput.addEventListener('input', () => {
    manualDist = sliderToDist(parseFloat(manualInput.value));
    manualOut.textContent = formatDistance(manualDist);
    dirty = true;
  });
  const manualRow = el('label', { class: 'row manual hidden' }, el('span', {}, 'Distance'), manualInput, manualOut);
  hud.manualSlot.append(manualRow);
  hud.detailsExtra.append(el('div', { class: 'row' }, el('span', {}, 'Distance mode'), modeBtn));

  const debugUi = buildDebugPanel((heading, pitch) => {
    orientation.setManual({ heading, pitch }); // only when the user moves a slider
    dirty = true;
  });
  const debugPanel = debugUi.root;
  debugPanel.classList.add('hidden');

  const toolbar = el('div', { class: 'toolbar', role: 'group', 'aria-label': 'Main controls' }, el('div', { class: 'toolbar-row' }, lockBtn, locksBtn, viewBtn, moreBtn), debugPanel);

  const rotateOverlay = el('div', { class: 'rotate-overlay hidden', 'data-testid': 'rotate-overlay', role: 'alert' }, el('div', {}, el('div', { class: 'rotate-icon', 'aria-hidden': 'true' }, '⟳'), el('p', {}, 'Rotate your phone to portrait. Point works upright only.')));

  // ---- sheets ----
  const settingsSheet = new SettingsSheet(
    settings,
    () => orientation.getDeclination(),
    (s) => {
      Object.assign(settings, s);
      scheduleApplySettings();
    },
    { getSunPose, getAutoHeight: () => heightTracker.estimate(groundElev) },
  );
  const locksSheet = new LocksSheet(() => locks, {
    onDelete(id) {
      locks = locks.filter((l) => l.id !== id);
      if (navPin?.id === id) stopNav();
      persistLocks();
      locksSheet.render();
    },
    onShow(l) {
      view = view === 'camera' ? 'split' : view;
      applyView();
      map?.flyTo(l);
    },
    onNavigate: startNav,
    onShare(l) {
      void shareTarget({ kind: 'point', lat: l.lat, lon: l.lon, name: l.name }).then((r) => {
        if (r.method === 'clipboard' && r.ok) toast('Link copied to clipboard');
        else if (r.method === 'none') toast(`Share link: ${r.url}`, 'info', 10000);
      });
    },
    onExport(kind) {
      const pins = locks.map((l) => (l.method === 'shared' ? { ...l, distance: undefined, bearing: undefined } : l));
      if (kind === 'geojson') download('point-pins.geojson', 'application/geo+json', JSON.stringify(pinsToGeoJSON(pins), null, 2));
      else download('point-pins.kml', 'application/vnd.google-earth.kml+xml', pinsToKML(pins));
    },
    onClear() {
      locks = [];
      stopNav();
      persistLocks();
      locksSheet.render();
    },
  });
  const gallery = getGallery();
  const gallerySheet = createGallerySheet(document.body, {
    gallery,
    onToast: (m) => toast(m),
    onShowOnMap(meta) {
      if (!meta.target) return;
      gallerySheet.close();
      if (view === 'camera') {
        view = 'split';
        applyView();
      }
      map?.showShotMarker({ lat: meta.target.lat, lon: meta.target.lon });
    },
  });
  const horizonSheet = new HorizonSheet({
    load: (onProgress) => ensureHorizon(onProgress),
    getView: () => ({ heading: correctedPose(orientation.state)?.heading ?? orientation.state.heading ?? 0, pois }),
    onClose() {
      if (!settings.showSkyline) horizonJob?.ctl.abort();
    },
  });
  const moreSheet = new MoreSheet({
    settings: () => settingsSheet.show(),
    tri: () => openTri(),
    measure: () => toggleMeasure(),
    gallery: () => void gallerySheet.open(),
    horizon: () => horizonSheet.show(),
  });

  // ---- feature panels ----
  const tri = createTriangulatePanel(root, {
    getPose: () => {
      const cp = correctedPose(orientation.state);
      return pos && cp ? { lat: pos.lat, lon: pos.lon, accuracy: pos.accuracy, heading: cp.heading, pitch: cp.pitch, headingSigmaDeg: orientation.state.accuracyDeg } : null;
    },
    onSavePin(p) {
      locks.push({
        id: newId(),
        ts: Date.now(),
        lat: p.lat,
        lon: p.lon,
        elevation: null,
        distance: p.distance,
        bearing: p.bearing,
        method: 'triangulate',
        name: `Triangulated ±${Math.round(p.errorM)} m`,
      });
      persistLocks();
      tri.close();
      toast(`Saved triangulated pin at ${formatDistance(p.distance)}`);
    },
    onShowOnMap(fc) {
      if (view === 'camera') {
        view = 'split';
        applyView();
      }
      map?.showTri(fc as unknown as GeoJSON.FeatureCollection);
      tri.close();
    },
  });
  let triPhase = tri.session.getSnapshot().phase;
  tri.session.subscribe((s) => {
    if (s.phase === triPhase) return;
    triPhase = s.phase;
    if (s.phase !== 'result') map?.clearTri();
  });

  const heightPanel = createHeightPanel(measureWrap, {
    getPose: () => ({ pitch: correctedPose(orientation.state)?.pitch ?? 0 }),
    getDistance: () => {
      const t = currentTarget();
      return t && t.method !== 'none' ? t.distance : null;
    },
  });
  measureWrap.prepend(el('button', { class: 'btn measure-close', 'aria-label': 'Close measure', 'data-testid': 'measure-close', onclick: () => toggleMeasure(false) }, '✕'));
  void heightPanel;

  let navPin: LockedPin | null = null;
  let navArrow: NavArrow | null = null;

  // POI lock/clear buttons live in the HUD readout.
  hud.actions.append(
    el('button', { class: 'btn small primary', 'data-testid': 'poi-lock', onclick: () => lock() }, el('span', { 'aria-hidden': 'true' }, '📍'), ' Save as pin'),
    el('button', { class: 'btn small', 'data-testid': 'poi-clear', onclick: () => clearPoi() }, el('span', { 'aria-hidden': 'true' }, '✕'), ' Clear'),
  );

  const main = el('main', { class: 'main view-split hidden', 'data-testid': 'main' }, cameraPane, toolbar, mapPane);
  const start = buildStartScreen(() => void onStart());
  root.append(start, main, settingsSheet.root, locksSheet.root, moreSheet.root, horizonSheet.root, rotateOverlay);

  // ---- POIs ----
  const poiService = createPoiService({ elevationAt: (la, lo) => terrain.getElevation(la, lo, 12) });
  let pois: Poi[] = [];
  const hidden = new Set<string>();
  let poiAt: LatLon | null = null;
  let poiBusy = false;
  let poiNextTry = 0;
  function selectPoi(poi: Poi): void {
    poiTarget = poi;
    setPending(false);
    toast(`Target: ${poi.name}`);
    dirty = true;
  }
  ar.setOnSelect(selectPoi);

  async function refreshPois(force = false): Promise<void> {
    if (!settings.showPois || !pos || poiBusy || Date.now() < poiNextTry) return;
    if (!force && poiAt && haversine(poiAt, pos) < POI_REFRESH_M) return;
    poiBusy = true;
    const at = { lat: pos.lat, lon: pos.lon };
    try {
      const list = await poiService.getPois(at.lat, at.lon);
      if (list.length === 0) poiNextTry = Date.now() + 35_000; // rate limited / offline: retry later
      else {
        poiAt = at;
        pois = list;
        await computeVisibility();
      }
      dirty = true;
    } catch {
      poiNextTry = Date.now() + 35_000;
    } finally {
      poiBusy = false;
    }
  }

  async function computeVisibility(): Promise<void> {
    if (!pos) return;
    const here = { lat: pos.lat, lon: pos.lon };
    let ground: number;
    try {
      ground = await terrain.getElevation(here.lat, here.lon, 12);
    } catch {
      return; // no elevation: leave visibility as is (POIs stay visible)
    }
    if (groundElev === null) {
      groundElev = ground;
      groundAt = here;
    }
    const eye = { ...here, elev: ground + effectiveEyeHeight() };
    const cands = pois.filter((p) => p.elev !== undefined).map((p) => ({
      id: p.id,
      lat: p.lat,
      lon: p.lon,
      elev: (p.elev as number) + (p.heightAboveGround ?? 0),
      priority: poiPriority(p.kind, haversine(here, p), p.elev),
    }));
    const res = await checkVisibility(eye, cands, (la, lo) => terrain.sample(la, lo, 12));
    hidden.clear();
    for (const [id, r] of res) if (!r.visible) hidden.add(id);
    pois = [...pois]; // new identity: the AR layer skips re-rendering when pose and POI list are unchanged
    dirty = true;
  }

  // ---- horizon ----
  // Separate terrain cache: a 60 km skyline touches far more tiles than the 64-tile raycast LRU holds.
  let horizonTerrain: Terrain | null = null;
  let horizon: HorizonProfile | null = null;
  let horizonJob: { ctl: AbortController; at: LatLon; promise: Promise<HorizonProfile | null> } | null = null;
  const horizonListeners = new Set<(f: number) => void>();

  /** Lazily computes the skyline (cached; recomputed after moving > 500 m). Never called on startup. */
  function ensureHorizon(onProgress?: (f: number) => void): Promise<HorizonProfile | null> {
    const here = pos ? { lat: pos.lat, lon: pos.lon } : null;
    if (!here) return Promise.resolve(null);
    if (horizon && haversine({ lat: horizon.lat, lon: horizon.lon }, here) <= HORIZON_MOVE_M) return Promise.resolve(horizon);
    if (onProgress) horizonListeners.add(onProgress);
    if (horizonJob && !horizonJob.ctl.signal.aborted && haversine(horizonJob.at, here) <= HORIZON_MOVE_M) {
      const job = horizonJob.promise;
      return job.finally(() => onProgress && horizonListeners.delete(onProgress));
    }
    horizonJob?.ctl.abort();
    const ctl = new AbortController();
    const t = (horizonTerrain ??= new Terrain(undefined, { maxBytes: 20 * 1024 * 1024 }));
    const promise = (async () => {
      const ground = groundElev !== null && groundAt && haversine(groundAt, here) < 25 ? groundElev : await t.getElevation(here.lat, here.lon, 12);
      const h = await computeHorizon({
        lat: here.lat,
        lon: here.lon,
        eyeElev: ground + effectiveEyeHeight(),
        terrain: t,
        signal: ctl.signal,
        onProgress: (f) => horizonListeners.forEach((fn) => fn(f)),
      });
      horizon = h;
      dirty = true;
      return h;
    })();
    const job = { ctl, at: here, promise };
    horizonJob = job;
    void promise
      .catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === 'AbortError') && settings.showSkyline) toast("Couldn't compute skyline", 'warn');
      })
      .finally(() => {
        if (horizonJob === job) horizonJob = null;
        if (onProgress) horizonListeners.delete(onProgress);
      });
    return promise;
  }

  // ---- aircraft ----
  let airCtl: AircraftController | null = null;
  let airProxy = '';
  let airMap: AircraftMapLayer | null = null;
  let airErrorShown = false;

  function applyAircraft(): void {
    const on = settings.showAircraft;
    airAttrib.classList.toggle('hidden', !on);
    if (on) {
      if (airCtl && airProxy !== settings.aircraftProxy) {
        airCtl.stop();
        airCtl = null;
      }
      if (!airCtl) {
        airProxy = settings.aircraftProxy;
        airErrorShown = false;
        airCtl = createAircraftController({
          getObserver: () => (pos ? { lat: pos.lat, lon: pos.lon, eyeElev: eyeElev() } : null),
          providers: airProxy ? [proxyProvider(airProxy), ...DEFAULT_PROVIDERS] : DEFAULT_PROVIDERS,
        });
        airCtl.onUpdate((u) => {
          airErrorShown = false;
          airLayer.setData(u.aircraft);
          airMap?.update(u.aircraft);
          dirty = true;
        });
        airCtl.onError((e) => {
          if (airErrorShown) return;
          airErrorShown = true;
          if (e instanceof TypeError || (e instanceof Error && /fetch|network|cors/i.test(e.message))) {
            toast(`Aircraft data unavailable from browser (CORS).${airProxy ? '' : ' Aircraft needs a proxy: see proxy/README.md'}`, 'warn', 8000);
          } else toast(`Aircraft data unavailable: ${e instanceof Error ? e.message : String(e)}`, 'warn');
        });
      }
      airCtl.start();
    } else {
      airCtl?.stop();
      airLayer.setData([]);
      airLayer.select(null);
      airMap?.update([]);
    }
    airMap?.setVisible(on);
  }
  airLayer.setOnSelect(() => (dirty = true));

  // ---- actions ----
  function scheduleApplySettings(): void {
    if (settingsTimer) clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => {
      settingsTimer = undefined;
      applySettings();
    }, SETTINGS_DEBOUNCE_MS);
  }
  function applySettings(): void {
    orientation.settings = orientationSettings();
    updateFov();
    saveSettings(settings);
    estimator.invalidate();
    sky.setVisible(settings.showSky);
    skyline.setVisible(settings.showSkyline);
    idWrap.classList.toggle('hidden', !settings.aiIdentify);
    if (!settings.aiIdentify) {
      identifyCtl?.abort();
      identifyCard.hide();
    }
    if (settings.showSkyline) void ensureHorizon().catch(() => undefined);
    else if (horizonSheet.root.classList.contains('hidden')) horizonJob?.ctl.abort();
    const poiChanged = settings.showPois !== prevShowPois || effectiveEyeHeight() !== prevEyeHeight;
    prevShowPois = settings.showPois;
    prevEyeHeight = effectiveEyeHeight();
    if (!settings.showPois) ar.update(lastPose ?? ZERO_POSE, { hfovDeg: hfov, width: camW, height: camH }, []);
    else if (poiChanged) void refreshPois(true);
    applyAircraft();
    dirty = true;
  }
  let lastPose: (Pose & { lat: number; lon: number; eyeElev: number }) | null = null;

  function applyView(): void {
    main.classList.remove(...VIEWS.map((v) => `view-${v}`));
    main.classList.add(`view-${view}`);
    viewLabel.textContent = VIEW_LABEL[view];
    viewBtn.setAttribute('aria-label', `View: ${VIEW_LABEL[view]}`);
    requestAnimationFrame(() => map?.resize());
    setTimeout(() => map?.resize(), 250);
  }
  function cycleView(): void {
    view = VIEWS[(VIEWS.indexOf(view) + 1) % VIEWS.length];
    applyView();
  }
  function toggleMode(): void {
    poiTarget = null;
    setPending(false);
    mode = mode === 'auto' ? 'manual' : 'auto';
    modeBtn.textContent = mode === 'auto' ? 'Auto' : 'Manual';
    modeBtn.setAttribute('aria-label', `Distance mode: ${modeBtn.textContent}`);
    manualRow.classList.toggle('hidden', mode === 'auto');
    dirty = true;
  }
  function clearPoi(): void {
    poiTarget = null;
    dirty = true;
  }
  function toggleMeasure(on = measureWrap.classList.contains('hidden')): void {
    measureWrap.classList.toggle('hidden', !on);
    if (on && view === 'map') {
      view = 'split';
      applyView();
    }
  }
  /** "Show on map": frame you and the current target on the map (leaving camera-only view if needed). */
  function showTargetOnMap(): void {
    const t = currentTarget();
    if (!t || t.method === 'none' || !pos) return;
    if (view === 'camera') {
      view = 'split';
      applyView();
    }
    map?.fitTo([{ lat: pos.lat, lon: pos.lon }, { lat: t.lat, lon: t.lon }]);
  }
  hud.onShowMap = showTargetOnMap;
  function openTri(): void {
    if (view === 'map') {
      view = 'split';
      applyView();
    }
    if (tri.session.getSnapshot().phase === 'idle') {
      const t = currentTarget();
      const d = t && t.method !== 'none' ? t.distance : 0;
      tri.session.start(d >= 100 ? { expectedDistance: Math.min(d, 50_000) } : undefined);
    }
    tri.open();
  }
  function startNav(l: LockedPin): void {
    navPin = l;
    navArrow?.destroy();
    navCard.replaceChildren();
    navArrow = createNavArrow(navCard);
    navCard.append(el('span', { class: 'fine nav-name', 'data-testid': 'nav-name' }, l.name ?? 'Pin'), el('button', { class: 'btn small', 'aria-label': 'Stop navigation', 'data-testid': 'nav-stop', onclick: stopNav }, '✕'));
    navCard.classList.remove('hidden');
    if (pos && lastPose) navArrow.update(navInfo(pos, lastPose.heading, l)); // no empty first paint
    if (view === 'map') {
      view = 'split';
      applyView();
    }
    dirty = true;
  }
  function stopNav(): void {
    navPin = null;
    navArrow?.destroy();
    navArrow = null;
    navCard.replaceChildren();
    navCard.classList.add('hidden');
  }
  function persistLocks(): void {
    const ok = saveLocks(locks) as unknown;
    if (ok === false) toast("Couldn't save pin — storage full", 'error');
    locksBtn.querySelector('.badge')!.textContent = String(locks.length);
    locksBtn.setAttribute('aria-label', `Pins, ${locks.length} saved`);
    map?.setLocks(locks);
  }
  function newId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }
  function download(name: string, mime: string, text: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  /** Shutter: snapshot of video + sky + currently rendered labels, geotagged, stored in the gallery. */
  async function capture(): Promise<void> {
    const o = orientation.state;
    const cp = correctedPose(o);
    if (!pos) {
      toast('Waiting for a GPS fix', 'warn');
      return;
    }
    const paneRect = cameraPane.getBoundingClientRect();
    const labels: CaptureLabel[] = [];
    const place = (node: Element, text: string, sub: string | undefined, kind: CaptureLabel['kind']): void => {
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.right < paneRect.left || r.left > paneRect.right || r.bottom < paneRect.top || r.top > paneRect.bottom) return;
      labels.push({ x: r.left - paneRect.left, y: r.top - paneRect.top, text, sub, kind });
    };
    // One-off DOM read at capture time only.
    for (const pill of cameraPane.querySelectorAll('.pt-ar-pill')) {
      if ((pill.closest('.pt-ar-item') as HTMLElement | null)?.style.display === 'none') continue;
      place(pill, pill.firstChild?.textContent ?? '', pill.querySelector('small')?.textContent ?? undefined, 'poi');
    }
    for (const lab of cameraPane.querySelectorAll('.pt-air-label')) {
      if ((lab as HTMLElement).style.display === 'none') continue;
      place(lab, lab.querySelector('.pt-air-cs')?.textContent?.trim() ?? '', lab.querySelector('.pt-air-sub')?.textContent ?? undefined, 'aircraft');
    }
    const t = currentTarget();
    const u = t?.uncertainty;
    const shot = await takeCapture({
      video,
      width: Math.round(paneRect.width),
      height: Math.round(paneRect.height),
      layers: { skyCanvas: settings.showSky ? cameraPane.querySelector<HTMLCanvasElement>('.pt-sky-canvas') : null, labels },
      info: {
        me: { lat: pos.lat, lon: pos.lon, ...(pos.altitude !== null && pos.altitude !== undefined ? { altM: pos.altitude } : {}) },
        ...(t && t.method !== 'none'
          ? {
              target: {
                lat: t.lat,
                lon: t.lon,
                distanceM: t.distance,
                ...(u ? { nearM: u.nearDist, farM: u.farOpen ? undefined : u.farDist } : {}),
                method: t.method,
                ...(t.method !== 'manual' ? { elevationM: t.elevation } : {}),
              },
            }
          : {}),
        heading: cp?.heading ?? o.heading ?? NaN,
        pitch: cp?.pitch ?? o.pitch ?? NaN,
        headingUnreliable: !cp || cp.headingUnreliable || o.needsCalibration || o.accuracyDeg > 30,
        time: Date.now(),
      },
    }, gallery).catch((e: unknown) => {
      toast(`Capture failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
      return null;
    });
    if (shot) toast('Saved to gallery');
  }

  function lock(): void {
    const t = currentTarget();
    const o = orientation.state;
    const cp = correctedPose(o);
    const isPoi = t?.method === 'poi';
    if (!t || t.method === 'none' || !pos || (!isPoi && !cp)) {
      setPending(false);
      toast('Nothing to lock: aim at the ground, a building or a hill', 'warn');
      return;
    }
    let bearing: number;
    if (t.method === 'poi') bearing = bearingTo(pos, t);
    else {
      const input = (t as TargetEstimate & { input?: { bearing: number; pitch: number; lat: number; lon: number } }).input;
      bearing = input ? input.bearing : cp!.heading;
      if (t.method === 'terrain' || t.method === 'building') {
        if (
          input &&
          (Math.abs(angleDiff(input.bearing, cp!.heading)) > LOCK_MAX_STALE_DEG ||
            Math.abs(input.pitch - cp!.pitch) > LOCK_MAX_STALE_PITCH_DEG ||
            haversine(input, pos) > Math.max(5, pos.accuracy))
        ) {
          // The cached result belongs to an older aim: wait for the next one.
          if (!pendingLock) toast('Hold steady…', 'info', 1500);
          setPending(true);
          dirty = true;
          return;
        }
      }
    }
    setPending(false);
    locks.push({
      id: newId(),
      ts: Date.now(),
      lat: t.lat,
      lon: t.lon,
      elevation: t.method === 'manual' ? null : t.elevation,
      distance: t.distance,
      bearing,
      method: t.method,
      ...(t.method === 'poi' ? { name: t.name } : {}),
    });
    persistLocks();
    toast(`Locked pin at ${formatDistance(t.distance)}`);
  }
  function enableDebugPanel(): void {
    if (!debug) toast('No compass detected: debug controls enabled', 'warn');
    debug = true;
    debugPanel.classList.remove('hidden');
    dirty = true;
  }

  /** Corrected pose: heading offset + declination are already in OrientationSensor, pitch offset added here. */
  function correctedPose(o: OrientationState): Pose | null {
    if (o.heading === null || o.pitch === null) return null;
    const pitch = o.pitch + (o.source === 'manual' ? 0 : settings.pitchOffset);
    return { heading: o.heading, pitch, roll: o.roll ?? 0, headingUnreliable: Math.abs(pitch) > 80 };
  }

  /** RAW heading/pitch (without the user's calibration offsets) for sun calibration. */
  function getSunPose(): UiPose {
    const o = orientation.state;
    if (!pos || o.heading === null || o.pitch === null) return { heading: NaN, pitch: NaN, roll: 0, headingUnreliable: false, lat: 0, lon: 0 };
    const manual = o.source === 'manual';
    return {
      heading: manual ? o.heading : o.heading - settings.headingOffset,
      pitch: o.pitch,
      roll: o.roll ?? 0,
      headingUnreliable: Math.abs(o.pitch) > 80,
      lat: pos.lat,
      lon: pos.lon,
    };
  }

  const eyeElev = (): number => (groundElev ?? pos?.altitude ?? 0) + effectiveEyeHeight();

  /** Single source of the observer's eye height above ground (m): GPS-derived when auto, else the manual setting. */
  function effectiveEyeHeight(): number {
    return settings.eyeHeightMode !== 'manual' && autoHeight !== null ? autoHeight : settings.eyeHeight;
  }

  /** Re-estimate height above ground from collected GPS altitude; adopt only meaningful (>2 m) changes. */
  function updateAutoHeight(): void {
    const est = heightTracker.estimate(groundElev);
    if (est.source !== 'gps' || est.confidence === 'none') return;
    const next = est.heightM > 3 ? est.heightM : null; // ~ground: use the user's standing eye height
    if ((next === null) === (autoHeight === null) && (next === null || Math.abs(next - autoHeight!) <= 2)) return;
    autoHeight = next;
    estimator.invalidate();
    dirty = true;
    if (settings.eyeHeightMode === 'manual') return;
    prevEyeHeight = effectiveEyeHeight();
    if (settings.showPois) void refreshPois(true);
    if (next !== null && next >= 6 && !heightToasted) {
      heightToasted = true;
      toast(`Looks like you're up high (~floor ${heightToFloor(next)}). Distances adjusted.`, 'info', 7000, { label: 'Fix', onClick: () => settingsSheet.show() });
    }
  }

  function updateGround(p: Position): void {
    if (groundBusy || (groundAt && haversine(groundAt, p) < 25)) return;
    groundBusy = true;
    const at = { lat: p.lat, lon: p.lon };
    terrain
      .getElevation(p.lat, p.lon, 12)
      .then((v) => {
        const changed = groundElev === null || Math.abs(v - groundElev) > GROUND_RECHECK_M;
        groundElev = v;
        groundAt = at;
        dirty = true;
        updateAutoHeight();
        if (changed && pois.length > 0) void computeVisibility();
      })
      .catch(() => undefined)
      .finally(() => (groundBusy = false));
  }

  /** Target for display: POI > manual distance (instant) > async raycast. */
  function currentTarget(): UiTarget | null {
    if (pos && poiTarget) {
      const t: PoiTarget = {
        method: 'poi',
        distance: haversine(pos, poiTarget),
        lat: poiTarget.lat,
        lon: poiTarget.lon,
        elevation: poiTarget.elev ?? 0,
        name: poiTarget.name,
        uncertainty: null,
      };
      return t;
    }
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
        input: { lat: pos.lat, lon: pos.lon, eyeHeight: effectiveEyeHeight(), bearing: o.heading, pitch: o.pitch ?? 0 },
      };
    }
    return autoResult;
  }

  // ---- share links ----
  function loadShare(): void {
    const d = decodeShare(location.hash);
    if (!d) return;
    let p: LatLon;
    let name: string;
    if (d.kind === 'point') {
      p = { lat: d.lat, lon: d.lon };
      name = d.name ?? 'Shared point';
    } else {
      p = destination({ lat: d.lat, lon: d.lon }, d.bearing, d.dist);
      name = 'Shared sighting';
    }
    const id = `shared-${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
    if (!locks.some((l) => l.id === id)) {
      locks.push({ id, ts: Date.now(), lat: p.lat, lon: p.lon, elevation: null, distance: 0, bearing: 0, method: 'shared', name });
      persistLocks();
    }
    history.replaceState(null, '', location.pathname + location.search);
    toast(`Shared point loaded: ${name}`);
    sharedFly = p;
    if (map) {
      map.flyTo(p);
      sharedFly = null;
    }
  }
  window.addEventListener('hashchange', loadShare);
  loadShare();

  // ---- lifecycle ----
  function checkOrientationOverlay(): void {
    const a = screen.orientation?.angle ?? 0;
    rotateOverlay.classList.toggle('hidden', !(a === 90 || a === 270));
  }
  screen.orientation?.addEventListener?.('change', checkOrientationOverlay);
  window.addEventListener('orientationchange', checkOrientationOverlay);
  checkOrientationOverlay();

  async function openCamera(): Promise<void> {
    try {
      stream = await startCamera(video);
    } catch (e) {
      toast((e as Error).message, 'error', 8000);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!started) return;
    if (document.hidden) {
      stream?.getTracks().forEach((t) => t.stop());
      geo.stop();
    } else {
      if (!geoDeniedShown) geo.start();
      if (!stream || stream.getTracks().every((t) => t.readyState === 'ended')) void openCamera();
      dirty = true;
    }
  });

  let geoDeniedShown = false;
  let motionDenied = false;
  function showMotionDenied(): void {
    motionDenied = true;
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const msg = ios
      ? 'Motion access was denied. To fix: quit Safari completely (swipe it away) and reopen, or Settings › Safari › Advanced › Website Data › remove this site.'
      : 'Motion access was denied in browser settings.';
    const b = el('div', { class: 'banner', role: 'alert', 'data-testid': 'motion-denied' },
      el('span', { class: 'banner-text' }, msg),
      el('button', { class: 'btn', 'data-testid': 'manual-controls', onclick: () => { enableDebugPanel(); b.remove(); } }, 'Use manual controls'),
      el('button', { class: 'banner-close', 'aria-label': 'Dismiss', onclick: () => b.remove() }, '✕'),
    );
    document.body.append(b);
  }

  function showMapUnavailable(): void {
    toast('Map unavailable on this device (WebGL)', 'warn', 5000);
    mapEl.replaceChildren(el('p', { class: 'map-unavailable', 'data-testid': 'map-unavailable', role: 'status' }, 'Map unavailable on this device (WebGL)'));
    recenter.classList.add('hidden');
    if (view === 'split' || view === 'map') {
      view = 'camera';
      applyView();
    }
  }

  async function onStart(): Promise<void> {
    if (started) return; // double-tap guard
    started = true;
    start.querySelector('button')?.setAttribute('disabled', '');
    // Permission request must run inside the click handler's gesture, before any other await.
    const perm = await orientation.requestPermission();
    if (perm === 'denied' && !debug) showMotionDenied();
    if (perm === 'unsupported' && !debug) toast('Device orientation is not supported here', 'warn');
    orientation.start();
    geo.start();

    start.classList.add('hidden');
    main.classList.remove('hidden');
    document.body.classList.add('running');
    // Calibration is the first thing after Start; the toolbar tour follows it. `?nocal=1` skips both (e2e).
    if (new URLSearchParams(location.search).get('nocal') === '1') {
      showFirstRunHint(document.body, { lock: lockBtn, mode: hud.showMapBtn, more: moreBtn });
    } else {
      void showCalibration(orientation).then(() => showFirstRunHint(document.body, { lock: lockBtn, mode: hud.showMapBtn, more: moreBtn }));
      startCalibrationWatch(orientation);
    }
    try {
      const m = new PointMap(mapEl);
      map = m;
      m.setLocks(locks);
      m.onFollow((f) => recenter.classList.toggle('hidden', f));
      m.onClick((p) => {
        if (debug) {
          geo.setManual(p.lat, p.lon);
          toast('Debug position set');
        }
      });
      m.whenLoaded(() => {
        airMap = addAircraftLayer(m.map, (id) => {
          if (view === 'map') {
            view = 'split';
            applyView();
          }
          airLayer.select(id);
        });
        airMap.setVisible(settings.showAircraft);
        if (airCtl) airMap.update(airCtl.getAircraft());
      });
      if (sharedFly) {
        m.flyTo(sharedFly);
        sharedFly = null;
      }
    } catch {
      map = null; // no WebGL: camera-only
      showMapUnavailable();
    }
    if (debugQuery) {
      debugPanel.classList.remove('hidden');
      orientation.setManual({ heading: 0, pitch: 0 }); // explicit debug mode: sliders drive the pose
    }

    geo.onPosition((p) => {
      pos = p;
      debugUi.setPos(p.lat, p.lon);
      if (!declAt || haversine(declAt, p) > 5000) {
        declAt = { lat: p.lat, lon: p.lon };
        orientation.setLocation(p.lat, p.lon);
      }
      heightTracker.add(p.lat, p.lon, p.altitude, p.altitudeAccuracy ?? null);
      updateAutoHeight();
      updateGround(p);
      void refreshPois();
      dirty = true;
    });
    let gpsWaitToasted = false;
    geo.onError((e) => {
      if (e.code === e.PERMISSION_DENIED) {
        if (!geoDeniedShown) {
          geoDeniedShown = true;
          toast('Location permission denied: Point cannot work without GPS', 'error', 8000);
        }
        return;
      }
      if (e.code === e.TIMEOUT) {
        if (pos || gpsWaitToasted) return;
        gpsWaitToasted = true;
        toast('Still looking for GPS…', 'warn');
        return;
      }
      toast(`Location error: ${e.message}`, 'error', 8000);
    });
    orientation.subscribe(() => (dirty = true));
    setInterval(() => void refreshPois(), 20_000);

    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      camW = r.width;
      camH = r.height;
      updateFov();
    });
    ro.observe(cameraPane);

    void openCamera();
    applySettings();
    setTimeout(() => {
      if (orientation.state.source === 'none' && !motionDenied) enableDebugPanel(); // panel only: sliders set the pose when used
    }, NO_SENSOR_TIMEOUT_MS);
    requestAnimationFrame(frame);
  }

  function updateLayers(cp: Pose | null, now: number): void {
    lastLayer = now;
    if (!pos) return;
    if (navPin && navArrow && cp) navArrow.update(navInfo(pos, cp.heading, navPin));
    if (!cp || camW < 2 || camH < 2) return;
    const cam = { hfovDeg: hfov, width: camW, height: camH };
    const e = eyeElev();
    const pose = { lat: pos.lat, lon: pos.lon, eyeElev: e, ...cp };
    lastPose = pose;
    if (settings.showSky) sky.update(pose, cam, new Date());
    if (settings.showSkyline) {
      if (!horizonJob && (!horizon || haversine({ lat: horizon.lat, lon: horizon.lon }, pos) > HORIZON_MOVE_M)) void ensureHorizon().catch(() => undefined);
      if (horizon) skyline.update({ heading: cp.heading, pitch: cp.pitch, roll: cp.roll }, cam, horizon);
    }
    ar.update(pose, cam, settings.showPois ? pois : []);
    if (settings.showAircraft) {
      airLayer.setObserver({ lat: pos.lat, lon: pos.lon, eyeElev: e });
      airLayer.update(cp, cam);
    }
  }

  function frame(now: number): void {
    requestAnimationFrame(frame);
    const due = now - lastLayer >= LAYER_MS;
    if (!dirty && !mapDirty && !due) return;
    const wasDirty = dirty;
    dirty = false;
    const o = orientation.state;
    const cp = correctedPose(o);
    if (due || wasDirty) updateLayers(cp, now);
    let t: UiTarget | null = null;
    if (wasDirty) {
      mapDirty = true;
      if (pos && cp) {
        estimator.update({
          lat: pos.lat,
          lon: pos.lon,
          eyeHeight: effectiveEyeHeight(),
          bearing: cp.heading,
          pitch: cp.pitch,
          accuracyDeg: o.accuracyDeg,
          useBuildings: settings.buildings,
        });
      }
      t = currentTarget();
      hud.pois = pois;
      hud.update(cp ? { ...o, pitch: cp.pitch } : o, t, pos !== null);
      hud.actions.classList.toggle('hidden', !poiTarget);
    }
    if (mapDirty && map && pos && now - lastMapUpdate >= MAP_UPDATE_MS) {
      lastMapUpdate = now;
      mapDirty = false;
      t = t ?? currentTarget();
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
    } else if (!map || !pos) mapDirty = false;
  }
}
