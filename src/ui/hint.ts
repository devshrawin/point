import { el } from './dom';
import { trapDialog, type DialogHandle } from './a11y';

const KEY = 'point.hint.v1';

export interface TourTargets {
  /** Round minimap (bottom left). */
  map: HTMLElement;
  /** Shutter: save a pin (bottom centre). */
  lock: HTMLElement;
  /** Sparkle: "What is that?" (bottom right). */
  ask: HTMLElement;
  /** ••• (top right). */
  more: HTMLElement;
}

/** One-time overlay naming the four main controls. Removes itself on tap. */
export function showFirstRunHint(host: HTMLElement, targets: TourTargets): void {
  try {
    if (localStorage.getItem(KEY)) return;
  } catch {
    return;
  }
  const done = (): void => {
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      /* ignore */
    }
    clearInterval(timer);
    dialog?.release();
    ov.remove();
  };
  const tips: [HTMLElement, string][] = [
    [targets.map, 'Map'],
    [targets.lock, 'Save a pin'],
    [targets.ask, 'What is that?'],
    [targets.more, 'More'],
  ];
  let dialog: DialogHandle | null = null;
  const ov = el('div', { class: 'hint', 'data-testid': 'hint', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'hint-title', 'aria-describedby': 'hint-desc', onclick: done });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      done();
    }
  });
  const place = (): void => {
    ov.querySelectorAll<HTMLElement>('.hint-tip').forEach((t, i) => {
      const r = tips[i][0].getBoundingClientRect();
      const hide = r.width === 0 || tips[i][0].closest('.hidden') !== null;
      t.style.visibility = hide ? 'hidden' : '';
      const cx = r.left + r.width / 2;
      // Controls in the top half get their tip below them (arrow up), the rest above (arrow down).
      const below = r.top + r.height / 2 < window.innerHeight / 2;
      t.classList.toggle('below', below);
      t.style.top = below ? `${r.bottom + 6}px` : '';
      t.style.bottom = below ? '' : `${window.innerHeight - r.top + 6}px`;
      const hw = t.offsetWidth / 2;
      const left = Math.max(hw + 8, Math.min(window.innerWidth - hw - 8, cx));
      t.style.left = `${left}px`;
      t.style.setProperty('--arrow-shift', `${cx - left}px`);
    });
  };
  tips.forEach(([, label], i) => ov.append(el('div', { class: `hint-tip hint-tip-${i}` }, el('i', { class: 'up', 'aria-hidden': 'true' }, '↑'), el('span', {}, label), el('i', { class: 'down', 'aria-hidden': 'true' }, '↓'))));
  ov.append(
    el('h2', { class: 'sr-only', id: 'hint-title' }, 'Quick tour'),
    el('p', { class: 'sr-only', id: 'hint-desc' }, 'Aim at something far away and the answer appears on it. The round map shows where it is. The big button saves a pin. The sparkle asks what it is. More has details and settings.'),
    el('div', { class: 'hint-dismiss' },
      el('strong', {}, 'Aim at something far away'),
      el('span', {}, 'The answer appears right on it.'),
      el('span', { class: 'hint-tap' }, 'Tap anywhere to start'),
    ),
  );
  host.append(ov);
  dialog = trapDialog(ov, done);
  place();
  const timer = setInterval(place, 250); // controls move when the debug panel appears
}
