import { el } from './dom';

/** Sliders that stand in for the compass and tilt sensors (desktop, tests, or no sensors). */
export function buildDebugPanel(onChange: (heading: number, pitch: number) => void): { root: HTMLElement; setPos(lat: number, lon: number): void } {
  const posOut = el('div', { class: 'fine', 'data-testid': 'debug-pos', text: 'pos: --' });
  const hOut = el('output', { 'data-testid': 'debug-heading-out', text: '0°' });
  const pOut = el('output', { 'data-testid': 'debug-pitch-out', text: '0°' });
  const h = el('input', { type: 'range', min: 0, max: 359, step: 1, value: 0, 'data-testid': 'debug-heading' });
  const p = el('input', { type: 'range', min: -90, max: 90, step: 0.5, value: 0, 'data-testid': 'debug-pitch' });
  const fire = () => {
    hOut.textContent = `${h.value}°`;
    pOut.textContent = `${p.value}°`;
    onChange(parseFloat(h.value), parseFloat(p.value));
  };
  h.addEventListener('input', fire);
  p.addEventListener('input', fire);
  const root = el(
    'div',
    { class: 'debug', 'data-testid': 'debug-panel' },
    el('div', { class: 'fine' }, 'Debug: no compass. Use sliders; tap the map to set position.'),
    el('label', { class: 'row' }, el('span', {}, 'Heading'), h, hOut),
    el('label', { class: 'row' }, el('span', {}, 'Pitch'), p, pOut),
    posOut,
  );
  return { root, setPos: (lat, lon) => (posOut.textContent = `pos: ${lat.toFixed(5)}, ${lon.toFixed(5)}`) };
}
