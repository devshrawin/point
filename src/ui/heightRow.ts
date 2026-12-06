import './height.css';
import { el } from './dom';
import { floorToHeight, heightToFloor, type HeightEstimate } from '../sensors/height';
import type { Settings } from '../state/settings';

/** Settings row: "Height: Auto (~13th floor)" toggle plus a floor stepper used in manual mode. */
export function heightRow(s: Settings, getAuto: (() => HeightEstimate) | undefined, set: <K extends keyof Settings>(k: K, v: Settings[K]) => void): HTMLElement {
  const autoBox = el('input', { type: 'checkbox', 'data-testid': 'set-height-auto' });
  const note = el('span', { class: 'fine', 'data-testid': 'height-note' });
  const out = el('output', { 'aria-live': 'polite', 'data-testid': 'set-floor-out' });
  const minus = el('button', { class: 'btn', type: 'button', 'aria-label': 'Lower floor', 'data-testid': 'set-floor-down' }, '−');
  const plus = el('button', { class: 'btn', type: 'button', 'aria-label': 'Higher floor', 'data-testid': 'set-floor-up' }, '+');
  const stepper = el('div', { class: 'height-stepper' }, el('span', {}, 'Floor'), minus, out, plus);
  const render = (): void => {
    const auto = s.eyeHeightMode !== 'manual';
    autoBox.checked = auto;
    const est = getAuto?.();
    note.textContent = auto
      ? est && est.source === 'gps' && est.confidence !== 'none'
        ? est.floor > 0 ? `Auto (~floor ${est.floor}, ${est.heightM.toFixed(0)} m)` : 'Auto (ground level)'
        : 'Auto (waiting for GPS altitude)'
      : `Set manually (${s.eyeHeight.toFixed(1)} m)`;
    out.textContent = String(heightToFloor(s.eyeHeight));
    stepper.hidden = auto;
  };
  const setFloor = (f: number): void => {
    set('eyeHeight', floorToHeight(Math.min(150, Math.max(0, f))));
    render();
  };
  autoBox.addEventListener('change', () => {
    const est = getAuto?.();
    if (!autoBox.checked && s.eyeHeight < 3 && est && est.source === 'gps' && est.floor > 0) set('eyeHeight', floorToHeight(est.floor)); // start from the detected floor
    set('eyeHeightMode', autoBox.checked ? 'auto' : 'manual');
    render();
  });
  minus.addEventListener('click', () => setFloor(heightToFloor(s.eyeHeight) - 1));
  plus.addEventListener('click', () => setFloor(heightToFloor(s.eyeHeight) + 1));
  const root = el('div', { class: 'height-row' }, el('label', { class: 'row check' }, autoBox, el('span', {}, 'Height above ground: auto from GPS')), note, stepper);
  render();
  root.addEventListener('click', render); // sheet clicks refresh the live estimate
  return root;
}
