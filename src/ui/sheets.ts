import { createSunCalibrateButton, moonPath, sunPath, type PathPoint, type UiPose } from '../features/sky';
import { createHorizonStrip, skylinePeaks, sunriseText, terrainSunrise, type HorizonProfile, type HorizonStrip } from '../features/horizon';
import type { Poi } from '../features/ar';
import { compassPoint, formatDistance, el } from './dom';
import { disclosure } from './disclosure';
import { normalizeHelperUrl } from '../features/aircraft';
import { createIdentifyProviderSection, identifyHint } from '../features/identify/settingsUi';
import { heightRow } from './heightRow';
import type { HeightEstimate } from '../sensors/height';
import type { LockedPin } from '../state/locks';
import type { Settings } from '../state/settings';
import { createShell, footnote, glabel, group, icon, iconBox, row, rowText, standardHead, switchRow, type IconName, type Shell } from './sheetKit';

let sheetSeq = 0;

/** A titled bottom sheet (dark grouped-list style) with a blue "Done" button. Root carries `.hidden` while closed. */
export class Sheet {
  readonly root: HTMLElement;
  protected readonly body = el('div', { class: 'pt-sheet-body' });
  private readonly shell: Shell;

  constructor(title: string, testId: string) {
    const titleId = `sheet-title-${++sheetSeq}`;
    this.shell = createShell({ testId, labelledBy: titleId, onHide: () => this.onHidden() });
    this.shell.panel.append(...standardHead(title, titleId, () => this.hide()), this.body);
    this.root = this.shell.root;
  }
  show(): void {
    this.shell.show();
  }
  hide(): void {
    if (this.shell.isOpen()) this.shell.hide();
    else this.onHidden();
  }
  isOpen(): boolean {
    return this.shell.isOpen();
  }
  /** Runs once whenever the sheet closes (also on swipe, backdrop tap and Escape). */
  protected onHidden(): void {
    /* subclasses */
  }
  /** Call after replacing the body content while open, so focus does not fall to <body>. */
  protected refocus(): void {
    if (this.shell.panel.contains(document.activeElement)) return;
    this.shell.refocus();
  }
}

interface SliderHandle {
  row: HTMLElement;
  set(v: number): void;
}

function slider(label: string, min: number, max: number, step: number, value: number, fmt: (v: number) => string, onInput: (v: number) => void, testId: string): SliderHandle {
  const out = el('output', { text: fmt(value), 'aria-hidden': 'true' });
  const input = el('input', { type: 'range', class: 'pt-range', 'aria-label': label, min, max, step, value, 'aria-valuetext': fmt(value), 'data-testid': testId });
  const paint = (v: number): void => {
    out.textContent = fmt(v);
    input.setAttribute('aria-valuetext', fmt(v));
    input.style.setProperty('--pct', `${((v - min) / (max - min)) * 100}%`);
  };
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    paint(v);
    onInput(v);
  });
  paint(value);
  return {
    // div, not label: the <output> would be the first labelable element and steal the label.
    row: el('div', { class: 'pt-row pt-col pt-ni' }, el('span', { class: 'pt-slider-head' }, el('span', { class: 'pt-t' }, label), out), input),
    set(v) {
      input.value = String(v);
      paint(v);
    },
  };
}

const sw = (title: string, checked: boolean, onChange: (v: boolean) => void, testId: string, sub?: string, ic?: [IconName, string]): HTMLElement =>
  switchRow({ title, sub, checked, onChange, testId, icon: ic }).row;

export interface SettingsHooks {
  /** RAW pose (no user heading/pitch offset) for sun calibration. */
  getSunPose(): UiPose;
  /** Current auto height estimate (GPS), for the Height row. */
  getAutoHeight?: () => HeightEstimate;
}

export class SettingsSheet extends Sheet {
  /** Advanced starts collapsed every time the sheet is opened. */
  private collapseAdvanced: () => void = () => undefined;
  protected override onHidden(): void {
    this.collapseAdvanced();
    this.root.classList.remove('calibrating');
  }

  constructor(s: Settings, declination: () => number, onChange: (s: Settings) => void, hooks: SettingsHooks) {
    super('Settings', 'settings-sheet');
    const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
      s[k] = v;
      onChange(s);
    };
    const declText = footnote('', { 'data-testid': 'decl-text' });
    const calText = el('div', { class: 'pt-s', 'data-testid': 'cal-text' });
    const refresh = () => {
      declText.textContent = `Right now that is ${declination().toFixed(1)}° (World Magnetic Model).`;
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
    const aircraftNote = footnote('Aircraft data: adsb.lol (ODbL) / adsb.fi, refreshed about every 10 s. Needs a helper address (see Advanced).', { 'data-testid': 'air-attrib-note' });

    const aiNote = footnote('', { 'data-testid': 'ai-note' });
    const aiHint = (): void => {
      aiNote.textContent = identifyHint(s);
      aiNote.hidden = !aiNote.textContent;
    };
    aiHint();
    this.root.addEventListener('change', aiHint);

    const proxyInput = el('input', { type: 'url', class: 'pt-input', placeholder: 'https://…workers.dev (optional)', value: s.aircraftProxy, 'data-testid': 'set-air-proxy', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    const proxyErr = footnote('', { 'data-testid': 'set-air-proxy-error', role: 'alert' });
    proxyErr.hidden = true;
    /** Normalise (adds https://, drops trailing slash / query) and save; junk shows an inline error and is not saved. */
    const commitProxy = (): void => {
      const norm = normalizeHelperUrl(proxyInput.value);
      let ok = true;
      if (norm) {
        try {
          const u = new URL(norm);
          ok = (u.protocol === 'https:' || u.protocol === 'http:') && /^[^.\s]+(\.[^.\s]+)+$|^localhost$|^\d+\.\d+\.\d+\.\d+$/i.test(u.hostname);
        } catch {
          ok = false;
        }
      }
      proxyErr.hidden = ok;
      proxyInput.setAttribute('aria-invalid', String(!ok));
      if (!ok) {
        proxyErr.textContent = 'That does not look like a web address. Paste the https://… link from your helper.';
        return;
      }
      if (proxyInput.value !== norm) proxyInput.value = norm;
      if (norm !== s.aircraftProxy) set('aircraftProxy', norm);
    };
    proxyInput.addEventListener('change', commitProxy);
    // Leaving the sheet by swipe / tap outside may not fire "change": save when the field loses focus too.
    proxyInput.addEventListener('blur', commitProxy);

    const advanced = el('div', { class: 'pt-disc-body', 'data-testid': 'advanced-settings' },
      glabel('Helper'),
      group(el('label', { class: 'pt-row pt-col pt-ni' }, el('span', { class: 'pt-t' }, 'Helper address (aircraft & AI)'), proxyInput)),
      proxyErr,
      footnote('Aircraft and "What\'s that?" need your own helper (a small proxy): see proxy/README.md.'),
      glabel('"What\'s that?" AI'),
      createIdentifyProviderSection(s, set),
      aiNote,
      glabel('Buildings'),
      group(sw('Aim at buildings', s.buildings, (v) => set('buildings', v), 'set-buildings', 'Looks up buildings on OpenStreetMap so a building in your way is what you hit, not the ground behind it.', ['building2', '#8e8e93'])),
      glabel('Compass fine-tuning'),
      group(
        offset.row,
        row(rowText('Current nudges', calText)),
        el('button', { type: 'button', class: 'pt-row pt-ni pt-actrow', 'data-testid': 'reset-cal', onclick: () => { set('headingOffset', 0); set('pitchOffset', 0); refresh(); } }, 'Reset compass nudges'),
        sw('Correct for true north', s.useDeclination, (v) => set('useDeclination', v), 'set-decl', 'Compasses point to magnetic north; this turns it to true north.', ['north', '#ff453a']),
      ),
      declText,
      glabel('Camera'),
      group(slider('Camera zoom', 40, 100, 1, s.fov, (v) => `${v}°`, (v) => set('fov', v), 'set-fov').row),
      footnote('If labels drift sideways when you turn, adjust this until they stay on the right things.'),
    );
    const adv = disclosure({ label: 'Advanced', content: advanced, testId: 'advanced-toggle', class: 'pt-disc' });
    this.collapseAdvanced = () => adv.setOpen(false);

    this.body.append(
      glabel('Show in view'),
      group(
        sw('Nearby place names', s.showPois, (v) => set('showPois', v), 'set-pois', 'Peaks, villages and landmarks', ['label', '#0a84ff']),
        sw('Sun & moon', s.showSky, (v) => set('showSky', v), 'set-sky', undefined, ['sun', '#ffcc00']),
        sw('Mountain outlines', s.showSkyline, (v) => set('showSkyline', v), 'set-skyline', 'Drawn from terrain data', ['outline', '#34c759']),
        sw('Aircraft', s.showAircraft, (v) => set('showAircraft', v), 'set-aircraft', 'Live planes nearby', ['planeSmall', '#5ac8fa']),
      ),
      aircraftNote,
      glabel('Ask AI'),
      group(sw('"What\'s that?" button', s.aiIdentify, (v) => { set('aiIdentify', v); aiHint(); }, 'set-ai', 'Asks an AI what you are looking at', ['sparkle', '#bf5af2'])),
      footnote('Sends a photo and your location to your helper or to Google (Gemini).'),
      glabel('Where you are'),
      heightRow(s, hooks.getAutoHeight, set),
      glabel('Compass'),
      el('div', { class: 'pt-group pt-cal-group' },
        row(iconBox('compass', '#ff9f0a'), rowText('Names in the wrong place?', 'Line up the compass with the sun')),
        calWrap,
      ),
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

const METHOD_WORDS: Record<LockedPin['method'], string> = {
  terrain: 'on terrain',
  building: 'on a building',
  none: 'rough',
  manual: 'set by hand',
  poi: 'named place',
  triangulate: 'from two spots',
  shared: 'shared',
};

export class LocksSheet extends Sheet {
  constructor(
    private readonly getLocks: () => LockedPin[],
    private readonly a: LocksActions,
  ) {
    super('Saved pins', 'locks-sheet');
  }

  render(): void {
    const locks = this.getLocks();
    const a = this.a;
    this.body.replaceChildren(
      locks.length === 0
        ? el('div', { class: 'pt-empty', 'data-testid': 'locks-empty' }, el('span', { class: 'pt-empty-ic' }, icon('pinOutline')), el('p', {}, 'No saved pins yet. Aim at something and tap Save pin.'))
        : el('ul', { class: 'pt-pins', 'data-testid': 'locks-list' },
            ...[...locks].reverse().map((l) => {
              const details = [
                l.method === 'shared' ? null : `${formatDistance(l.distance)} · ${Math.round(l.bearing)}° ${compassPoint(l.bearing)}`,
                METHOD_WORDS[l.method] ?? l.method,
                l.elevation === null ? null : `${Math.round(l.elevation).toLocaleString('en-US')} m high`,
              ].filter(Boolean).join(' · ');
              return el('li', { class: 'pt-pin', 'data-testid': 'lock-item' },
                el('div', { class: 'pt-row' },
                  icon('pinWhite', 'pt-ico pt-pin-ic'),
                  el('div', { class: 'pt-grow' },
                    el('div', { class: 'pt-t' }, l.name ?? `Pin from ${new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
                    el('div', { class: 'pt-s' }, details),
                    el('div', { class: 'pt-coord' }, `${l.lat.toFixed(5)}, ${l.lon.toFixed(5)}`),
                  ),
                ),
                el('div', { class: 'pt-pin-acts' },
                  el('button', { type: 'button', class: 'pt-btn', 'data-testid': 'pin-show', onclick: () => { a.onShow(l); this.hide(); } }, 'Show'),
                  el('button', { type: 'button', class: 'pt-btn pt-blue', 'data-testid': 'pin-navigate', onclick: () => { a.onNavigate(l); this.hide(); } }, 'Navigate'),
                  el('button', { type: 'button', class: 'pt-btn', 'data-testid': 'pin-share', onclick: () => a.onShare(l) }, 'Share'),
                  el('button', { type: 'button', class: 'pt-btn pt-danger', 'data-testid': 'pin-delete', 'aria-label': 'Delete pin', onclick: () => a.onDelete(l.id) }, 'Delete'),
                ),
              );
            }),
          ),
      ...(locks.length > 0
        ? [
            glabel('Export & tidy up'),
            group(
              el('button', { type: 'button', class: 'pt-row pt-ni pt-actrow', 'data-testid': 'export-geojson', onclick: () => a.onExport('geojson') }, 'Export as GeoJSON'),
              el('button', { type: 'button', class: 'pt-row pt-ni pt-actrow', 'data-testid': 'export-kml', onclick: () => a.onExport('kml') }, 'Export as KML (Google Earth)'),
              (() => {
                // Two taps: the first arms the button, the second (within 4 s) deletes everything.
                let armed: ReturnType<typeof setTimeout> | undefined;
                const b = el('button', { type: 'button', class: 'pt-row pt-ni pt-actrow pt-danger', 'data-testid': 'pins-clear', onclick: () => {
                  if (armed === undefined) {
                    b.textContent = `Tap again to delete all ${locks.length} pins`;
                    armed = setTimeout(() => { armed = undefined; b.textContent = 'Delete all pins'; }, 4000);
                    return;
                  }
                  clearTimeout(armed);
                  a.onClear();
                } }, 'Delete all pins');
                return b;
              })(),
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
    const status = el('p', { class: 'pt-hz-status', 'data-testid': 'hz-status' }, 'Working out your horizon…');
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

  protected override onHidden(): void {
    this.run++;
    this.cleanup();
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
    const sunrise = el('p', { class: 'pt-foot pt-hz-sunrise', 'data-testid': 'hz-sunrise', text: sunriseText(terrainSunrise(h, date)) });
    let span = 180;
    const toggle = el('button', { type: 'button', class: 'pt-btn pt-blue', 'data-testid': 'hz-span', onclick: () => {
      span = span === 180 ? 360 : 180;
      toggle.textContent = span === 180 ? 'Show full 360°' : 'Show forward view';
      draw();
    } }, 'Show full 360°');
    this.body.replaceChildren(holder, sunrise, footnote(`Skyline from your position, ${h.missing > 0 ? 'partly estimated (some elevation data missing), ' : ''}terrain only (no trees or buildings).`), el('div', { class: 'pt-btnrow' }, toggle));
    const strip = createHorizonStrip(holder);
    this.strip = strip;
    const peaks = skylinePeaks(h, this.hooks.getView().pois).map((p) => p.poi);
    const draw = (): void => strip.update(h, this.hooks.getView().heading, { sunPath: sun, moonPath: moon, pois: peaks, date, spanDeg: span });
    draw();
    this.timer = setInterval(draw, 500);
  }
}
