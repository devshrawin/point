import { el } from './dom';
import { trapDialog, type DialogHandle } from './a11y';

const KEY = 'point.hint.v1';

/** One-time overlay with arrows pointing at the Save pin, Show on map and More buttons. Removes itself on tap. */
export function showFirstRunHint(host: HTMLElement, targets: { lock: HTMLElement; mode: HTMLElement; more: HTMLElement }): void {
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
    [targets.lock, 'Save pin'],
    [targets.mode, 'See it on the map'],
    [targets.more, 'More tools'],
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
    ov.querySelectorAll('.hint-tip').forEach((n, i) => {
      const r = tips[i][0].getBoundingClientRect();
      const t = n as HTMLElement;
      const cx = r.left + r.width / 2;
      t.style.bottom = `${window.innerHeight - r.top + 6}px`;
      const hw = t.offsetWidth / 2;
      const left = Math.max(hw + 8, Math.min(window.innerWidth - hw - 8, cx));
      t.style.left = `${left}px`;
      t.style.setProperty('--arrow-shift', `${cx - left}px`);
    });
  };
  tips.forEach(([, label], i) => ov.append(el('div', { class: `hint-tip hint-tip-${i}` }, el('span', {}, label), el('i', { 'aria-hidden': 'true' }, '↓'))));
  ov.append(
    el('h2', { class: 'sr-only', id: 'hint-title' }, 'Quick tour'),
    el('p', { class: 'sr-only', id: 'hint-desc' }, 'Save pin keeps the current target. Show on map shows where you are pointing. More opens other tools.'),
    el('p', { class: 'hint-dismiss' }, 'Tap anywhere to dismiss'),
  );
  host.append(ov);
  dialog = trapDialog(ov, done);
  place();
  const timer = setInterval(place, 250); // toolbar moves when the debug panel appears or the view changes
}
