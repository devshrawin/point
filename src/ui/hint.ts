import { el } from './dom';

const KEY = 'point.hint.v1';

/** One-time overlay with arrows pointing at the Lock, Mode and More buttons. Removes itself on tap. */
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
    ov.remove();
  };
  const tips: [HTMLElement, string][] = [
    [targets.lock, 'Lock the target as a pin'],
    [targets.mode, 'Auto or manual distance'],
    [targets.more, 'More: sky, height, triangulate'],
  ];
  const ov = el('div', { class: 'hint', 'data-testid': 'hint', onclick: done });
  const place = (): void => {
    ov.querySelectorAll('.hint-tip').forEach((n, i) => {
      const r = tips[i][0].getBoundingClientRect();
      const t = n as HTMLElement;
      const cx = r.left + r.width / 2;
      t.style.bottom = `${window.innerHeight - r.top + 6}px`;
      t.style.left = `${Math.max(8, Math.min(window.innerWidth - 8, cx))}px`;
      t.style.setProperty('--arrow-shift', '0px');
    });
  };
  tips.forEach(([, label], i) => ov.append(el('div', { class: `hint-tip hint-tip-${i}` }, el('span', {}, label), el('i', {}, '↓'))));
  ov.append(el('p', { class: 'hint-dismiss' }, 'Tap anywhere to dismiss'));
  host.append(ov);
  place();
}
