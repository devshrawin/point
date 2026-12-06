// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMoreSheet, moreDistance, targetSubtitle, type HeightInfo, type MoreSheetDeps, type MoreTarget } from './more';
import { DEFAULT_SETTINGS, type Settings } from '../state/settings';

const PILATUS: MoreTarget = { name: 'Pilatus', kind: 'Mountain', distanceM: 12_400, heightM: 2128, bearingDeg: 225, rough: false };

function setup(over: Partial<MoreSheetDeps> = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const s: Settings = { ...DEFAULT_SETTINGS, showSky: true, showSkyline: false, showPois: true, showAircraft: false };
  let target: MoreTarget | null = PILATUS;
  let height: HeightInfo = { floor: 13, heightM: 40, auto: false, confident: true };
  let compass: ReturnType<MoreSheetDeps['getCompass']> = { status: 'good', accuracyDeg: 5 };
  const deps = {
    host,
    getTarget: () => target,
    onMap: vi.fn(),
    onSavePin: vi.fn(),
    onPhoto: vi.fn(),
    onIdentify: vi.fn(),
    getHeight: () => height,
    setFloor: vi.fn(),
    getCompass: () => compass,
    onFixCompass: vi.fn(),
    settings: {
      get: () => s,
      set: vi.fn(<K extends keyof Settings>(k: K, v: Settings[K]) => {
        s[k] = v;
      }),
    },
    getPinCount: () => 4,
    onPins: vi.fn(),
    onSettings: vi.fn(),
    ...over,
  } satisfies MoreSheetDeps;
  const sheet = createMoreSheet(deps);
  const q = <T extends HTMLElement = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`) as T;
  return {
    host,
    deps,
    sheet,
    s,
    q,
    setTarget: (t: MoreTarget | null) => (target = t),
    setHeight: (h: typeof height) => (height = h),
    setCompass: (c: typeof compass) => (compass = c),
  };
}

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  vi.useRealTimers();
});

describe('formatting', () => {
  it('formats distances in plain words', () => {
    expect(moreDistance(12_400, false)).toBe('12.4 km');
    expect(moreDistance(12_400, true)).toBe('about 12 km');
    expect(moreDistance(347, false)).toBe('350 m');
    expect(moreDistance(2_412, true)).toBe('about 2.4 km');
    expect(moreDistance(154_000, false)).toBe('154 km');
  });
  it('builds the header subtitle', () => {
    expect(targetSubtitle(PILATUS)).toBe('Mountain · 2,128 m · 12.4 km away');
    expect(targetSubtitle({ name: 'x', kind: 'Building', distanceM: 820, rough: true })).toBe('Building · about 820 m away');
  });
});

describe('createMoreSheet', () => {
  it('is a closed, labelled modal dialog until opened', () => {
    const { q, sheet } = setup();
    const root = q('more-sheet');
    expect(root.classList.contains('hidden')).toBe(true);
    expect(sheet.isOpen()).toBe(false);
    const dlg = root.querySelector('[role="dialog"]') as HTMLElement;
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    sheet.open();
    expect(sheet.isOpen()).toBe(true);
    expect(root.classList.contains('hidden')).toBe(false);
    expect(document.getElementById(dlg.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('Pilatus');
  });

  it('renders the target header, floor, compass and pin count', () => {
    const { q, sheet, host } = setup();
    sheet.open();
    expect(host.querySelector('h2')?.textContent).toBe('Pilatus');
    expect(q('more-sub').textContent).toBe('Mountain · 2,128 m · 12.4 km away');
    expect(q('more-height').textContent).toBe('On floor 13 · 40 m up');
    expect(q('more-floor').textContent).toBe('13');
    expect(q('more-compass').textContent).toBe('Compass is working well');
    expect(q('more-pin-count').textContent).toBe('4');
    expect(q<HTMLButtonElement>('more-save').disabled).toBe(false);
  });

  it('shows a prompt when nothing is targeted', () => {
    const { q, sheet, setTarget, host } = setup();
    setTarget(null);
    sheet.open();
    expect(q('more-sub').textContent).toBe('Point at something to see what it is');
    expect(host.querySelector('h2')?.textContent).not.toBe('Pilatus');
    expect(q<HTMLButtonElement>('more-save').disabled).toBe(true);
  });

  it('updates live on refresh() and only while open', () => {
    const { q, sheet, setTarget, setCompass, setHeight } = setup();
    sheet.open();
    setTarget({ name: 'Rigi', kind: 'Mountain', distanceM: 18_000, rough: true });
    setCompass({ status: 'poor', accuracyDeg: 40 });
    setHeight({ floor: 0, heightM: 1.6, auto: true, confident: true });
    sheet.refresh();
    expect(q('more-sub').textContent).toBe('Mountain · about 18 km away');
    expect(q('more-compass').textContent).toBe('Compass needs calibrating');
    expect(q('more-height').textContent).toBe('On the ground');
    sheet.close();
    setTarget(PILATUS);
    sheet.refresh();
    expect(q('more-sub').textContent).toBe('Mountain · about 18 km away');
  });

  it('describes compass states in plain words', () => {
    const { q, sheet, setCompass } = setup();
    sheet.open();
    const words: Record<string, string> = { good: 'Compass is working well', ok: 'Compass is a bit off', poor: 'Compass needs calibrating' };
    for (const status of ['good', 'ok', 'poor'] as const) {
      setCompass({ status, accuracyDeg: 10 });
      sheet.refresh();
      expect(q('more-compass').textContent).toBe(words[status]);
      expect(q('more-compass').previousElementSibling?.getAttribute('data-s')).toBe(status);
    }
  });

  it('toggles call settings.set with the right key', () => {
    const { q, sheet, deps } = setup();
    sheet.open();
    const sky = q<HTMLInputElement>('more-sky');
    const skyline = q<HTMLInputElement>('more-skyline');
    const pois = q<HTMLInputElement>('more-pois');
    const air = q<HTMLInputElement>('more-aircraft');
    expect([sky.checked, skyline.checked, pois.checked, air.checked]).toEqual([true, false, true, false]);
    expect(sky.getAttribute('role')).toBe('switch');
    sky.click();
    expect(deps.settings.set).toHaveBeenLastCalledWith('showSky', false);
    skyline.click();
    expect(deps.settings.set).toHaveBeenLastCalledWith('showSkyline', true);
    pois.click();
    expect(deps.settings.set).toHaveBeenLastCalledWith('showPois', false);
    air.click();
    expect(deps.settings.set).toHaveBeenLastCalledWith('showAircraft', true);
  });

  it('switches follow settings changed elsewhere', () => {
    const { q, sheet, s } = setup();
    sheet.open();
    s.showAircraft = true;
    sheet.refresh();
    expect(q<HTMLInputElement>('more-aircraft').checked).toBe(true);
  });

  it('floor stepper sets a manual floor; Auto resets', () => {
    const { q, sheet, deps, setHeight } = setup();
    sheet.open();
    q('more-floor-up').click();
    expect(deps.setFloor).toHaveBeenLastCalledWith(14);
    q('more-floor-down').click();
    expect(deps.setFloor).toHaveBeenLastCalledWith(12);
    expect(q('more-floor-auto').hidden).toBe(false);
    q('more-floor-auto').click();
    expect(deps.setFloor).toHaveBeenLastCalledWith('auto');
    setHeight({ floor: 0, heightM: 1.6, auto: true, confident: true });
    sheet.refresh();
    expect(q('more-floor-auto').hidden).toBe(true);
    expect(q<HTMLButtonElement>('more-floor-down').disabled).toBe(true);
  });

  it('explains auto and best-guess floors', () => {
    const { q, sheet, setHeight, deps } = setup();
    setHeight({ floor: 5, heightM: 16.5, auto: true, confident: true });
    sheet.open();
    expect(q('more-height').nextElementSibling?.firstElementChild?.textContent).toBe('From GPS');
    setHeight({ floor: 5, heightM: 16.5, auto: true, confident: false });
    sheet.refresh();
    const sub = q('more-height').nextElementSibling as HTMLElement;
    expect(sub.textContent).toMatch(/^Best guess — tap to set/);
    sub.click();
    expect(deps.setFloor).toHaveBeenLastCalledWith(5);
  });

  it('says where the floor comes from, in words', () => {
    const { q, sheet, setHeight, deps } = setup();
    sheet.open();
    expect(q('more-height').nextElementSibling?.firstElementChild?.textContent).toBe('Floor you set');
    setHeight({ floor: 0, heightM: 1.6, auto: true, confident: false, state: 'none' });
    sheet.refresh();
    expect(q('more-height').textContent).toBe("Couldn't detect floor — set it");
    const sub = q('more-height').nextElementSibling as HTMLElement;
    sub.click(); // points at the stepper instead of saving "ground"
    expect(deps.setFloor).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(q('more-floor-up'));
    setHeight({ floor: 0, heightM: 1.6, auto: true, confident: false, state: 'detecting' });
    sheet.refresh();
    expect(q('more-height').textContent).toBe('Detecting your floor…');
  });

  it('Fix closes the sheet and calls onFixCompass', () => {
    const { q, sheet, deps } = setup();
    sheet.open();
    q('more-fix-compass').click();
    expect(deps.onFixCompass).toHaveBeenCalledTimes(1);
    expect(sheet.isOpen()).toBe(false);
  });

  it('quick actions and tiles call their handlers', () => {
    const { q, sheet, deps } = setup();
    for (const [id, fn] of [
      ['more-map', deps.onMap],
      ['more-photo', deps.onPhoto],
      ['more-identify', deps.onIdentify],
      ['more-pins', deps.onPins],
      ['settings-button', deps.onSettings],
    ] as const) {
      sheet.open();
      q(id).click();
      expect(fn).toHaveBeenCalledTimes(1);
      expect(sheet.isOpen()).toBe(false);
    }
  });

  it('Save pin keeps the sheet open and flashes "Saved"', () => {
    vi.useFakeTimers();
    const { q, sheet, deps } = setup();
    sheet.open();
    q('more-save').click();
    expect(deps.onSavePin).toHaveBeenCalledTimes(1);
    expect(sheet.isOpen()).toBe(true);
    expect(q('more-save').textContent).toBe('Saved');
    vi.advanceTimersByTime(2000);
    expect(q('more-save').textContent).toBe('Save pin');
  });

  it('closes with ×, Escape and a backdrop tap', () => {
    const { q, sheet } = setup();
    const root = q('more-sheet');
    sheet.open();
    q('more-close').click();
    expect(sheet.isOpen()).toBe(false);
    expect(root.classList.contains('hidden')).toBe(true);
    expect(root.getAttribute('aria-hidden')).toBe('true');

    sheet.open();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(sheet.isOpen()).toBe(false);

    sheet.open();
    root.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    root.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sheet.isOpen()).toBe(false);
  });

  it('a tap inside the panel does not close it', () => {
    const { q, sheet } = setup();
    sheet.open();
    const panel = q('more-sheet').querySelector('[role="dialog"]') as HTMLElement;
    panel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    panel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sheet.isOpen()).toBe(true);
  });

  it('moves focus into the sheet and back to the opener', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const { q, sheet } = setup();
    sheet.open();
    expect(q('more-sheet').contains(document.activeElement)).toBe(true);
    sheet.close();
    expect(document.activeElement).toBe(opener);
  });

  it('optional tools and technical details', () => {
    const onHorizon = vi.fn();
    const { q, sheet, host } = setup({ onHorizon, getTech: () => ({ Direction: '225° SW', Tilt: '+1.5°' }) });
    expect(q('more-tri')).toBeNull();
    sheet.open();
    q('more-horizon').click();
    expect(onHorizon).toHaveBeenCalled();
    sheet.open();
    const toggle = q('more-tech-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect([...host.querySelectorAll('.pt-tech dd')].map((d) => d.textContent)).toEqual(['225° SW', '+1.5°']);
    sheet.close();
    sheet.open();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('every control has an accessible name', () => {
    const { host, sheet } = setup({ getTech: () => ({}) });
    sheet.open();
    const unnamed = [...host.querySelectorAll<HTMLElement>('button, input')].filter((e) => {
      const label = e.getAttribute('aria-label') || (e instanceof HTMLInputElement ? e.closest('label')?.textContent : e.textContent);
      return !label?.trim();
    });
    expect(unnamed).toEqual([]);
  });
});
