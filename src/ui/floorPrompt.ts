/**
 * One friendly, non-blocking "What floor are you on?" card under the top bar, shown when GPS cannot tell
 * the floor (indoors). It does not take focus or block the camera; × / Escape just dismisses it.
 */
import './floorPrompt.css';
import { el } from './dom';

export interface FloorPromptOptions {
  /** Floor the stepper starts at (0 = ground). */
  initial: number;
  /** Optional hint under the title, e.g. "This building has 14 floors". */
  hint?: string;
  onDone(floor: number): void;
  onDismiss(): void;
}

export interface FloorPrompt {
  root: HTMLElement;
  close(): void;
}

const MAX_FLOOR = 150;
let seq = 0;

export const floorLabel = (f: number): string => (f <= 0 ? 'Ground' : `Floor ${f}`);

export function showFloorPrompt(host: HTMLElement, opts: FloorPromptOptions): FloorPrompt {
  const id = ++seq;
  host.querySelectorAll('.pt-floorq').forEach((n) => n.remove()); // never two cards at once
  let floor = Number.isFinite(opts.initial) ? Math.max(0, Math.min(MAX_FLOOR, Math.round(opts.initial))) : 0;
  let closed = false;
  const titleId = `pt-floorq-title-${id}`;
  const hintId = `pt-floorq-hint-${id}`;
  const value = el('output', { class: 'pt-floorq-v', 'data-testid': 'floor-prompt-value', 'aria-live': 'polite' });
  const minus = el('button', { type: 'button', class: 'pt-floorq-step', 'aria-label': 'Lower floor', 'data-testid': 'floor-prompt-down', onclick: () => set(floor - 1) }, '−');
  const plus = el('button', { type: 'button', class: 'pt-floorq-step', 'aria-label': 'Higher floor', 'data-testid': 'floor-prompt-up', onclick: () => set(floor + 1) }, '+');
  const set = (f: number): void => {
    floor = Math.max(0, Math.min(MAX_FLOOR, f));
    value.textContent = floorLabel(floor);
    minus.disabled = floor <= 0;
    plus.disabled = floor >= MAX_FLOOR;
  };
  const finish = (f: number | null): void => {
    if (closed) return;
    close();
    if (f === null) opts.onDismiss();
    else opts.onDone(f);
  };
  const closeBtn = el('button', { type: 'button', class: 'pt-floorq-x', 'aria-label': 'Not now', 'data-testid': 'floor-prompt-close', onclick: () => finish(null) }, '✕');
  const root = el('section', { class: 'pt-floorq', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': titleId, 'aria-describedby': hintId, 'data-testid': 'floor-prompt' },
    el('div', { class: 'pt-floorq-head' },
      el('div', { class: 'pt-floorq-text' },
        el('h2', { id: titleId, class: 'pt-floorq-title' }, 'What floor are you on?'),
        el('p', { id: hintId, class: 'pt-floorq-hint' }, opts.hint ?? "GPS can't tell indoors. It helps get distances right."),
      ),
      closeBtn,
    ),
    el('div', { class: 'pt-floorq-row' },
      el('div', { class: 'pt-floorq-stepper', role: 'group', 'aria-label': 'Floor' }, minus, value, plus),
    ),
    el('div', { class: 'pt-floorq-actions' },
      el('button', { type: 'button', class: 'pt-floorq-btn', 'data-testid': 'floor-prompt-outside', onclick: () => finish(0) }, "I'm outside"),
      el('button', { type: 'button', class: 'pt-floorq-btn primary', 'data-testid': 'floor-prompt-done', onclick: () => finish(floor) }, 'Done'),
    ),
    // Announced once when the card appears (it does not take focus).
    el('div', { class: 'sr-only', role: 'status' }),
  );
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') finish(null);
  });
  function close(): void {
    closed = true;
    root.classList.add('out');
    setTimeout(() => root.remove(), 250);
  }
  set(floor);
  host.append(root);
  const live = root.querySelector('[role="status"]') as HTMLElement;
  setTimeout(() => (live.textContent = 'What floor are you on? Set it at the top of the screen.'), 100);
  return { root, close };
}
