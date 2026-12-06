import { el } from './dom';
import { I_CHECK, svg } from './icons';

let root: HTMLElement | null = null;
/** Persistent live regions (they must exist before text is inserted for screen readers to announce it). */
let polite: HTMLElement | null = null;
let assertive: HTMLElement | null = null;
const DEDUPE_MS = 8000;
const MAX_VISIBLE = 2;
const recent = new Map<string, number>();

/** Short, non-blocking glass capsule under the top bar. Newest replaces oldest (max 2). 'ok' adds a green tick. */
export function toast(message: string, kind: 'info' | 'ok' | 'error' | 'warn' = 'info', ms = 2500, action?: { label: string; onClick: () => void }): void {
  if (!root) {
    polite = el('div', { class: 'toast-region', role: 'status', 'aria-live': 'polite' });
    assertive = el('div', { class: 'toast-region', role: 'alert', 'aria-live': 'assertive' });
    root = el('div', { class: 'toasts', 'data-testid': 'toasts' }, polite, assertive);
    document.body.append(root);
  }
  // Stack below the calibration/warning banner when it is showing.
  const banner = document.querySelector('.banner:not(.hidden)');
  root.style.top = banner ? `${Math.ceil(banner.getBoundingClientRect().bottom) + 6}px` : '';
  const now = Date.now();
  if (now - (recent.get(message) ?? 0) < DEDUPE_MS) return; // de-duplicate bursts
  for (const [k, t] of recent) if (now - t >= DEDUPE_MS) recent.delete(k);
  recent.set(message, now);
  const t = el('div', { class: `toast ${kind}` }, kind === 'ok' ? svg(I_CHECK) : null, el('span', { class: 'toast-text', text: message }));
  if (action) {
    t.append(el('button', { class: 'toast-action', type: 'button', onclick: () => { action.onClick(); t.remove(); } }, action.label));
  }
  (kind === 'error' ? assertive : polite)!.append(t);
  const all = root.querySelectorAll('.toast');
  for (let i = 0; i < all.length - MAX_VISIBLE; i++) all[i].remove();
  setTimeout(() => t.remove(), ms);
}
