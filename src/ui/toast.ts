import { el } from './dom';

let root: HTMLElement | null = null;
const recent = new Map<string, number>();

export function toast(message: string, kind: 'info' | 'error' | 'warn' = 'info', ms = 4500): void {
  if (!root) {
    root = el('div', { class: 'toasts', 'aria-live': 'polite', 'data-testid': 'toasts' });
    document.body.append(root);
  }
  const now = Date.now();
  if (now - (recent.get(message) ?? 0) < 8000) return; // de-duplicate bursts
  recent.set(message, now);
  const t = el('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status', text: message });
  root.append(t);
  setTimeout(() => t.remove(), ms);
}
