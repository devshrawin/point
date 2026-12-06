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
          el('button', { class: 'btn', 'aria-label': 'Close', onclick: () => this.hide() }, 'Done'),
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

function slider(label: string, min: number, max: number, step: number, value: number, fmt: (v: number) => string, onInput: (v: number) => void, testId: string): HTMLElement {
  const out = el('output', { text: fmt(value) });
  const input = el('input', { type: 'range', min, max, step, value, 'data-testid': testId });
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    out.textContent = fmt(v);
    onInput(v);
  });
  return el('label', { class: 'row' }, el('span', {}, label), input, out);
}

function checkbox(label: string, checked: boolean, onChange: (v: boolean) => void, testId: string): HTMLElement {
  const input = el('input', { type: 'checkbox', checked, 'data-testid': testId });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'row check' }, input, el('span', {}, label));
}

export class SettingsSheet extends Sheet {
  constructor(s: Settings, declination: () => number, onChange: (s: Settings) => void) {
    super('Settings', 'settings-sheet');
    const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
      s[k] = v;
      onChange(s);
    };
    const declText = el('p', { class: 'fine' });
    const refresh = () => (declText.textContent = `Current declination: ${declination().toFixed(1)}° (WMM)`);
    this.root.addEventListener('click', refresh);
    refresh();
    this.body.append(
      slider('Heading offset', -30, 30, 0.5, s.headingOffset, (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}°`, (v) => set('headingOffset', v), 'set-offset'),
      // TODO: "Calibrate on sun" helper: compute the sun's azimuth (SunCalc) and set the offset
      // so the on-screen heading matches while the user aims at the sun.
      el('button', { class: 'btn', disabled: true, title: 'Not implemented yet' }, 'Calibrate on sun (coming soon)'),
      checkbox('Apply magnetic declination (magnetic → true north)', s.useDeclination, (v) => set('useDeclination', v), 'set-decl'),
      declText,
      slider('Eye height', 0.5, 50, 0.1, s.eyeHeight, (v) => `${v.toFixed(1)} m`, (v) => set('eyeHeight', v), 'set-eye'),
      checkbox('Check OSM buildings within 2 km (uses Overpass)', s.buildings, (v) => set('buildings', v), 'set-buildings'),
      slider('Camera FOV (horizontal)', 40, 100, 1, s.fov, (v) => `${v}°`, (v) => set('fov', v), 'set-fov'),
    );
  }
}

export class LocksSheet extends Sheet {
  constructor(
    private readonly getLocks: () => LockedPin[],
    private readonly onDelete: (id: string) => void,
    private readonly onShow: (p: LockedPin) => void,
    private readonly onClear: () => void,
  ) {
    super('Locked pins', 'locks-sheet');
  }

  render(): void {
    const locks = this.getLocks();
    this.body.replaceChildren(
      locks.length === 0
        ? el('p', { class: 'fine', 'data-testid': 'locks-empty' }, 'No pins yet. Tap Lock while aiming at something.')
        : el('ul', { class: 'locks', 'data-testid': 'locks-list' },
            ...[...locks].reverse().map((l) =>
              el('li', { 'data-testid': 'lock-item' },
                el('div', { class: 'lock-text' },
                  el('strong', {}, new Date(l.ts).toLocaleTimeString()),
                  el('span', {}, `${formatDistance(l.distance)} · ${Math.round(l.bearing)}° · ${l.method}${l.elevation === null ? '' : ` · ${Math.round(l.elevation)} m`}`),
                  el('span', { class: 'fine' }, `${l.lat.toFixed(5)}, ${l.lon.toFixed(5)}`),
                ),
                el('button', { class: 'btn', onclick: () => { this.onShow(l); this.hide(); } }, 'Show'),
                el('button', { class: 'btn', 'aria-label': 'Delete pin', onclick: () => this.onDelete(l.id) }, '✕'),
              ),
            ),
          ),
      ...(locks.length > 0 ? [el('button', { class: 'btn', onclick: this.onClear }, 'Clear all')] : []),
    );
  }

  override show(): void {
    this.render();
    super.show();
  }
}
