import { createSunCalibrateButton, type UiPose } from '../features/sky';
import { formatDistance, el } from './dom';
import type { LockedPin } from '../state/locks';
import type { Settings } from '../state/settings';

export class Sheet {
  readonly root: HTMLElement;
  protected readonly body = el('div', { class: 'sheet-body' });

  constructor(title: string, testId: string) {
    this.root = el(
      'div',
      { class: 'sheet hidden', 'data-testid': testId },
      el('div', { class: 'sheet-panel' },
        el('div', { class: 'sheet-head' },
          el('h2', {}, title),
          el('button', { class: 'btn', onclick: () => this.hide() }, 'Done'),
        ),
        this.body,
      ),
    );
  }
  show(): void {
    this.root.classList.remove('hidden');
  }
  hide(): void {
    this.root.classList.add('hidden');
  }
}

interface SliderHandle {
  row: HTMLElement;
  set(v: number): void;
}

function slider(label: string, min: number, max: number, step: number, value: number, fmt: (v: number) => string, onInput: (v: number) => void, testId: string): SliderHandle {
  const out = el('output', { text: fmt(value) });
  const input = el('input', { type: 'range', min, max, step, value, 'data-testid': testId });
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    out.textContent = fmt(v);
    onInput(v);
  });
  return {
    row: el('label', { class: 'row' }, el('span', {}, label), input, out),
    set(v) {
      input.value = String(v);
      out.textContent = fmt(v);
    },
  };
}

function checkbox(label: string, checked: boolean, onChange: (v: boolean) => void, testId: string): HTMLElement {
  const input = el('input', { type: 'checkbox', checked, 'data-testid': testId });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'row check' }, input, el('span', {}, label));
}

export interface SettingsHooks {
  /** RAW pose (no user heading/pitch offset) for sun calibration. */
  getSunPose(): UiPose;
}

export class SettingsSheet extends Sheet {
  constructor(s: Settings, declination: () => number, onChange: (s: Settings) => void, hooks: SettingsHooks) {
    super('Settings', 'settings-sheet');
    const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
      s[k] = v;
      onChange(s);
    };
    const declText = el('p', { class: 'fine' });
    const calText = el('p', { class: 'fine', 'data-testid': 'cal-text' });
    const refresh = () => {
      declText.textContent = `Current declination: ${declination().toFixed(1)}° (WMM)`;
      calText.textContent = `Heading offset ${s.headingOffset.toFixed(1)}°, pitch offset ${s.pitchOffset.toFixed(1)}°`;
      offset.set(s.headingOffset);
    };
    const offset = slider('Heading offset', -180, 180, 0.5, s.headingOffset, (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}°`, (v) => set('headingOffset', v), 'set-offset');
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
    const aircraftNote = el('p', { class: 'fine', 'data-testid': 'air-attrib-note' }, 'Polls every ~10 s. Aircraft data: adsb.lol (ODbL) / adsb.fi');

    this.body.append(
      el('h3', {}, 'Overlays'),
      checkbox('Points of interest labels (OSM, uses Overpass)', s.showPois, (v) => set('showPois', v), 'set-pois'),
      checkbox('Sun & moon overlay', s.showSky, (v) => set('showSky', v), 'set-sky'),
      checkbox('Aircraft labels (ADS-B, uses adsb.lol)', s.showAircraft, (v) => set('showAircraft', v), 'set-aircraft'),
      aircraftNote,
      el('label', { class: 'row text' },
        el('span', {}, 'Aircraft proxy'),
        (() => {
          const i = el('input', { type: 'url', placeholder: 'https://…workers.dev (optional)', value: s.aircraftProxy, 'data-testid': 'set-air-proxy' });
          i.addEventListener('change', () => set('aircraftProxy', i.value.trim()));
          return i;
        })()),
      el('p', { class: 'fine' }, 'Aircraft needs a proxy — see proxy/README.md'),
      checkbox('Check OSM buildings within 2 km (uses Overpass)', s.buildings, (v) => set('buildings', v), 'set-buildings'),
      el('h3', {}, 'Compass & camera'),
      offset.row,
      calWrap,
      calText,
      el('button', { class: 'btn', 'data-testid': 'reset-cal', onclick: () => { set('headingOffset', 0); set('pitchOffset', 0); refresh(); } }, 'Reset heading & pitch offsets'),
      checkbox('Apply magnetic declination (magnetic → true north)', s.useDeclination, (v) => set('useDeclination', v), 'set-decl'),
      declText,
      slider('Eye height', 0.5, 50, 0.1, s.eyeHeight, (v) => `${v.toFixed(1)} m`, (v) => set('eyeHeight', v), 'set-eye').row,
      slider('Camera FOV (horizontal)', 40, 100, 1, s.fov, (v) => `${v}°`, (v) => set('fov', v), 'set-fov').row,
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
  }

  override show(): void {
    this.render();
    super.show();
  }
}

/** Secondary toolbar actions that do not fit on a phone-width toolbar. */
export class MoreSheet extends Sheet {
  readonly measure: HTMLButtonElement;
  constructor(onSettings: () => void, onTri: () => void, onMeasure: () => void) {
    super('More', 'more-sheet');
    const item = (testId: string, title: string, sub: string, fn: () => void) => {
      const b = el('button', { class: 'btn menu-item', 'data-testid': testId, onclick: () => { this.hide(); fn(); } },
        el('strong', {}, title), el('span', { class: 'fine' }, sub));
      return b;
    };
    this.measure = item('more-measure', 'Measure height', 'Height of an object at the current target distance', onMeasure);
    this.body.append(
      item('more-tri', 'Triangulate', 'Locate a distant target from two viewpoints', onTri),
      this.measure,
      item('settings-button', 'Settings', 'Overlays, compass, sun calibration, eye height', onSettings),
    );
  }
}
