/**
 * Shared building blocks for the bottom sheets (More, Settings, Saved pins, Horizon):
 * a sliding sheet shell (spring-ish slide up, swipe down / backdrop / Escape to close, focus trap)
 * and the dark iOS grouped-list pieces (section labels, groups, rows, coloured icon squares, switches, steppers).
 * Styles live in sheet.css; every class is prefixed `pt-` so the global style.css cannot leak in.
 */
import './sheet.css';
import { el } from './dom';
import { trapDialog, type DialogHandle } from './a11y';

// ---- icons (static SVG markup, copied from the approved prototype) ----
const chevron = '<svg width="7" height="12" viewBox="0 0 8 13" aria-hidden="true"><path d="M1.5 1.5 6.5 6.5l-5 5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const ICONS = {
  chevron,
  close: '<svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true"><path d="M1.5 1.5l8 8M9.5 1.5l-8 8" stroke="rgba(255,255,255,.75)" stroke-width="2" stroke-linecap="round"/></svg>',
  mountain: '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 19.5 9 8.5l3.6 5.6 2.1-3.1 6.8 8.5z" fill="#fff"/></svg>',
  building: '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="#fff"><path d="M5 21V4.5A1.5 1.5 0 0 1 6.5 3h8A1.5 1.5 0 0 1 16 4.5V9h2.5A1.5 1.5 0 0 1 20 10.5V21z"/></svg>',
  water: '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3s-6.5 7.1-6.5 11.5a6.5 6.5 0 0 0 13 0C18.5 10.1 12 3 12 3z" fill="#fff"/></svg>',
  town: '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="#fff"><path d="M3 21v-8l5-4 5 4v8zM14 21V7l4-3 3 3v14z" opacity=".95"/></svg>',
  plane: '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15.5v-2l-8-5V3.8a1.3 1.3 0 0 0-2.6 0v4.7l-8 5v2l8-2.5v5l-2 1.5V21l3.3-1 3.3 1v-1.5l-2-1.5v-5z" fill="#fff"/></svg>',
  reticle: '<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.5" fill="none" stroke="#fff" stroke-width="1.8"/><circle cx="12" cy="12" r="1.8" fill="#fff"/></svg>',
  pinOutline: '<svg width="22" height="24" viewBox="0 0 24 26" aria-hidden="true"><path d="M12 2.5a7.2 7.2 0 0 0-7.2 7.2c0 5.1 7.2 13.3 7.2 13.3s7.2-8.2 7.2-13.3A7.2 7.2 0 0 0 12 2.5z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="9.7" r="2.4" fill="currentColor"/></svg>',
  pinRed: '<svg width="18" height="20" viewBox="0 0 24 26" aria-hidden="true"><path d="M12 2.5a7.2 7.2 0 0 0-7.2 7.2c0 5.1 7.2 13.3 7.2 13.3s7.2-8.2 7.2-13.3A7.2 7.2 0 0 0 12 2.5z" fill="#ff453a"/><circle cx="12" cy="9.7" r="2.6" fill="#fff"/></svg>',
  pinWhite: '<svg width="16" height="18" viewBox="0 0 24 26" aria-hidden="true"><path d="M12 2.5a7.2 7.2 0 0 0-7.2 7.2c0 5.1 7.2 13.3 7.2 13.3s7.2-8.2 7.2-13.3A7.2 7.2 0 0 0 12 2.5z" fill="#fff"/><circle cx="12" cy="9.7" r="2.6" fill="#ff453a"/></svg>',
  map: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5l6-2.5 6 2.5 6-2.5v13.5l-6 2.5-6-2.5-6 2.5z"/><path d="M9 4v13.5M15 6.5V20"/></svg>',
  camera: '<svg width="26" height="24" viewBox="0 0 26 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5a2 2 0 0 1 2-2h3.2l1.6-2.5h6.4l1.6 2.5H21a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><circle cx="13" cy="13" r="3.8"/></svg>',
  sparkle: '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M10 3.2l1.7 4.9 4.9 1.7-4.9 1.7L10 16.4l-1.7-4.9-4.9-1.7 4.9-1.7z"/><path d="M17.6 13.2l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9z" opacity=".85"/></svg>',
  floors: '<svg width="18" height="18" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M5 21V4.5A1.5 1.5 0 0 1 6.5 3h8A1.5 1.5 0 0 1 16 4.5V9h2.5A1.5 1.5 0 0 1 20 10.5V21z" opacity=".95"/><g fill="#5e5ce6"><rect x="8" y="6" width="2" height="2"/><rect x="11.5" y="6" width="2" height="2"/><rect x="8" y="10" width="2" height="2"/><rect x="11.5" y="10" width="2" height="2"/><rect x="8" y="14" width="2" height="2"/><rect x="11.5" y="14" width="2" height="2"/><rect x="9.5" y="18" width="2.5" height="3"/></g></svg>',
  compass: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="#fff" stroke-width="2"/><path d="M15.5 8.5l-2 5-5 2 2-5z" fill="#fff"/></svg>',
  sun: '<svg width="18" height="18" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><g stroke="#fff" stroke-width="2" stroke-linecap="round"><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/></g></svg>',
  outline: '<svg width="20" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 19 8.5 8l3.5 5.5 2.5-3.5L22 19" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  label: '<svg width="18" height="18" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v6a2.5 2.5 0 0 1-2.5 2.5H13l-1 1.5L11 15H6.5A2.5 2.5 0 0 1 4 12.5z"/><circle cx="12" cy="20" r="1.6"/></svg>',
  planeSmall: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15.5v-2l-8-5V3.8a1.3 1.3 0 0 0-2.6 0v4.7l-8 5v2l8-2.5v5l-2 1.5V21l3.3-1 3.3 1v-1.5l-2-1.5v-5z" fill="#fff"/></svg>',
  gear: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v2.4M12 18.8v2.4M21.2 12h-2.4M5.2 12H2.8M18.5 5.5l-1.7 1.7M7.2 16.8l-1.7 1.7M18.5 18.5l-1.7-1.7M7.2 7.2 5.5 5.5" stroke-linecap="round"/></svg>',
  triangle: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19 12 5l8 14z" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="5" r="2" fill="#fff"/><circle cx="4" cy="19" r="2" fill="#fff"/><circle cx="20" cy="19" r="2" fill="#fff"/></svg>',
  ruler: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M8 6.5 12 3l4 3.5M8 17.5l4 3.5 4-3.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  photos: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="#fff" stroke-width="2"/><path d="M5 17l4.5-5 3.5 3.5 2.5-2.5L19 17z" fill="#fff"/><circle cx="16" cy="9" r="1.6" fill="#fff"/></svg>',
  sunset: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 16a5 5 0 0 1 10 0" fill="#fff"/><path d="M2.5 19.5h19M12 4v4M4.6 9.6l1.8 1.8M19.4 9.6l-1.8 1.8" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>',
  building2: '<svg width="18" height="18" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M4 21V5.5A1.5 1.5 0 0 1 5.5 4h7A1.5 1.5 0 0 1 14 5.5V21zM15 21V10h3.5A1.5 1.5 0 0 1 20 11.5V21z"/></svg>',
  link: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/></svg>',
  north: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l5 16-5-3.5L7 19z" fill="#fff"/></svg>',
  lens: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="#fff" stroke-width="2"/><circle cx="12" cy="12" r="3.5" fill="#fff"/></svg>',
} as const;
export type IconName = keyof typeof ICONS;

/** Inline SVG from the static icon set (trusted constants only). */
export function icon(name: IconName, cls = 'pt-svg'): HTMLSpanElement {
  const s = el('span', { class: cls, 'aria-hidden': 'true' });
  s.innerHTML = ICONS[name];
  return s;
}

/** Coloured rounded-square icon used at the start of a list row. */
export function iconBox(name: IconName, color: string): HTMLSpanElement {
  const s = icon(name, 'pt-ico');
  s.style.background = color;
  return s;
}

/** Uppercase section label above a group ("WHERE YOU ARE"). */
export const glabel = (text: string, id?: string): HTMLHeadingElement => el('h3', { class: 'pt-glabel', ...(id ? { id } : {}) }, text);

/** Rounded inset group that holds rows. */
export const group = (...rows: (Node | null | false | undefined)[]): HTMLDivElement => el('div', { class: 'pt-group' }, ...rows);

/** Small grey text below a group. */
export const footnote = (text: string, attrs: Record<string, string> = {}): HTMLParagraphElement => el('p', { class: 'pt-foot', ...attrs }, text);

/** Title + optional subtitle block for a row. */
export function rowText(title: string | Node, sub?: string | Node | null): HTMLDivElement {
  return el('div', { class: 'pt-grow' }, el('div', { class: 'pt-t' }, title), sub ? el('div', { class: 'pt-s' }, sub) : null);
}

/** Plain row container (icon? + content + trailing). */
export function row(...children: (Node | null | false | undefined)[]): HTMLDivElement {
  const r = el('div', { class: 'pt-row' }, ...children);
  if (!children.some((c) => c instanceof HTMLElement && c.classList.contains('pt-ico'))) r.classList.add('pt-ni');
  return r;
}

export interface SwitchRow {
  row: HTMLLabelElement;
  input: HTMLInputElement;
  sub: HTMLDivElement;
  set(on: boolean): void;
}

/** iOS-style switch row. The whole row is a <label>, so tapping anywhere toggles; the input keeps checkbox semantics (role=switch). */
export function switchRow(o: { title: string; sub?: string; icon?: [IconName, string]; checked: boolean; testId: string; onChange(v: boolean): void }): SwitchRow {
  const input = el('input', { type: 'checkbox', role: 'switch', class: 'pt-switch-input', 'data-testid': o.testId });
  input.checked = o.checked;
  input.addEventListener('change', () => o.onChange(input.checked));
  const sub = el('div', { class: 'pt-s' }, o.sub ?? '');
  sub.hidden = !o.sub;
  const r = el('label', { class: 'pt-row' },
    o.icon ? iconBox(o.icon[0], o.icon[1]) : null,
    el('div', { class: 'pt-grow' }, el('div', { class: 'pt-t' }, o.title), sub),
    el('span', { class: 'pt-switch' }, input, el('span', { class: 'pt-switch-ui', 'aria-hidden': 'true' })),
  );
  if (!o.icon) r.classList.add('pt-ni');
  return {
    row: r,
    input,
    sub,
    set(on) {
      if (input.checked !== on) input.checked = on;
    },
  };
}

/** Tappable list row with a chevron (navigates somewhere). */
export function navRow(o: { title: string; sub?: string; icon?: [IconName, string]; testId?: string; value?: string; onClick(): void }): HTMLButtonElement {
  const b = el('button', { type: 'button', class: 'pt-row pt-navrow', ...(o.testId ? { 'data-testid': o.testId } : {}), onclick: () => o.onClick() },
    o.icon ? iconBox(o.icon[0], o.icon[1]) : null,
    rowText(o.title, o.sub),
    o.value ? el('span', { class: 'pt-val' }, o.value) : null,
    icon('chevron', 'pt-chev'),
  );
  if (!o.icon) b.classList.add('pt-ni');
  return b;
}

/** Only write when changed: refresh() runs at a few Hz and must not dirty layout for nothing. */
export function setText(node: Node, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}
export function setAttr(node: Element, name: string, value: string | null): void {
  if (value === null) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
export function setHidden(node: HTMLElement, hidden: boolean): void {
  if (node.hidden !== hidden) node.hidden = hidden;
}

// ---- sheet shell ----

export interface ShellOptions {
  /** data-testid on the root (backdrop) element. */
  testId?: string;
  /** Extra class on the root. */
  className?: string;
  /** id of the element that names the dialog. */
  labelledBy: string;
  /** Called after the sheet started closing (any reason: button, swipe, backdrop, Escape). */
  onHide?: () => void;
}

export interface Shell {
  /** Backdrop + positioning element; carries `.hidden` while closed. */
  root: HTMLElement;
  /** The role=dialog panel. Append the grab handle, header and content to it. */
  panel: HTMLElement;
  show(): void;
  hide(): void;
  isOpen(): boolean;
  refocus(): void;
}

const CLOSE_MS = 420;

/**
 * A bottom sheet: slides up on show() (fade with reduced motion), closes on backdrop tap, Escape,
 * or a downward swipe on the handle/header (or anywhere while the content is scrolled to the top).
 * While closed the root has the `hidden` class (the closing animation still plays via `.closing`).
 */
export function createShell(o: ShellOptions): Shell {
  const panel = el('div', { class: 'pt-sheet-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': o.labelledBy });
  const root = el('div', { class: `pt-sheet hidden ${o.className ?? ''}`.trim(), ...(o.testId ? { 'data-testid': o.testId } : {}) }, panel);
  root.setAttribute('aria-hidden', 'true');
  let open = false;
  let dialog: DialogHandle | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const hide = (): void => {
    if (!open) return;
    open = false;
    root.classList.remove('open');
    root.classList.add('hidden', 'closing');
    root.setAttribute('aria-hidden', 'true');
    dialog?.release();
    dialog = null;
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => root.classList.remove('closing'), CLOSE_MS);
    o.onHide?.();
  };
  const show = (): void => {
    if (open) return;
    open = true;
    clearTimeout(closeTimer);
    root.classList.remove('hidden', 'closing');
    root.removeAttribute('aria-hidden');
    panel.style.transform = '';
    void panel.offsetHeight; // one forced style flush so the slide starts from the closed position
    root.classList.add('open');
    dialog = trapDialog(panel, hide);
    panel.scrollTop = 0; // focusing the first control must not leave the sheet scrolled
  };

  // Backdrop tap closes (only a tap that starts and ends on the backdrop itself).
  let downOnBackdrop = false;
  root.addEventListener('pointerdown', (e) => (downOnBackdrop = e.target === root));
  root.addEventListener('click', (e) => {
    if (e.target === root && downOnBackdrop) hide();
    downOnBackdrop = false;
  });

  attachSwipe(panel, hide);

  return { root, panel, show, hide, isOpen: () => open, refocus: () => dialog?.refocus() };
}

const NO_DRAG = 'input[type="range"],input[type="text"],input[type="url"],input[type="password"],select,textarea,.pt-hz-canvas,canvas';

/** Swipe down to dismiss. Touch for iOS; mouse drag on the handle/header for desktop. */
function attachSwipe(panel: HTMLElement, close: () => void): void {
  let tracking = false;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let dy = 0;
  let t0 = 0;
  let fromZone = false;
  const inZone = (t: EventTarget | null): boolean => t instanceof Element && t.closest('.pt-grab, .pt-sheet-head') !== null;

  const begin = (x: number, y: number, target: EventTarget | null): void => {
    if (target instanceof Element && target.closest(NO_DRAG)) return;
    fromZone = inZone(target);
    if (!fromZone && panel.scrollTop > 0) return;
    tracking = true;
    dragging = false;
    startX = x;
    startY = y;
    dy = 0;
    t0 = performance.now();
  };
  /** Returns true when the gesture is ours (caller should preventDefault). */
  const move = (x: number, y: number): boolean => {
    if (!tracking) return false;
    const ddy = y - startY;
    if (!dragging) {
      if (Math.abs(ddy) < 8 && Math.abs(x - startX) < 8) return false;
      if (ddy <= 0 || Math.abs(x - startX) > Math.abs(ddy) || (!fromZone && panel.scrollTop > 0)) {
        tracking = false;
        return false;
      }
      dragging = true;
      panel.classList.add('pt-dragging');
    }
    dy = Math.max(0, ddy);
    panel.style.transform = `translate3d(0,${dy}px,0)`;
    return true;
  };
  const end = (): void => {
    if (!tracking) return;
    tracking = false;
    if (!dragging) return;
    dragging = false;
    panel.classList.remove('pt-dragging');
    const v = dy / Math.max(1, performance.now() - t0);
    panel.style.transform = '';
    if (dy > 110 || (dy > 30 && v > 0.5)) close();
  };

  panel.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return void (tracking = false);
    begin(e.touches[0].clientX, e.touches[0].clientY, e.target);
  }, { passive: true });
  panel.addEventListener('touchmove', (e) => {
    if (e.touches.length === 1 && move(e.touches[0].clientX, e.touches[0].clientY) && e.cancelable) e.preventDefault();
  }, { passive: false });
  panel.addEventListener('touchend', end);
  panel.addEventListener('touchcancel', end);

  // A mouse drag on the header must not also "click" the control it started on.
  let swallowClick = false;
  panel.addEventListener('click', (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, { capture: true });
  panel.addEventListener('pointerdown', (e) => {
    swallowClick = false;
    if (e.pointerType !== 'mouse' || e.button !== 0 || !inZone(e.target)) return;
    begin(e.clientX, e.clientY, e.target);
    const mv = (ev: PointerEvent): void => void move(ev.clientX, ev.clientY);
    const up = (): void => {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      swallowClick = dragging;
      end();
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  });
}

/** Standard sheet header: grab handle, big title, blue "Done". */
export function standardHead(title: string, titleId: string, onDone: () => void): HTMLElement[] {
  return [
    el('div', { class: 'pt-grab', 'aria-hidden': 'true' }),
    el('div', { class: 'pt-sheet-head' },
      el('h2', { id: titleId, class: 'pt-title' }, title),
      el('button', { type: 'button', class: 'pt-done', onclick: onDone }, 'Done'),
    ),
  ];
}
