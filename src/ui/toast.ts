import { el } from './dom';

let root: HTMLElement | null = null;
const DEDUPE_MS = 8000;
const MAX_VISIBLE = 2;
const recent = new Map<string, number>();

/** Short, non-blocking message shown just below the compass tape. Newest replaces oldest (max 2). */
export function toast(message: string, kind: 'info' | 'error' | 'warn' = 'info', ms = 2500): void {
  if (!root) {
    root = el('div', { class: 'toasts', 'aria-live': 'polite', 'data-testid': 'toasts' });
    document.body.append(root);
  }
  // Stack below the calibration/warning banner when it is showing.
  const banner = document.querySelector('.banner:not(.hidden)');
  root.style.top = banner ? `${Math.ceil(banner.getBoundingClientRect().bottom) + 6}px` : '';
  const now = Date.now();
  if (now - (recent.get(message) ?? 0) < DEDUPE_MS) return; // de-duplicate bursts
  for (const [k, t] of recent) if (now - t >= DEDUPE_MS) recent.delete(k);
  recent.set(message, now);
  const t = el('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status', text: message });
  root.append(t);
  while (root.children.length > MAX_VISIBLE) root.firstElementChild?.remove();
  setTimeout(() => t.remove(), ms);
}
