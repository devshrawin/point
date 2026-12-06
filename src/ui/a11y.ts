/** Small shared accessibility helpers: modal focus management and a visually-hidden class name. */

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((e) => !e.hidden && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden');
}

export interface DialogOptions {
  /** Element to focus first (default: first focusable, else the dialog itself). */
  initialFocus?: HTMLElement | null;
  /** Where focus returns on release (default: the element focused when the dialog opened). */
  opener?: HTMLElement | null;
  /** false: Escape still closes but Tab is not trapped (non-modal card). Default true. */
  modal?: boolean;
}

export interface DialogHandle {
  /** Remove the trap and give focus back to the opener. Safe to call twice. */
  release(): void;
  /** Re-focus the first focusable (call after the dialog content was replaced). */
  refocus(): void;
}

interface Entry {
  root: HTMLElement;
  onEscape: () => void;
  modal: boolean;
}
const stack: Entry[] = [];

function onKey(e: KeyboardEvent): void {
  const top = stack[stack.length - 1];
  if (!top) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    top.onEscape();
    return;
  }
  if (e.key !== 'Tab' || !top.modal) return;
  const items = focusables(top.root);
  if (items.length === 0) {
    e.preventDefault();
    top.root.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (!active || !top.root.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && (active === first || active === top.root)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Make `root` behave like a dialog: move focus into it, trap Tab (unless non-modal), close on Escape
 * and restore focus to the opener on release. Dialogs nest: only the topmost reacts to keys.
 */
export function trapDialog(root: HTMLElement, onEscape: () => void, opts: DialogOptions = {}): DialogHandle {
  const opener = opts.opener ?? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
  if (!root.hasAttribute('tabindex')) root.tabIndex = -1;
  if (stack.length === 0) document.addEventListener('keydown', onKey, true);
  const entry: Entry = { root, onEscape, modal: opts.modal ?? true };
  stack.push(entry);
  const refocus = (): void => {
    (opts.initialFocus && root.contains(opts.initialFocus) ? opts.initialFocus : focusables(root)[0] ?? root).focus({ preventScroll: true });
  };
  refocus();
  let released = false;
  return {
    refocus,
    release() {
      if (released) return;
      released = true;
      const i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
      if (stack.length === 0) document.removeEventListener('keydown', onKey, true);
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    },
  };
}
