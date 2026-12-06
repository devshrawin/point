import './height.css';
import { el } from './dom';
import { floorToHeight, heightToFloor, type HeightEstimate } from '../sensors/height';
import type { Settings } from '../state/settings';
import { group, rowText, switchRow } from './sheetKit';

const MAX_FLOOR = 150;

/** Plain-language line for the current height ("On floor 13 · 40 m up", "On the ground"). */
function floorWords(floor: number, heightM: number): string {
  return floor > 0 ? `On floor ${floor} · ${Math.round(heightM)} m up` : 'On the ground';
}

/** Settings "Where you are" group: auto-from-GPS switch plus a floor stepper used in manual mode. */
export function heightRow(s: Settings, getAuto: (() => HeightEstimate) | undefined, set: <K extends keyof Settings>(k: K, v: Settings[K]) => void): HTMLElement {
  const autoSw = switchRow({
    title: 'Work out my floor from GPS',
    sub: ' ',
    icon: ['floors', '#5e5ce6'],
    checked: s.eyeHeightMode !== 'manual',
    testId: 'set-height-auto',
    onChange: (on) => {
      const est = getAuto?.();
      if (!on && s.eyeHeight < 3 && est && est.source === 'gps' && est.floor > 0) set('eyeHeight', floorToHeight(est.floor)); // start from the detected floor
      set('eyeHeightMode', on ? 'auto' : 'manual');
      render();
    },
  });
  const note = autoSw.sub;
  note.setAttribute('data-testid', 'height-note');
  const manualSub = el('span', {});
  const out = el('output', { 'aria-live': 'polite', 'data-testid': 'set-floor-out' });
  const minus = el('button', { type: 'button', 'aria-label': 'Lower floor', 'data-testid': 'set-floor-down' }, '−');
  const plus = el('button', { type: 'button', 'aria-label': 'Higher floor', 'data-testid': 'set-floor-up' }, '+');
  const stepper = el('div', { class: 'pt-row pt-height-step' },
    rowText('Floor', manualSub),
    el('div', { class: 'pt-stepper height-stepper', role: 'group', 'aria-label': 'Floor' }, minus, out, plus),
  );
  stepper.classList.add('pt-ni');

  const render = (): void => {
    const auto = s.eyeHeightMode !== 'manual';
    autoSw.set(auto);
    const est = getAuto?.();
    note.textContent = auto
      ? est && est.source === 'gps' && est.confidence !== 'none'
        ? `${floorWords(est.floor, est.heightM)}${est.confidence === 'low' ? ' (best guess)' : ''}`
        : 'Waiting for GPS height…'
      : `Off: you set it below (${s.eyeHeight.toFixed(1)} m)`;
    const f = heightToFloor(s.eyeHeight);
    out.textContent = String(f);
    manualSub.textContent = `${floorWords(f, s.eyeHeight)} · used to correct distances`;
    minus.disabled = f <= 0;
    plus.disabled = f >= MAX_FLOOR;
    stepper.hidden = auto;
  };
  const setFloor = (f: number): void => {
    set('eyeHeight', floorToHeight(Math.min(MAX_FLOOR, Math.max(0, f))));
    render();
  };
  minus.addEventListener('click', () => setFloor(heightToFloor(s.eyeHeight) - 1));
  plus.addEventListener('click', () => setFloor(heightToFloor(s.eyeHeight) + 1));
  const root = group(autoSw.row, stepper);
  root.classList.add('height-row');
  render();
  // Sheet clicks refresh the live estimate (not a direct click on the switch: that would undo the toggle before 'change').
  root.addEventListener('click', (e) => {
    if (e.target !== autoSw.input) render();
  });
  return root;
}
