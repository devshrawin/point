import { el } from './dom';

let seq = 0;

export interface Disclosure {
  root: HTMLElement;
  toggle: HTMLButtonElement;
  content: HTMLElement;
  setOpen(open: boolean): void;
}

/**
 * A collapsible section: a full-width toggle button (aria-expanded) above a content block.
 * Collapsed by default; the choice is remembered in localStorage when `storageKey` is given.
 */
export function disclosure(o: { label: string; content: HTMLElement; storageKey?: string; testId?: string; class?: string }): Disclosure {
  const id = `disc-${++seq}`;
  let open = false;
  try {
    open = o.storageKey ? localStorage.getItem(o.storageKey) === '1' : false;
  } catch {
    /* storage unavailable: stay collapsed */
  }
  const chevron = el('span', { class: 'disc-chev', 'aria-hidden': 'true' }, '▾');
  const toggle = el('button', { type: 'button', class: 'disc-toggle', 'aria-expanded': 'false', 'aria-controls': id, ...(o.testId ? { 'data-testid': o.testId } : {}) }, el('span', { class: 'disc-label' }, o.label), chevron);
  o.content.id = id;
  const root = el('div', { class: `disc ${o.class ?? ''}`.trim() }, toggle, o.content);
  const apply = (persist: boolean): void => {
    toggle.setAttribute('aria-expanded', String(open));
    o.content.hidden = !open;
    root.classList.toggle('open', open);
    if (persist && o.storageKey) {
      try {
        localStorage.setItem(o.storageKey, open ? '1' : '0');
      } catch {
        /* ignore */
      }
    }
  };
  toggle.addEventListener('click', () => {
    open = !open;
    apply(true);
  });
  apply(false);
  return {
    root,
    toggle,
    content: o.content,
    setOpen(v) {
      open = v;
      apply(false);
    },
  };
}
