import './start.css';
import { el } from './dom';

const ICON = (path: string): SVGSVGElement => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'feat-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = path;
  return svg;
};
const I_AIM = '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 1v6M12 17v6M1 12h6M17 12h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
const I_MAP = '<path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="10" r="2.6" fill="currentColor"/>';
const I_PLANE = '<path d="M21 15v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V8l-8 5v2l8-2.5V18l-2 1.5V21l3.5-1 3.5 1v-1.5L13 18v-5.5z" fill="currentColor"/>';

function feature(icon: SVGSVGElement, title: string, text: string): HTMLElement {
  return el('li', { class: 'feat' }, icon, el('div', {}, el('strong', {}, title), el('span', {}, text)));
}

export function buildStartScreen(onStart: () => void): HTMLElement {
  const warnings: HTMLElement[] = [];
  const insecure = !window.isSecureContext;
  if (insecure) {
    warnings.push(
      el('p', { class: 'warn', 'data-testid': 'warn-insecure', role: 'alert' },
        '⚠ This page is not secure, so your browser blocks the camera, location and motion. Open Point from its https:// address to start.'),
    );
  }
  if (/firefox|fxios/i.test(navigator.userAgent)) {
    warnings.push(
      el('p', { class: 'warn', 'data-testid': 'warn-firefox', role: 'alert' },
        '⚠ Firefox cannot read the compass, so Point will not know where you are pointing. Use Safari on iPhone or Chrome on Android.'),
    );
  }
  return el(
    'section',
    { class: 'start', 'data-testid': 'start-screen' },
    el('div', { class: 'start-inner' },
      el('div', { class: 'start-logo', 'aria-hidden': 'true' }, ICON(I_AIM)),
      el('h1', {}, 'Point'),
      el('p', { class: 'lead' }, 'Aim your phone at anything. See it on the map.'),
      ...warnings,
      el('ul', { class: 'feats' },
        feature(ICON(I_AIM), 'How far is it?', 'Point at something and see its distance.'),
        feature(ICON(I_MAP), 'See it on the map', 'Save spots, get directions, share them.'),
        feature(ICON(I_PLANE), 'Look up too', 'Peaks, planes, the sun and the moon.'),
      ),
      el('button', { class: 'btn primary big', 'data-testid': 'start-button', onclick: onStart, ...(insecure ? { disabled: '', 'aria-disabled': 'true' } : {}) }, 'Start'),
      el('p', { class: 'fine notes' }, 'Point will ask to use your camera, motion and location. Works best outdoors.'),
      // Truthful against the code: POIs/buildings are fetched from Overpass with the position in the query,
      // Identify (optional, off until enabled) sends one JPEG and a coarse position only when tapped, and
      // nothing is uploaded to a Point server (pins and settings live in localStorage only).
      el('p', { class: 'fine notes', 'data-testid': 'privacy-line' }, 'Camera and motion stay on your phone. Your location is sent to public map servers to find nearby places; Point keeps no location history. The optional Identify feature sends one photo only when you tap it.'),
    ),
  );
}
