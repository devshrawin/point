import { createSunCalibrateButton, moonPath, sunPath, type PathPoint, type UiPose } from '../features/sky';
import { createHorizonStrip, skylinePeaks, sunriseText, terrainSunrise, type HorizonProfile, type HorizonStrip } from '../features/horizon';
import type { Poi } from '../features/ar';
import { formatDistance, el } from './dom';
import { disclosure } from './disclosure';
import { createIdentifyProviderSection, identifyHint } from '../features/identify/settingsUi';
import { heightRow } from './heightRow';
import type { HeightEstimate } from '../sensors/height';
import { trapDialog, type DialogHandle } from './a11y';
import type { LockedPin } from '../state/locks';
import type { Settings } from '../state/settings';

let sheetSeq = 0;

export class Sheet {
  readonly root: HTMLElement;
  protected readonly body = el('div', { class: 'sheet-body' });
  private dialog: DialogHandle | null = null;
  private readonly panel: HTMLElement;

  constructor(title: string, testId: string) {
    const titleId = `sheet-title-${++sheetSeq}`;
    this.panel = el('div', { class: 'sheet-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      el('div', { class: 'sheet-head' },
        el('h2', { id: titleId }, title),
        el('button', { class: 'btn', onclick: () => this.hide() }, 'Done'),
      ),
      this.body,
    );
    this.root = el('div', { class: 'sheet hidden', 'data-testid': testId }, this.panel);
  }
  show(): void {
    const wasHidden = this.root.classList.contains('hidden');
    this.root.classList.remove('hidden');
    if (wasHidden) this.dialog = trapDialog(this.panel, () => this.hide());
  }
  hide(): void {
    this.root.classList.add('hidden');
    this.dialog?.release();
    this.dialog = null;
  }
  /** Call after replacing the body content while open, so focus does not fall to <body>. */
  protected refocus(): void {
    if (this.panel.contains(document.activeElement)) return;
    this.dialog?.refocus();
  }
}

interface SliderHandle {
  row: HTMLElement;
  set(v: number): void;
}

function slider(label: string, min: number, max: number, step: number, value: number, fmt: (v: number) => string, onInput: (v: number) => void, testId: string): SliderHandle {
  const out = el('output', { text: fmt(value), 'aria-hidden': 'true' });
  const input = el('input', { type: 'range', min, max, step, value, 'aria-valuetext': fmt(value), 'data-testid': testId });
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    out.textContent = fmt(v);
    input.setAttribute('aria-valuetext', fmt(v));
    onInput(v);
  });
  return {
    row: el('label', { class: 'row' }, el('span', {}, label), input, out),
    set(v) {
      input.value = String(v);
      out.textContent = fmt(v);
      input.setAttribute('aria-valuetext', fmt(v));
    },
  };
}

function checkbox(label: string, checked: boolean, onChange: (v: boolean) => void, testId: string, hint?: string): HTMLElement {
  const input = el('input', { type: 'checkbox', checked, 'data-testid': testId });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'row check' }, input, el('span', {}, label, hint ? el('small', { class: 'row-hint' }, hint) : null));
}

export interface SettingsHooks {
  /** RAW pose (no user heading/pitch offset) for sun calibration. */
  getSunPose(): UiPose;
  /** Current auto height estimate (GPS), for the Height row. */
  getAutoHeight?: () => HeightEstimate;
}

export class SettingsSheet extends Sheet {
  /** Advanced starts collapsed every time the sheet is opened. */
  private collapseAdvanced: () => void = () => undefined;
  override hide(): void {
    super.hide();
    this.collapseAdvanced();
  }

  constructor(s: Settings, declination: () => number, onChange: (s: Settings) => void, hooks: SettingsHooks) {
    super('Settings', 'settings-sheet');
    const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
      s[k] = v;
      onChange(s);
    };
    const declText = el('p', { class: 'fine' });
    const calText = el('p', { class: 'fine', 'data-testid': 'cal-text' });
    const refresh = () => {
      declText.textContent = `Current correction: ${declination().toFixed(1)}° (World Magnetic Model)`;
      calText.textContent = `Direction nudge ${s.headingOffset.toFixed(1)}°, tilt nudge ${s.pitchOffset.toFixed(1)}°`;
      offset.set(s.headingOffset);
    };
    const offset = slider('Direction nudge', -180, 180, 0.5, s.headingOffset, (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}°`, (v) => set('headingOffset', v), 'set-offset');
    this.root.addEventListener('click', refresh);

    const wrap = (n: number) => ((((n + 180) % 360) + 360) % 360) - 180;
    const calWrap = el('div', { class: 'cal-wrap', 'data-testid': 'sun-cal' });
    createSunCalibrateButton(calWrap, {
      getPose: hooks.getSunPose,
      onOffset: (v) => {
        set('headingOffset', Math.round(wrap(v) * 10) / 10);
        refresh();
      },
      onPitchOffset: (v) => {
        set('pitchOffset', Math.round(v * 10) / 10);
        refresh();
      },
    });
    // While the calibration controls are open, shrink the sheet so the camera stays visible.
    calWrap.addEventListener('click', () =>
      setTimeout(() => {
        const open = calWrap.querySelector('.pt-sky-calibrate > div:not([hidden])') !== null;
        this.root.classList.toggle('calibrating', open);
      }, 0),
    );
    const aircraftNote = el('p', { class: 'fine', 'data-testid': 'air-attrib-note' }, 'Data: adsb.lol (ODbL) / adsb.fi, refreshed about every 10 s.');

    const aiNote = el('p', { class: 'fine', 'data-testid': 'ai-note' });
    const aiHint = (): void => {
      aiNote.textContent = identifyHint(s);
      aiNote.hidden = !aiNote.textContent;
    };
    aiHint();
    this.root.addEventListener('change', aiHint);

    const advanced = el('div', { class: 'adv-body', 'data-testid': 'advanced-settings' },
      el('label', { class: 'row text' },
        el('span', {}, 'Helper address (aircraft & AI)'),
        (() => {
          const i = el('input', { type: 'url', placeholder: 'https://…workers.dev (optional)', value: s.aircraftProxy, 'data-testid': 'set-air-proxy' });
          i.addEventListener('change', () => set('aircraftProxy', i.value.trim()));
          return i;
        })()),
      el('p', { class: 'fine' }, 'Aircraft and "What is that?" need your own proxy: see proxy/README.md'),
      createIdentifyProviderSection(s, set),
      aiNote,
      checkbox('Look for buildings within 2 km', s.buildings, (v) => set('buildings', v), 'set-buildings', 'Uses OpenStreetMap (Overpass). Lets you aim at a building.'),
      el('h3', {}, 'Compass fine-tuning'),
      offset.row,
      calText,
      el('button', { class: 'btn', 'data-testid': 'reset-cal', onclick: () => { set('headingOffset', 0); set('pitchOffset', 0); refresh(); } }, 'Reset compass nudges'),
      checkbox('Correct for true north', s.useDeclination, (v) => set('useDeclination', v), 'set-decl', 'Compasses point to magnetic north; this adjusts to true north.'),
      declText,
      el('h3', {}, 'Camera'),
      slider('Camera zoom calibration', 40, 100, 1, s.fov, (v) => `${v}°`, (v) => set('fov', v), 'set-fov').row,
      el('p', { class: 'fine' }, 'If labels drift sideways when you turn, adjust this until they stay on the right things.'),
    );
    const adv = disclosure({ label: 'Advanced', content: advanced, testId: 'advanced-toggle', class: 'adv' });
    this.collapseAdvanced = () => adv.setOpen(false);

    this.body.append(
      el('h3', {}, 'What to show'),
      checkbox('Place names', s.showPois, (v) => set('showPois', v), 'set-pois', 'Peaks, villages and landmarks on the camera'),
      checkbox('Sun & moon', s.showSky, (v) => set('showSky', v), 'set-sky'),
      checkbox('Mountain outline', s.showSkyline, (v) => set('showSkyline', v), 'set-skyline', 'Draws the horizon line from terrain data'),
      checkbox('Aircraft', s.showAircraft, (v) => set('showAircraft', v), 'set-aircraft', 'Live planes (needs a helper address, see Advanced)'),
      aircraftNote,
      checkbox('"What is that?" button', s.aiIdentify, (v) => { set('aiIdentify', v); aiHint(); }, 'set-ai', 'Asks an AI about what you see. Sends a photo and your location to your proxy or to Google (Gemini).'),
      el('h3', {}, 'You'),
      heightRow(s, hooks.getAutoHeight, set),
      el('h3', {}, 'Compass looks off?'),
      calWrap,
      adv.root,
    );
    refresh();
  }
}

export interface LocksActions {
  onDelete(id: string): void;
  onShow(p: LockedPin): void;
  onNavigate(p: LockedPin): void;
  onShare(p: LockedPin): void;
  onExport(kind: 'geojson' | 'kml'): void;
  onClear(): void;
}

export class LocksSheet extends Sheet {
  constructor(
    private readonly getLocks: () => LockedPin[],
    private readonly a: LocksActions,
  ) {
    super('Locked pins', 'locks-sheet');
  }

  render(): void {
    const locks = this.getLocks();
    const a = this.a;
    this.body.replaceChildren(
      locks.length === 0
        ? el('p', { class: 'fine', 'data-testid': 'locks-empty' }, 'No pins yet. Tap Lock while aiming at something.')
        : el('ul', { class: 'locks', 'data-testid': 'locks-list' },
            ...[...locks].reverse().map((l) =>
              el('li', { 'data-testid': 'lock-item' },
                el('div', { class: 'lock-text' },
                  el('strong', {}, l.name ?? new Date(l.ts).toLocaleTimeString()),
                  el('span', {}, `${formatDistance(l.distance)} · ${Math.round(l.bearing)}° · ${l.method}${l.elevation === null ? '' : ` · ${Math.round(l.elevation)} m`}`),
                  el('span', { class: 'fine' }, `${l.lat.toFixed(5)}, ${l.lon.toFixed(5)}`),
                ),
                el('div', { class: 'lock-actions' },
                  el('button', { class: 'btn', 'data-testid': 'pin-show', onclick: () => { a.onShow(l); this.hide(); } }, 'Show'),
                  el('button', { class: 'btn', 'data-testid': 'pin-navigate', onclick: () => { a.onNavigate(l); this.hide(); } }, 'Navigate'),
                  el('button', { class: 'btn', 'data-testid': 'pin-share', onclick: () => a.onShare(l) }, 'Share'),
                  el('button', { class: 'btn', 'data-testid': 'pin-delete', 'aria-label': 'Delete pin', onclick: () => a.onDelete(l.id) }, 'Delete'),
                ),
              ),
            ),
          ),
      ...(locks.length > 0
        ? [
            el('div', { class: 'lock-actions' },
              el('button', { class: 'btn', 'data-testid': 'export-geojson', onclick: () => a.onExport('geojson') }, 'Export GeoJSON'),
              el('button', { class: 'btn', 'data-testid': 'export-kml', onclick: () => a.onExport('kml') }, 'Export KML'),
              el('button', { class: 'btn', onclick: a.onClear }, 'Clear all'),
            ),
          ]
        : []),
    );
    this.refocus();
  }

  override show(): void {
    this.render();
    super.show();
  }
}

export interface HorizonHooks {
  /** Computes (or returns the cached) horizon; null when there is no GPS fix yet. */
  load(onProgress: (fraction: number) => void): Promise<HorizonProfile | null>;
  /** Current corrected heading and POIs (for the skyline peak labels). */
  getView(): { heading: number; pois: Poi[] };
  /** Called when the sheet is closed (abort a running computation). */
  onClose(): void;
}

/** Bottom sheet with the 360 degree skyline strip and sunset/sunrise text. Computes lazily on show(). */
export class HorizonSheet extends Sheet {
  private run = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private strip: HorizonStrip | null = null;
  constructor(private readonly hooks: HorizonHooks) {
    super('Horizon & sunset', 'horizon-sheet');
  }

  override show(): void {
    super.show();
    const run = ++this.run;
    this.cleanup();
    const bar = el('progress', { max: 100, value: 0, class: 'hz-progress', 'data-testid': 'hz-progress' });
    const status = el('p', { class: 'fine', 'data-testid': 'hz-status' }, 'Computing horizon…');
    this.body.replaceChildren(status, bar);
    this.hooks
      .load((f) => {
        if (run === this.run) bar.value = Math.round(f * 100);
      })
      .then((h) => {
        if (run !== this.run) return;
        if (!h) {
          status.textContent = 'Waiting for a GPS fix…';
          bar.remove();
          return;
        }
        this.render(h);
      })
      .catch((e: unknown) => {
        if (run !== this.run || (e instanceof DOMException && e.name === 'AbortError')) return;
        status.textContent = `Couldn't compute horizon: ${e instanceof Error ? e.message : String(e)}`;
        bar.remove();
      });
  }

  override hide(): void {
    this.run++;
    this.cleanup();
    super.hide();
    this.hooks.onClose();
  }

  private cleanup(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.strip?.destroy();
    this.strip = null;
  }

  private render(h: HorizonProfile): void {
    const date = new Date();
    const sun: PathPoint[] = sunPath(date, h.lat, h.lon);
    const moon: PathPoint[] = moonPath(date, h.lat, h.lon);
    const holder = el('div', { class: 'hz-strip', 'data-testid': 'hz-strip' });
    const sunrise = el('p', { class: 'fine', 'data-testid': 'hz-sunrise', text: sunriseText(terrainSunrise(h, date)) });
    let span = 180;
    const toggle = el('button', { class: 'btn', 'data-testid': 'hz-span', onclick: () => {
      span = span === 180 ? 360 : 180;
      toggle.textContent = span === 180 ? 'Show full 360°' : 'Show forward view';
      draw();
    } }, 'Show full 360°');
    this.body.replaceChildren(holder, sunrise, el('p', { class: 'fine' }, `Skyline from your position, ${h.missing > 0 ? 'partly estimated (some elevation data missing), ' : ''}terrain only (no trees or buildings).`), toggle);
    const strip = createHorizonStrip(holder);
    this.strip = strip;
    const peaks = skylinePeaks(h, this.hooks.getView().pois).map((p) => p.poi);
    const draw = (): void => strip.update(h, this.hooks.getView().heading, { sunPath: sun, moonPath: moon, pois: peaks, date, spanDeg: span });
    draw();
    this.timer = setInterval(draw, 500);
  }
}

/** Everything that is not on the main row, as big labelled tiles. */
export class MoreSheet extends Sheet {
  readonly measure: HTMLButtonElement;
  constructor(a: { settings(): void; tri(): void; measure(): void; gallery(): void; horizon(): void }) {
    super('More', 'more-sheet');
    const item = (testId: string, icon: string, title: string, sub: string, fn: () => void) =>
      el('button', { class: 'btn menu-item', 'data-testid': testId, onclick: () => { this.hide(); fn(); } },
        el('span', { class: 'menu-icon', 'aria-hidden': 'true', text: icon }),
        el('span', { class: 'menu-text' }, el('strong', {}, title), el('span', { class: 'fine' }, sub)));
    this.measure = item('more-measure', '📏', 'Measure height', 'How tall is it?', a.measure);
    this.body.classList.add('menu-grid');
    this.body.append(
      item('more-tri', '🔺', 'Find by two spots', 'Pin down something far away', a.tri),
      this.measure,
      item('more-gallery', '🖼', 'Photos', 'Snapshots you took', a.gallery),
      item('more-horizon', '⛰', 'Horizon & sunset', 'Skyline, sunrise and sunset', a.horizon),
      item('settings-button', '⚙', 'Settings', 'What to show, compass, more', a.settings),
    );
  }
}
