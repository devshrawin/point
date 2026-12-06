import { el } from './dom';

export function buildStartScreen(onStart: () => void): HTMLElement {
  const warnings: HTMLElement[] = [];
  if (!window.isSecureContext) {
    warnings.push(
      el('p', { class: 'warn', 'data-testid': 'warn-insecure' },
        'This page is not served over HTTPS. Camera, location and motion sensors are blocked by the browser. Open it via https:// (or localhost).'),
    );
  }
  if (/firefox|fxios/i.test(navigator.userAgent)) {
    warnings.push(
      el('p', { class: 'warn', 'data-testid': 'warn-firefox' },
        'Firefox does not provide absolute compass orientation, so the heading will not work. Use Safari (iOS) or Chrome (Android).'),
    );
  }
  return el(
    'section',
    { class: 'start', 'data-testid': 'start-screen' },
    el('div', { class: 'start-inner' },
      el('h1', {}, 'Point'),
      el('p', { class: 'lead' }, 'Aim your phone at something far away. Point works out where you are pointing and shows it on the map.'),
      ...warnings,
      el('ul', { class: 'perms' },
        el('li', {}, 'Camera: shows what you point at (never recorded or uploaded).'),
        el('li', {}, 'Location: your position (stays on your device).'),
        el('li', {}, 'Motion & orientation: compass heading and tilt.'),
      ),
      el('p', { class: 'fine' }, 'Needs HTTPS. Terrain data and map tiles are downloaded from public servers; nothing is sent to any Point server.'),
      el('button', { class: 'btn primary big', 'data-testid': 'start-button', onclick: onStart }, 'Start'),
    ),
  );
}
