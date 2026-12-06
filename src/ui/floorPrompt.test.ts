// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { floorLabel, showFloorPrompt } from './floorPrompt';

describe('floor prompt', () => {
  const q = (host: HTMLElement, id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  it('steps from the initial floor and reports Done / outside / dismiss once', () => {
    const host = document.createElement('div');
    const onDone = vi.fn();
    const onDismiss = vi.fn();
    showFloorPrompt(host, { initial: 7, onDone, onDismiss });
    expect(q(host, 'floor-prompt').getAttribute('role')).toBe('dialog');
    expect(q(host, 'floor-prompt-value').textContent).toBe('Floor 7');
    q(host, 'floor-prompt-up').click();
    q(host, 'floor-prompt-done').click();
    expect(onDone).toHaveBeenCalledWith(8);
    q(host, 'floor-prompt-close').click(); // already closed: no second answer
    expect(onDismiss).not.toHaveBeenCalled();

    const h2 = document.createElement('div');
    const done2 = vi.fn();
    showFloorPrompt(h2, { initial: 0, onDone: done2, onDismiss });
    expect(q(h2, 'floor-prompt-down').disabled).toBe(true);
    q(h2, 'floor-prompt-outside').click();
    expect(done2).toHaveBeenCalledWith(0);

    const h3 = document.createElement('div');
    showFloorPrompt(h3, { initial: 2, onDone, onDismiss });
    q(h3, 'floor-prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
  it('labels floors in words', () => {
    expect(floorLabel(0)).toBe('Ground');
    expect(floorLabel(13)).toBe('Floor 13');
  });
});
