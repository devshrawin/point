import { BuildingStore, fetchBuildingAt, type Building } from '../geo/buildings';
import { TargetEstimator } from '../geo/estimator';
import { angleDiff, bearingTo, destination, haversine, type LatLon } from '../geo/math';
import type { TargetEstimate } from '../geo/raycast';
import { Terrain } from '../geo/terrain';
import {
  addAircraftLayer,
  createAircraftController,
  createAircraftLayer,
  DEFAULT_PROVIDERS,
  HttpError,
  proxyProvider,
  type AircraftController,
  type AircraftMapLayer,
} from '../features/aircraft';
import { createGallerySheet, getGallery, takeCapture, type CaptureLabel } from '../features/capture';
import { computeHorizon, createHorizonOverlay, type HorizonProfile } from '../features/horizon';
import { awayFromSelf, checkVisibility, createArLayer, createPoiService, isNearSelf, NEAR_SELF_M, poiPriority, type Poi } from '../features/ar';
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
import { createCameraSupervisor, startCamera } from '../sensors/camera';
import { GeoSensor, type Position } from '../sensors/geo';
import { detectPlatform, floorToHeight, HeightTracker, heightToFloor } from '../sensors/height';
import { activeFloorSpot, forgetFloor, rememberFloor, rememberedFloor, setActiveFloorSpot } from '../state/floors';
import { showFloorPrompt, type FloorPrompt } from './floorPrompt';
import { OrientationSensor, type OrientationState } from '../sensors/orientation';
import { buildDebugPanel } from './debug';
import { effectiveHfov } from './fov';
import { el, formatDistance } from './dom';
import { directionWord, Hud, shortDistance, type Answer, type PoiTarget, type UiTarget } from './hud';
import { HorizonSheet, LocksSheet, SettingsSheet } from './sheets';
import { createMoreSheet, type HeightState, type MoreTarget } from './more';
import { I_CLOSE_DARK, I_DIRECTIONS, I_MAP, I_MORE, I_PINS, I_RECENTER, I_SAVE_PIN, I_SHUTTER, I_SPARKLE, svg } from './icons';
import { trapDialog, type DialogHandle } from './a11y';
import { buildStartScreen } from './start';
import { showFirstRunHint } from './hint';
import { GOOD_DEG, OK_DEG, showCalibration, startCalibrationWatch } from './calibrate';
import { toast } from './toast';
import { IdentifyError, getGeminiKey, buildContext, identifyTarget, createIdentifyButton, createIdentifyCard, errorMessage, type CandidatePoi } from '../features/identify';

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
/** Map card grow / shrink animation (ms); matches the CSS transition. */
const MAP_ANIM_MS = 560;
/** A tapped place stays the target until the aim is more than max(hfov/2, this) away from it (deg). */
const POI_LEAVE_MIN_DEG = 10;
/** Ask "What floor are you on?" this long after the first fix when GPS cannot tell (`?floorask=ms` overrides). */
const FLOOR_ASK_MS = 20_000;
/** A building with at least this many storeys makes "on the ground" from GPS suspicious. */
const TALL_BUILDING_LEVELS = 4;
/** A floor set at one spot stops applying once the (smoothed) position is this far away, plus its accuracy (m). */
const FLOOR_SPOT_LEAVE_M = 80;
/** A fix with a larger radius than this is "coarse" (cell / IP location). */
const COARSE_FIX_M = 150;
const COARSE_WAIT_MS = 15_000;
/** Fixes worse than this never feed ground elevation / the height tracker. */
const COARSE_MAX_M = 500;
/** Look up the building the user is in again after moving this far (m) / at most this often (ms). */
const HOME_BUILDING_MOVE_M = 40;
const HOME_BUILDING_MIN_MS = 30_000;
const nf = new Intl.NumberFormat('en-US');
const isIos = (): boolean => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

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
  let mapOpen = false;
  let mapAnimTimer: ReturnType<typeof setTimeout> | undefined;
  let mapDialog: DialogHandle | null = null;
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
  let lastGoodEst: { est: ReturnType<HeightTracker['estimate']>; at: LatLon; ground: number | null } | null = null;
  let lastFixAt = 0;
  let groundAcc: number | null = null;
  let groundAt: LatLon | null = null;
  let groundBusy = false;
  let sharedFly: LatLon | null = null;
  /** Position low-passed against GPS jitter (for bearings to nearby places and "left this spot"). */
  let smoothPos: LatLon | null = null;
  /** The building footprint the user stands in (looked up once per spot); b null = none found. */
  let homeBuilding: { at: LatLon; b: Building | null } | null = null;
  let homeBusy = false;
  let homeLast = 0;
  let firstFixAt = 0;
  let floorAsked = false;
  let floorPrompt: FloorPrompt | null = null;
  const query = new URLSearchParams(location.search);
  const floorAskMs = Number(query.get('floorask') ?? NaN);
  // e2e (`nocal=1`) skips first-run UI; `floorask=ms` turns the floor question back on with a short delay.
  const floorAskDelay = Number.isFinite(floorAskMs) ? floorAskMs : query.get('nocal') === '1' ? Infinity : FLOOR_ASK_MS;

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
        dirty = true;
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
  // Faint place tags; the answer's own place is not repeated, and tags keep clear of the answer label.
  const ar = createArLayer(cameraPane, {
    filter: (p) => !hidden.has(p.id) && p.name !== hud.answer?.name && !isNearSelf(p, pos), // never tag where the user is
    obstacles: () => {
      const cx = camW / 2;
      const cy = camH / 2;
      return hud.answer ? [{ left: cx - 130, top: cy - 150, width: 260, height: 196 }] : [{ left: cx - 100, top: cy - 30, width: 200, height: 92 }];
    },
  });
  const airLayer = createAircraftLayer(cameraPane);
  cameraPane.append(hud.root);
  hud.onLabel = () => moreSheet.open();
  hud.onClear = () => clearPoi();
  hud.onAnswer = () => {
    refreshMapCard();
    ar.invalidate(); // the answer's own tag hides, and tags move off the label
    dirty = true;
  };

  // ---- top bar: pins · facing · more ----
  const pinsBadge = el('span', { class: 'gbadge', 'data-testid': 'locks-count', 'aria-hidden': 'true', text: String(locks.length) });
  const locksBtn = el('button', { type: 'button', class: 'glassbtn pins', 'data-testid': 'locks-button', 'aria-haspopup': 'dialog', 'aria-label': `Saved pins, ${locks.length}`, onclick: () => locksSheet.show() }, svg(I_PINS), pinsBadge);
  pinsBadge.classList.toggle('hidden', locks.length === 0);
  const moreBtn = el('button', { type: 'button', class: 'glassbtn more', 'data-testid': 'more-button', 'aria-label': 'More', 'aria-haspopup': 'dialog', onclick: () => moreSheet.open() }, svg(I_MORE));
  const topbar = el('div', { class: 'topbar' }, locksBtn, hud.facing, moreBtn);

  // ---- bottom row: minimap · shutter (save pin) · what is that? ----
  const mapEl = el('div', { class: 'map', 'data-testid': 'map', role: 'region', 'aria-label': 'Map' });
  const miniHost = el('div', { class: 'mini-host', inert: true }, mapEl);
  const miniBtn = el('button', { type: 'button', class: 'mini-hit', 'data-testid': 'minimap', 'aria-label': 'Show on map', 'aria-expanded': 'false', onclick: () => openMap() });
  const mini = el('div', { class: 'mini' }, el('span', { class: 'mini-fallback', 'aria-hidden': 'true' }, svg(I_MAP)), miniHost, miniBtn);
  const shutter = el('button', { type: 'button', class: 'shutter', 'data-testid': 'shutter', 'aria-label': 'Save pin', onclick: () => lock() }, el('span', { class: 'disc' }, svg(I_SHUTTER)));
  // "What is that?" (AI identify). Shown unless switched off in settings; the consent dialog gates the first use.
  const idWrap = el('div', { class: 'ask', 'data-testid': 'identify-wrap' });
  const bottombar = el('div', { class: 'bottombar' }, mini, shutter, idWrap);
  const flash = el('div', { class: 'flash', 'aria-hidden': 'true' });

  let identifyCtl: AbortController | null = null;
  const identifyCard = createIdentifyCard(document.body, {
    getPois: () => awayFromSelf(pois, pos),
    onSetTarget: (p: CandidatePoi) => {
      const poi = pois.find((x) => x.name === p.name && x.lat === p.lat && x.lon === p.lon) ?? pois.find((x) => x.name === p.name);
      if (poi) selectPoi(poi);
    },
    onClose: () => identifyCtl?.abort(),
  });
  const identifyBtn = createIdentifyButton(idWrap, { onPress: () => void runIdentify(), getProvider: () => settings.identifyProvider });
  identifyBtn.el.dataset.testid = 'identify-button';
  identifyBtn.el.classList.add('ask-btn');
  identifyBtn.el.replaceChildren(svg(I_SPARKLE));
  identifyCard.el.dataset.testid = 'identify-card';
  async function runIdentify(): Promise<void> {
    if (!settings.aiIdentify) return;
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
        pois: awayFromSelf(pois, pos),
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

  // ---- map card (the minimap grows into it) ----
  const mapTitleId = 'map-card-title';
  const mapTitle = el('h2', { id: mapTitleId, 'data-testid': 'map-title' });
  const mapSub = el('div', { class: 'mc-sub', 'data-testid': 'map-sub' });
  const mapHost = el('div', { class: 'mc-map' });
  const recenter = el('button', { type: 'button', class: 'mc-round recenter hidden', 'data-testid': 'recenter', 'aria-label': 'Back to my position', onclick: () => map?.recenter() }, svg(I_RECENTER));
  const northNeedle = el('span', { class: 'needle', 'aria-hidden': 'true' });
  const northBtn = el('button', { type: 'button', class: 'mc-round north', 'data-testid': 'map-north', 'aria-label': 'Show north up', onclick: () => toggleNorth() }, northNeedle, el('b', { 'aria-hidden': 'true' }, 'N'));
  const airAttrib = el('div', { class: 'air-attrib hidden', 'data-testid': 'air-attrib' }, 'Aircraft data: ', el('a', { href: 'https://adsb.lol', target: '_blank', rel: 'noopener noreferrer' }, 'adsb.lol (ODbL)'), ' / adsb.fi');
  const modeBtn = el('button', { type: 'button', class: 'mc-link', 'data-testid': 'mode-toggle', 'aria-pressed': 'false', onclick: toggleMode }, 'Set distance yourself');
  const manualOut = el('output', { 'data-testid': 'manual-out', text: formatDistance(manualDist) });
  const manualInput = el('input', { type: 'range', min: 0, max: 1000, step: 1, value: Math.round((1000 * Math.log(manualDist / 10)) / Math.log(5000)), 'aria-label': 'Distance', 'data-testid': 'manual-slider' });
  manualInput.addEventListener('input', () => {
    manualDist = sliderToDist(parseFloat(manualInput.value));
    manualOut.textContent = formatDistance(manualDist);
    manualInput.setAttribute('aria-valuetext', formatDistance(manualDist));
    dirty = true;
  });
  const manualRow = el('div', { class: 'mc-manual hidden' }, el('span', { 'aria-hidden': 'true' }, 'Distance'), manualInput, manualOut);
  const mapSave = el('button', { type: 'button', class: 'mc-btn', 'data-testid': 'map-save', onclick: () => lock() }, svg(I_SAVE_PIN), 'Save pin');
  const directions = el('a', { class: 'mc-btn primary', 'data-testid': 'map-directions', target: '_blank', rel: 'noopener noreferrer', 'aria-disabled': 'true' }, svg(I_DIRECTIONS), 'Directions');
  const mapClose = el('button', { type: 'button', class: 'mc-close', 'data-testid': 'map-close', 'aria-label': 'Close map', onclick: () => closeMap() }, el('span', {}, svg(I_CLOSE_DARK)));
  const mapCard = el('section', { class: 'mapcard', 'data-testid': 'map-card', 'aria-labelledby': mapTitleId, inert: true },
    mapHost,
    el('div', { class: 'mc-head' }, el('div', { class: 'grab', 'aria-hidden': 'true' }), mapTitle, mapSub, modeBtn, mapClose),
    northBtn,
    recenter,
    airAttrib,
    el('div', { class: 'mc-foot' }, manualRow, el('div', { class: 'mc-actions' }, mapSave, directions)),
  );

  const debugUi = buildDebugPanel((heading, pitch) => {
    orientation.setManual({ heading, pitch }); // only when the user moves a slider
    dirty = true;
  });
  const debugPanel = debugUi.root;
  debugPanel.classList.add('hidden', 'debug-dock');

  const rotateOverlay = el('div', { class: 'rotate-overlay hidden', 'data-testid': 'rotate-overlay', role: 'alert' }, el('div', {}, el('div', { class: 'rotate-icon', 'aria-hidden': 'true' }, '⟳'), el('p', {}, 'Rotate your phone to portrait. Point works upright only.')));

  // ---- sheets ----
  const settingsSheet = new SettingsSheet(
    settings,
    () => orientation.getDeclination(),
    (s) => {
      Object.assign(settings, s);
      scheduleApplySettings();
    },
    { getSunPose, getAutoHeight: () => stickyEstimate() },
  );
  const locksSheet = new LocksSheet(() => locks, {
    onDelete(id) {
      const gone = locks.find((l) => l.id === id);
      if (gone) {
        toast('Pin deleted', 'info', 5000, {
          label: 'Undo',
          onClick: () => {
            if (locks.some((l) => l.id === gone.id)) return;
            locks = [...locks, gone].sort((x, y) => x.ts - y.ts);
            persistLocks();
            if (locksSheet.isOpen()) locksSheet.render();
          },
        });
      }
      locks = locks.filter((l) => l.id !== id);
      if (navPin?.id === id) stopNav();
      persistLocks();
      locksSheet.render();
    },
    onShow(l) {
      openMap();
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
      if (kind === 'geojson') download('point-pins.geojson', 'application/geo+json', JSON.stringify(pinsToGeoJSON(pins), null, 2)).catch(() => toast('Could not export the pins', 'error'));
      else download('point-pins.kml', 'application/vnd.google-earth.kml+xml', pinsToKML(pins)).catch(() => toast('Could not export the pins', 'error'));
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
      openMap();
      map?.showShotMarker({ lat: meta.target.lat, lon: meta.target.lon });
    },
  });
  const horizonSheet = new HorizonSheet({
    load: (onProgress) => ensureHorizon(onProgress),
    getView: () => ({ heading: correctedPose(orientation.state)?.heading ?? orientation.state.heading ?? 0, pois: awayFromSelf(pois, pos) }),
    onClose() {
      if (!settings.showSkyline) horizonJob?.ctl.abort();
    },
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
      openMap();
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

  const main = el('main', { class: 'main hidden', 'data-testid': 'main' },
    cameraPane,
    el('div', { class: 'shade-bot', 'aria-hidden': 'true' }),
    navCard,
    measureWrap,
    topbar,
    debugPanel,
    bottombar,
    mapCard,
    flash,
  );
  const start = buildStartScreen(() => void onStart());
  root.append(start, main, settingsSheet.root, locksSheet.root, horizonSheet.root, rotateOverlay);

  // ---- More sheet (details, tools, settings) ----
  const moreSheet = createMoreSheet({
    host: root,
    getTarget: moreTarget,
    onMap: () => openMap(),
    onSavePin: () => lock(),
    onPhoto: () => void capture(),
    onIdentify: () => {
      if (settings.aiIdentify) identifyBtn.el.click();
    },
    getHeight() {
      const h = effectiveEyeHeight();
      const auto = settings.eyeHeightMode !== 'manual';
      const state = heightStatus();
      return { floor: heightToFloor(h), heightM: h, auto, confident: state === 'gps' || state === 'manual', state };
    },
    setFloor(f) {
      setFloorHere(f);
      moreSheet.refresh();
    },
    getCompass() {
      const o = orientation.state;
      if (o.source === 'none' || o.heading === null) return { status: 'none', accuracyDeg: null };
      if (o.source === 'manual') return { status: 'good', accuracyDeg: null };
      const a = o.accuracyDeg;
      return { status: o.needsCalibration || a > OK_DEG ? 'poor' : a > GOOD_DEG ? 'ok' : 'good', accuracyDeg: a };
    },
    onFixCompass: () => void showCalibration(orientation, { quick: true, skipPointStep: true }),
    settings: {
      get: () => settings,
      set(k, v) {
        settings[k] = v;
        scheduleApplySettings();
      },
    },
    getPinCount: () => locks.length,
    getAircraftCount: () => (settings.showAircraft && airCtl ? airCount : null),
    onPins: () => locksSheet.show(),
    onSettings: () => settingsSheet.show(),
    getTech: () => ({ ...hud.tech(), ...heightTech() }),
    onTriangulate: () => openTri(),
    onMeasure: () => toggleMeasure(),
    onGallery: () => void gallerySheet.open(),
    onHorizon: () => horizonSheet.show(),
  });

  function moreTarget(): MoreTarget | null {
    const a = hud.answer;
    if (!a) return null;
    return {
      name: a.name,
      kind: a.kind,
      distanceM: a.distanceM,
      ...(a.tall && a.elevationM !== null ? { heightM: a.elevationM } : {}),
      ...(pos ? { bearingDeg: bearingTo(pos, a) } : {}),
      rough: a.rough,
    };
  }

  // ---- POIs ----
  const poiService = createPoiService({ elevationAt: (la, lo) => terrain.getElevation(la, lo, 12) });
  let pois: Poi[] = [];
  const hidden = new Set<string>();
  let poiAt: LatLon | null = null;
  let poiBusy = false;
  let poiNextTry = 0;
  function selectPoi(poi: Poi): void {
    if (isNearSelf(poi, smoothPos ?? pos)) return; // where the user is: never the answer
    poiTarget = poi;
    setPending(false);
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
      ground = await terrain.groundAt(here.lat, here.lon);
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
      const ground = groundElev !== null && groundAt && haversine(groundAt, here) < 25 ? groundElev : await t.groundAt(here.lat, here.lon);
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
  /** Aircraft in the latest update (null until the first one arrives). */
  let airCount: number | null = null;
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
        airCount = null;
      }
      if (!airCtl) {
        airProxy = settings.aircraftProxy;
        airErrorShown = false;
        if (!airProxy.trim()) {
          airErrorShown = true; // the hint below replaces the generic network error
          toast('Planes need a free helper link (2-minute setup). Paste it in Settings → Advanced → Helper address.', 'info', 9000, { label: 'Settings', onClick: () => settingsSheet.show() });
        }
        airCtl = createAircraftController({
          getObserver: () => (pos ? { lat: pos.lat, lon: pos.lon, eyeElev: eyeElev() } : null),
          providers: airProxy ? [proxyProvider(airProxy), ...DEFAULT_PROVIDERS] : DEFAULT_PROVIDERS,
        });
        let airFirst = true;
        airCtl.onUpdate((u) => {
          airErrorShown = false;
          if (airFirst) {
            airFirst = false;
            if (u.aircraft.length === 0) toast('No aircraft within 40 km right now', 'info', 4000);
          }
          airCount = airCtl?.count ?? u.aircraft.length;
          moreSheet.refresh();
          airLayer.setData(u.aircraft);
          airMap?.update(u.aircraft);
          dirty = true;
        });
        airCtl.onError((e) => {
          if (airErrorShown) return;
          airErrorShown = true;
          if (e instanceof HttpError) {
            toast(e.status === 429 ? 'Planes helper is busy, retrying' : e.status === 401 || e.status === 403 ? 'Helper rejected the request. Check the address in Settings.' : e.status >= 500 ? 'Helper error. Try again later.' : `Aircraft data unavailable: ${e.message}`, 'warn', 8000);
          } else if (e instanceof TypeError || (e instanceof Error && /fetch|network|cors/i.test(e.message))) {
            toast(airProxy ? "Couldn't reach your planes helper. Check the Helper address in Settings." : 'Planes need a free helper link. See Settings → Advanced → Helper address.', 'warn', 8000);
          } else toast(`Aircraft data unavailable: ${e instanceof Error ? e.message : String(e)}`, 'warn');
        });
      }
      airCtl.start();
    } else {
      airCtl?.stop();
      airCount = null;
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
    const showChanged = settings.showPois !== prevShowPois;
    const eyeChanged = effectiveEyeHeight() !== prevEyeHeight;
    prevShowPois = settings.showPois;
    prevEyeHeight = effectiveEyeHeight();
    if (!settings.showPois) ar.update(lastPose ?? ZERO_POSE, { hfovDeg: hfov, width: camW, height: camH }, []);
    else if (showChanged) void refreshPois(true);
    else if (eyeChanged && pois.length > 0) void computeVisibility(); // same places, new eye height: just re-check what is visible
    applyAircraft();
    dirty = true;
  }
  let lastPose: (Pose & { lat: number; lon: number; eyeElev: number }) | null = null;

  /** The minimap grows into the map card (camera stays visible above it). */
  function openMap(): void {
    if (mapOpen) return;
    mapOpen = true;
    clearTimeout(mapAnimTimer);
    layoutMapCard();
    // Grow out of the minimap: scale from its centre.
    const mr = mini.getBoundingClientRect();
    mapCard.classList.add('measure');
    const cr = mapCard.getBoundingClientRect();
    mapCard.classList.remove('measure');
    if (cr.width > 0) mapCard.style.transformOrigin = `${mr.left + mr.width / 2 - cr.left}px ${mr.top + mr.height / 2 - cr.top}px`;
    mapHost.append(mapEl);
    miniHost.inert = true;
    mapCard.inert = false;
    main.classList.add('map-open');
    miniBtn.setAttribute('aria-expanded', 'true');
    map?.setDetail(true);
    map?.resize();
    refreshMapCard();
    mapDialog = trapDialog(mapCard, () => closeMap(), { modal: false, initialFocus: mapClose, opener: miniBtn });
    mapDirty = true;
  }
  /**
   * Card height and how far the camera slides up, so the answer label stays visible between the top
   * bar and the card on any screen (PWA 844 pt, Safari with toolbars ~660 pt, SE…).
   */
  function layoutMapCard(): void {
    const h = main.clientHeight;
    if (!h) return;
    const top = topbar.getBoundingClientRect().bottom;
    const cardH = Math.round(Math.max(300, Math.min(560, h * 0.56, h - top - 238)));
    const cardTop = h - 8 - cardH;
    const reticle = Math.max(top + 160, cardTop - 90);
    main.style.setProperty('--mc-h', `${cardH}px`);
    main.style.setProperty('--map-shift', `${Math.round(Math.min(0, reticle - h / 2))}px`);
  }
  window.addEventListener('resize', () => mapOpen && layoutMapCard());
  function closeMap(): void {
    if (!mapOpen) return;
    mapOpen = false;
    main.classList.remove('map-open');
    miniBtn.setAttribute('aria-expanded', 'false');
    mapCard.inert = true;
    mapDialog?.release();
    mapDialog = null;
    clearTimeout(mapAnimTimer);
    mapAnimTimer = setTimeout(() => {
      if (mapOpen) return;
      miniHost.append(mapEl);
      map?.setDetail(false);
      map?.recenter();
      map?.resize();
      mapDirty = true;
    }, MAP_ANIM_MS);
  }
  function toggleNorth(): void {
    if (!map) return;
    map.setHeadingUp(!map.isHeadingUp());
    northBtn.setAttribute('aria-label', map.isHeadingUp() ? 'Show north up' : 'Turn map to face your direction');
  }
  /** Title, "12.4 km southwest · 2,128 m high", directions link, pin label on the map. */
  function refreshMapCard(): void {
    const a = hud.answer;
    const brg = a && pos ? bearingTo(pos, a) : null;
    const name = a ? a.name : 'Nothing picked yet';
    if (mapTitle.textContent !== name) mapTitle.textContent = name;
    let sub = 'Point at something to see where it is';
    if (a) {
      sub = `${a.rough ? 'about ' : ''}${shortDistance(a.distanceM)}${brg !== null ? ` ${directionWord(brg)}` : ''}`;
      if (a.tall && a.elevationM !== null) sub += ` · ${nf.format(Math.round(a.elevationM))} m high`;
    }
    if (mapSub.textContent !== sub) mapSub.textContent = sub;
    if (a) {
      const ll = `${a.lat.toFixed(6)},${a.lon.toFixed(6)}`;
      const href = isIos() ? `https://maps.apple.com/?daddr=${ll}` : `https://www.google.com/maps/dir/?api=1&destination=${ll}`;
      if (directions.getAttribute('href') !== href) directions.setAttribute('href', href);
      directions.removeAttribute('aria-disabled');
      directions.removeAttribute('tabindex');
    } else {
      directions.removeAttribute('href');
      directions.setAttribute('aria-disabled', 'true');
      directions.setAttribute('tabindex', '-1');
    }
    mapSave.disabled = !a;
    map?.setTargetLabel(a ? mapLabel(a) : null);
    moreSheet.refresh();
  }
  function mapLabel(a: Answer): { name: string; sub: string; distance: string; rough: boolean; icon: string } {
    const sub = a.elevationM !== null && a.tall ? `${nf.format(Math.round(a.elevationM))} m` : a.kind;
    return { name: a.name, sub, distance: `${a.rough ? '~' : ''}${shortDistance(a.distanceM)}`, rough: a.rough, icon: a.icon };
  }
  function toggleMode(): void {
    poiTarget = null;
    setPending(false);
    mode = mode === 'auto' ? 'manual' : 'auto';
    modeBtn.textContent = mode === 'auto' ? 'Set distance yourself' : 'Back to automatic distance';
    modeBtn.setAttribute('aria-pressed', String(mode === 'manual'));
    manualRow.classList.toggle('hidden', mode === 'auto');
    mapCard.classList.toggle('manual', mode === 'manual');
    dirty = true;
  }
  function clearPoi(): void {
    poiTarget = null;
    dirty = true;
  }
  function toggleMeasure(on = measureWrap.classList.contains('hidden')): void {
    measureWrap.classList.toggle('hidden', !on);
    if (on) closeMap();
  }
  function openTri(): void {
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
    closeMap();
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
    pinsBadge.textContent = String(locks.length);
    pinsBadge.classList.toggle('hidden', locks.length === 0);
    locksBtn.setAttribute('aria-label', `Saved pins, ${locks.length}`);
    map?.setLocks(locks);
    moreSheet.refresh();
  }
  function newId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }
  /**
   * Save a text file. iOS home-screen apps ignore <a download> for blobs, so there (or wherever the download
   * attribute is missing) the share sheet is used when it can take files; otherwise a normal blob download.
   */
  async function download(name: string, mime: string, text: string): Promise<void> {
    const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
    const canDownload = 'download' in HTMLAnchorElement.prototype && !standalone;
    if (!canDownload && typeof navigator.share === 'function' && typeof File !== 'undefined') {
      const file = new File([text], name, { type: mime });
      if (navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: name });
          return;
        } catch (e) {
          if ((e as Error).name === 'AbortError') return; // the user closed the share sheet
        }
      }
    }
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
    flash.classList.remove('on');
    void flash.offsetWidth;
    flash.classList.add('on');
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
    if (shot) toast('Saved to gallery', 'ok');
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
          // The cached result belongs to an older aim: quietly wait for the next one.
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
      ...(t.method === 'poi' ? { name: t.name } : hud.answer ? { name: hud.answer.name } : {}),
    });
    persistLocks();
    const name = t.method === 'poi' ? t.name : hud.answer?.name;
    toast(name ? `Pinned ${name}` : `Pinned a spot ${formatDistance(t.distance)} away`, 'ok');
    shutter.classList.remove('saved');
    void shutter.offsetWidth;
    shutter.classList.add('saved');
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

  /** Remember the latest confident GPS estimate (called when new data arrives, never from getters). */
  function noteEstimate(): void {
    const est = heightTracker.estimate(groundElev);
    if (est.source === 'gps' && est.confidence !== 'none' && pos) lastGoodEst = { est, at: { lat: pos.lat, lon: pos.lon }, ground: groundElev };
  }

  /**
   * heightTracker.estimate, but when its samples have expired (iOS stops emitting fixes while you stand still)
   * fall back to the last confident GPS estimate while still at that spot (<= 50 m), over the same ground
   * (+-3 m) and with a fix in the last 10 minutes. Pure: it never writes state.
   */
  function stickyEstimate(): ReturnType<HeightTracker['estimate']> {
    const est = heightTracker.estimate(groundElev);
    if (est.source === 'gps' && est.confidence !== 'none') return est;
    const g = lastGoodEst;
    if (!g || !pos || Date.now() - lastFixAt > 10 * 60_000 || haversine(g.at, pos) > 50) return est;
    if ((g.ground === null) !== (groundElev === null) || (g.ground !== null && groundElev !== null && Math.abs(g.ground - groundElev) > 3)) return est;
    return g.est;
  }

  const eyeElev = (): number => (groundElev ?? pos?.altitude ?? 0) + effectiveEyeHeight();

  /** Single source of the observer's eye height above ground (m): GPS-derived when auto, else the manual setting. */
  function effectiveEyeHeight(): number {
    return settings.eyeHeightMode !== 'manual' && autoHeight !== null ? autoHeight : settings.eyeHeight;
  }

  /** Re-estimate height above ground from collected GPS altitude; adopt only meaningful (>2 m) changes. */
  function updateAutoHeight(): void {
    const est = stickyEstimate();
    if (est.source !== 'gps' || est.confidence === 'none') return;
    const next = est.heightM > 4 ? est.heightM : null; // ~ground: use the user's standing eye height
    if ((next === null) === (autoHeight === null) && (next === null || Math.abs(next - autoHeight!) <= 2)) return;
    autoHeight = next;
    estimator.invalidate();
    dirty = true;
    if (settings.eyeHeightMode === 'manual') return;
    prevEyeHeight = effectiveEyeHeight();
    if (settings.showPois && pois.length > 0) void computeVisibility(); // same places, new eye height
    if (next !== null && next >= 6 && !heightToasted) {
      heightToasted = true;
      toast(`Looks like you're up high (~floor ${heightToFloor(next)}). Distances adjusted.`, 'info', 7000, { label: 'Fix', onClick: () => moreSheet.open() });
    }
  }

  const insideTallBuilding = (): (Building & { levels: number }) | null => {
    const b = homeBuilding?.b;
    return b && b.levels !== undefined && b.levels >= TALL_BUILDING_LEVELS ? (b as Building & { levels: number }) : null;
  };

  /** What the More sheet's floor row says: GPS (sure / best guess), set by the user, still detecting, or nothing usable. */
  function heightStatus(): HeightState {
    if (settings.eyeHeightMode === 'manual') return 'manual';
    const est = stickyEstimate();
    if (est.source === 'gps' && est.confidence !== 'none') {
      if (est.floor === 0 && insideTallBuilding()) return 'guess'; // "ground" inside a tower: doubtful
      return est.confidence === 'good' ? 'gps' : 'guess';
    }
    return firstFixAt && Date.now() - firstFixAt >= Math.min(floorAskDelay, FLOOR_ASK_MS) ? 'none' : 'detecting';
  }

  /** Sets a manual floor (remembered for this spot) or goes back to automatic; takes effect immediately. */
  function setFloorHere(f: number | 'auto'): void {
    const here = smoothPos ?? pos;
    if (f === 'auto') {
      settings.eyeHeightMode = 'auto';
      if (here) forgetFloor(here);
      setActiveFloorSpot(null);
    } else {
      settings.eyeHeightMode = 'manual';
      settings.eyeHeight = floorToHeight(f);
      if (here) {
        rememberFloor(here, f);
        setActiveFloorSpot(here);
      }
    }
    floorAsked = true; // the user has said: never ask this session
    floorPrompt?.close();
    floorPrompt = null;
    applySettings(); // saves, estimator.invalidate(), POI visibility, dirty
  }

  /** Each fix: a floor set at another spot stops applying once clearly elsewhere; a floor remembered here is reused. */
  function checkFloorSpot(p: Position): void {
    const here = smoothPos ?? p;
    if (p.accuracy > 100) return;
    const active = activeFloorSpot();
    if (active && settings.eyeHeightMode === 'manual' && haversine(here, active) > FLOOR_SPOT_LEAVE_M + p.accuracy) {
      settings.eyeHeightMode = 'auto';
      setActiveFloorSpot(null);
      applySettings();
      toast('You moved, so your floor is automatic again', 'info', 4000);
    }
    if (settings.eyeHeightMode === 'manual') return;
    const spot = rememberedFloor(here);
    if (!spot) return;
    settings.eyeHeightMode = 'manual';
    settings.eyeHeight = floorToHeight(spot.floor);
    setActiveFloorSpot(spot);
    floorAsked = true;
    applySettings();
    toast(spot.floor > 0 ? `Using floor ${spot.floor}, as you set here before` : 'Using ground level, as you set here before', 'info', 4000);
  }

  /** Looks up the building footprint the user stands in (one small Overpass query per spot). */
  function updateHomeBuilding(p: Position): void {
    if (homeBusy || settings.eyeHeightMode === 'manual' || p.accuracy > 150) return;
    if (homeBuilding && haversine(homeBuilding.at, p) < HOME_BUILDING_MOVE_M) return;
    if (Date.now() - homeLast < HOME_BUILDING_MIN_MS) return;
    homeBusy = true;
    homeLast = Date.now();
    const at = { lat: p.lat, lon: p.lon };
    fetchBuildingAt(at)
      .then((b) => {
        homeBuilding = { at, b };
        // Cap the GPS estimate at the roof, but only with a real (tagged) height / storey count.
        heightTracker.buildingHeightM = b && b.levels !== undefined ? b.height : undefined;
        updateAutoHeight();
        checkFloorPrompt();
      })
      .catch(() => undefined)
      .finally(() => (homeBusy = false));
  }

  /** A modal (sheet, calibration, hint…) is on screen: closed sheets are display:none, .hidden or visibility:hidden. */
  const modalOpen = (): boolean =>
    [...document.querySelectorAll('[aria-modal="true"]')].some((e) => e.getClientRects().length > 0 && !e.closest('.hidden') && getComputedStyle(e).visibility !== 'hidden');

  /**
   * Asks once per session "What floor are you on?" when, some time after the first fix, GPS gives no usable
   * height, or says "ground" while the user is inside a building of 4+ storeys.
   */
  function checkFloorPrompt(): void {
    if (floorAsked || !pos || !firstFixAt || settings.eyeHeightMode === 'manual' || Date.now() - firstFixAt < floorAskDelay) return;
    const est = stickyEstimate();
    const tall = insideTallBuilding();
    const usable = est.source === 'gps' && est.confidence !== 'none';
    if (usable && !(est.floor === 0 && tall)) return;
    if (document.hidden || moreSheet.isOpen() || modalOpen()) return; // try again on the next check
    floorAsked = true;
    floorPrompt = showFloorPrompt(document.body, {
      initial: tall ? Math.round(tall.levels / 2) : 0,
      hint: tall ? `This building has about ${tall.levels} floors. GPS can't tell which one you're on.` : undefined,
      onDone(f) {
        floorPrompt = null;
        setFloorHere(f);
        toast(f > 0 ? `Floor ${f} saved for this place` : 'Ground level saved for this place', 'ok');
      },
      onDismiss() {
        floorPrompt = null;
      },
    });
  }

  const platform = detectPlatform();
  /** Height readouts for "Technical details" (so a screenshot says why the floor is what it is). */
  function heightTech(): Record<string, string> {
    const d = heightTracker.diag();
    const est = stickyEstimate();
    const b = homeBuilding?.b;
    const out: Record<string, string> = {
      'GPS altitude': d.altitude === null ? 'none from device' : `${d.altitude.toFixed(1)} m (${platform === 'ios' ? 'sea level' : 'ellipsoid'})`,
      'Vertical accuracy': d.accuracy === null ? '—' : `±${Math.round(d.accuracy)} m`,
      'Ground elevation': groundElev === null ? '—' : `${Math.round(groundElev)} m`,
      'Height samples': `${est.used ?? 0} used · ${d.kept} kept · ${d.received} received`,
      'GPS height above ground': est.rawM === undefined ? '—' : `${est.rawM.toFixed(1)} m ±${Math.round(est.accM ?? 0)} m${est.datum === 'ellipsoid' ? ' (geoid-corrected)' : ''}`,
      'Height source': settings.eyeHeightMode === 'manual' ? 'floor you set' : est.source === 'gps' && est.confidence !== 'none' ? `GPS (${est.confidence === 'good' ? 'sure' : 'best guess'})` : 'none yet',
      'Eye height used': `${effectiveEyeHeight().toFixed(1)} m (floor ${heightToFloor(effectiveEyeHeight())})`,
      'Building here': !homeBuilding ? '—' : b ? `${b.name ?? 'unnamed'} · ${b.levels !== undefined ? `${b.levels} floors` : 'floors unknown'}` : 'none found',
    };
    if (d.undulation !== null) out['Geoid N'] = `${d.undulation.toFixed(1)} m`;
    return out;
  }

  function updateGround(p: Position): void {
    if (p.accuracy > COARSE_MAX_M) return; // a city-level fix would cache the wrong ground height
    const better = groundAcc !== null && p.accuracy * 2 < groundAcc;
    if (groundBusy || (groundAt && haversine(groundAt, p) < 25 && !better)) return;
    groundBusy = true;
    const at = { lat: p.lat, lon: p.lon };
    terrain
      .groundAt(p.lat, p.lon)
      .then((v) => {
        const changed = groundElev === null || Math.abs(v - groundElev) > GROUND_RECHECK_M;
        groundElev = v;
        groundAt = at;
        groundAcc = p.accuracy;
        dirty = true;
        noteEstimate();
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
        kind: poiTarget.kind,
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

  /** One column for every persistent banner (newest first, max 3) so they never overlap; its height is published as --banners-h so toasts stay clear. */
  let bannerHost: HTMLElement | null = null;
  const MAX_BANNERS = 3;
  function addBanner(b: HTMLElement): void {
    if (!bannerHost) {
      bannerHost = el('div', { class: 'banners', 'data-testid': 'banners' });
      document.body.append(bannerHost);
      new ResizeObserver(() => document.documentElement.style.setProperty('--banners-h', bannerHost!.children.length ? `${Math.ceil(bannerHost!.getBoundingClientRect().height) + 8}px` : '0px')).observe(bannerHost);
    }
    bannerHost.prepend(b);
    while (bannerHost.children.length > MAX_BANNERS) bannerHost.lastElementChild?.remove();
  }

  /** Persistent banner (one per key) with an optional Reload button. */
  function showBanner(key: string, msg: string, reload = true): HTMLElement {
    document.querySelector(`.banner[data-key="${key}"]`)?.remove();
    const b = el('div', { class: 'banner', role: 'alert', 'data-key': key, 'data-testid': `banner-${key}` },
      el('span', { class: 'banner-text' }, msg),
      reload ? el('button', { class: 'btn', 'data-testid': `banner-${key}-reload`, onclick: () => location.reload() }, 'Reload') : null,
      el('button', { class: 'banner-close', 'aria-label': 'Dismiss', onclick: () => b.remove() }, '✕'),
    );
    addBanner(b);
    return b;
  }
  const hideBanner = (key: string): void => document.querySelector(`.banner[data-key="${key}"]`)?.remove();

  /** Resolves true when the camera is playing; false after showing the banner. */
  async function openCamera(): Promise<boolean> {
    try {
      stream = await startCamera(video, { onEnded: () => { if (!document.hidden) camSup.request(); } });
      hideBanner('camera');
      return true;
    } catch (e) {
      showBanner('camera', (e as Error).message);
      return false;
    }
  }
  const camSup = createCameraSupervisor({
    open: openCamera,
    onGiveUp: () => showBanner('camera', 'Camera keeps stopping. Close other apps that use it, then reload.'),
  });

  document.addEventListener('visibilitychange', () => {
    if (!started) return;
    if (document.hidden) {
      stream?.getTracks().forEach((t) => t.stop());
      geo.stop();
    } else {
      geo.start(); // retry on every foreground (permission may have been granted in Settings meanwhile)
      void refreshPois();
      if (!stream || stream.getTracks().every((t) => t.readyState === 'ended')) camSup.request({ force: true });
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
      el('button', { class: 'btn', 'data-testid': 'motion-reload', onclick: () => location.reload() }, 'Reload'),
      el('button', { class: 'banner-close', 'aria-label': 'Dismiss', onclick: () => b.remove() }, '✕'),
    );
    addBanner(b);
  }

  function showMapUnavailable(): void {
    toast('Map unavailable on this device (WebGL)', 'warn', 5000);
    mapEl.replaceChildren(el('p', { class: 'map-unavailable', 'data-testid': 'map-unavailable', role: 'status' }, 'Map unavailable on this device (WebGL)'));
    recenter.classList.add('hidden');
    northBtn.classList.add('hidden');
    mini.classList.add('no-map');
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
    const tour = { map: miniBtn, lock: shutter, ask: idWrap, more: moreBtn };
    if (new URLSearchParams(location.search).get('nocal') === '1') {
      showFirstRunHint(document.body, tour);
    } else {
      void showCalibration(orientation).then(() => showFirstRunHint(document.body, tour));
      startCalibrationWatch(orientation);
    }
    try {
      const m = new PointMap(mapEl);
      map = m;
      m.setLocks(locks);
      m.onFollow((f) => recenter.classList.toggle('hidden', f));
      m.onRotate((b) => (northNeedle.style.transform = `rotate(${-b}deg)`));
      m.onClick((p) => {
        if (debug) {
          geo.setManual(p.lat, p.lon);
          toast('Debug position set');
        }
      });
      m.whenLoaded(() => {
        airMap = addAircraftLayer(m.map, (id) => {
          closeMap();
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

    /** Fixes with a huge radius (cell / IP) feed position-derived fetches only if nothing better arrives in time. */
    let coarseSince = 0;
    let coarseTimer: ReturnType<typeof setTimeout> | undefined;
    function onFix(p: Position): void {
      const coarse = p.accuracy > COARSE_FIX_M;
      hud.coarse = coarse;
      if (!coarse) {
        coarseSince = 0;
        hideBanner('geo');
      } else {
        coarseSince ||= Date.now();
        if (Date.now() - coarseSince < COARSE_WAIT_MS) {
          clearTimeout(coarseTimer);
          coarseTimer = setTimeout(() => pos && pos.accuracy > COARSE_FIX_M && onFix(pos), COARSE_WAIT_MS + 50);
          dirty = true;
          return;
        }
      }
      smoothPos = !smoothPos || haversine(smoothPos, p) > 2000 ? { lat: p.lat, lon: p.lon } : { lat: smoothPos.lat + 0.25 * (p.lat - smoothPos.lat), lon: smoothPos.lon + 0.25 * (p.lon - smoothPos.lon) };
      firstFixAt ||= Date.now();
      if (!declAt || haversine(declAt, p) > 5000) {
        declAt = { lat: p.lat, lon: p.lon };
        orientation.setLocation(p.lat, p.lon);
      }
      if (p.accuracy <= COARSE_MAX_M) heightTracker.add(p.lat, p.lon, p.altitude, p.altitudeAccuracy ?? null);
      noteEstimate();
      checkFloorSpot(p);
      updateHomeBuilding(p);
      updateAutoHeight();
      updateGround(p);
      void refreshPois();
      dirty = true;
    }
    geo.onPosition((p) => {
      pos = p;
      lastFixAt = Date.now();
      debugUi.setPos(p.lat, p.lon);
      dirty = true;
      onFix(p);
    });
    let gpsWaitToasted = false;
    geo.onError((e) => {
      if (e.code === e.PERMISSION_DENIED) {
        if (!geoDeniedShown) {
          geoDeniedShown = true;
          toast('Location permission denied: Point cannot work without GPS', 'error', 8000);
        }
        showBanner('geo', 'Location is blocked. Enable it in Settings for this site, then reload.');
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
    setInterval(() => !document.hidden && void refreshPois(), 20_000);
    setInterval(() => !document.hidden && checkFloorPrompt(), 2000);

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

  let lastMoreRefresh = 0;
  function frame(now: number): void {
    requestAnimationFrame(frame);
    // The More sheet lifts the camera like the prototype; keep its numbers fresh (4 Hz) while open.
    const moreOpen = moreSheet.isOpen();
    if (moreOpen !== main.classList.contains('more-open')) main.classList.toggle('more-open', moreOpen);
    if (moreOpen && now - lastMoreRefresh > 250) {
      lastMoreRefresh = now;
      moreSheet.refresh();
    }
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
          gpsAccuracyM: pos.accuracy,
          bearing: cp.heading,
          pitch: cp.pitch,
          accuracyDeg: o.accuracyDeg,
          useBuildings: settings.buildings,
        });
      }
      // A tapped place stays the answer until the aim leaves it (bearing from the smoothed position, so GPS jitter
      // near a close place does not drop it), or until the user is at it.
      if (poiTarget && pos && cp) {
        const from = smoothPos ?? pos;
        if (haversine(from, poiTarget) < NEAR_SELF_M || Math.abs(angleDiff(bearingTo(from, poiTarget), cp.heading)) > Math.max(hfov / 2, POI_LEAVE_MIN_DEG)) poiTarget = null;
      }
      t = currentTarget();
      hud.pois = pois;
      hud.observer = pos;
      hud.update(cp ? { ...o, pitch: cp.pitch } : o, t, pos !== null);
      if (map && o.heading !== null) map.setHeading(o.heading);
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
