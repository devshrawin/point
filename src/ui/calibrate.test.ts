// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accuracyProgress, CoverageTracker, showCalibration, startCalibrationWatch } from './calibrate';
import type { OrientationSensor } from '../sensors/orientation';

describe('CoverageTracker', () => {
  it('completes after a figure-8 sweep', () => {
    const c = new CoverageTracker();
    for (let i = 0; i < 40; i++) c.add((i * 20) % 360, 40 * Math.sin(i / 6), 40 * Math.sin(i / 3));
    expect(c.done).toBe(true);
    expect(c.progress).toBe(1);
  });
  it('completes for a realistic wrist wave (about 180 degrees of yaw)', () => {
    const c = new CoverageTracker();
    for (let i = 0; i < 120; i++) c.add(90 + 90 * Math.sin(i / 8), 90 + 30 * Math.sin(i / 5), 30 * Math.sin(i / 3));
    expect(c.done).toBe(true);
  });
  it('time to complete: realistic figure-8 (0.5 Hz, +-60 yaw, +-30 pitch/roll) finishes well inside 12 s from any start heading', () => {
    for (let start = 0; start < 360; start += 15) {
      const c = new CoverageTracker();
      let doneAt = -1;
      for (let i = 0; i <= 12 * 60 && doneAt < 0; i++) {
        const t = i / 60;
        const ph = 2 * Math.PI * 0.5 * t;
        // figure-8: yaw at f, pitch/roll at 2f (beta around 90 = phone upright)
        c.add(start + 60 * Math.sin(ph), 90 + 30 * Math.sin(2 * ph), 30 * Math.sin(2 * ph + 1));
        if (c.done) doneAt = t;
      }
      expect(doneAt, `start=${start}`).toBeGreaterThan(0);
      expect(doneAt, `start=${start}`).toBeLessThan(12);
    }
  });
  it('a timid wave (+-20 yaw) does not complete in 12 s', () => {
    const c = new CoverageTracker();
    for (let i = 0; i <= 12 * 60; i++) {
      const ph = 2 * Math.PI * 0.5 * (i / 60);
      c.add(100 + 20 * Math.sin(ph), 90 + 30 * Math.sin(2 * ph), 30 * Math.sin(2 * ph + 1));
    }
    expect(c.done).toBe(false);
  });
  it('stays incomplete when held still', () => {
    const c = new CoverageTracker();
    for (let i = 0; i < 100; i++) c.add(10 + (i % 3), 80, 2);
    expect(c.done).toBe(false);
    expect(c.progress).toBeLessThan(0.97);
  });
  it('stays incomplete when only turning (no pitch/roll swing) and ignores NaN/null', () => {
    const c = new CoverageTracker();
    for (let i = 0; i < 100; i++) c.add((i * 10) % 360, 90, 0);
    c.add(NaN, null, NaN);
    expect(c.done).toBe(false);
  });
  it('counts samples for the no-data message', () => {
    const c = new CoverageTracker();
    c.add(null, null, null);
    expect(c.samples).toBe(0);
    c.add(1, null, null);
    expect(c.samples).toBe(1);
  });
});

describe('accuracyProgress', () => {
  it('maps accuracy to fill', () => {
    expect(accuracyProgress(45)).toBe(0);
    expect(accuracyProgress(15)).toBe(1);
    expect(accuracyProgress(5)).toBe(1);
    expect(accuracyProgress(30)).toBeCloseTo(0.5);
  });
});

function fakeOrientation(over: Partial<{ source: string; accuracyDeg: number }> = {}): OrientationSensor {
  return { state: { heading: 0, pitch: 0, roll: 0, accuracyDeg: 45, source: 'none', needsCalibration: false, ...over } } as unknown as OrientationSensor;
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('showCalibration', () => {
  it('Skip always dismisses, even after the compass already finished (no late timer fires)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const o = fakeOrientation({ source: 'ios', accuracyDeg: 5 });
    const p = showCalibration(o);
    await vi.advanceTimersByTimeAsync(3000); // dwell + good hold -> "Compass ready", step 2 pending
    expect(document.querySelector('.cal-title')?.textContent).toMatch(/ready/);
    (document.querySelector('[data-testid="cal-skip"]') as HTMLElement).click();
    await p;
    expect(document.querySelector('[data-testid="calibrate"]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('iOS: accuracy improving 45 -> 12 over 10 s completes (OK hold, then good) and shows step 2', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const o = fakeOrientation({ source: 'ios', accuracyDeg: 45 });
    const st = (o as unknown as { state: { accuracyDeg: number } }).state;
    const p = showCalibration(o);
    const title = (): string => document.querySelector('.cal-title')?.textContent ?? '';
    let doneAt = -1;
    for (let ms = 0; ms <= 20_000 && doneAt < 0; ms += 100) {
      st.accuracyDeg = Math.max(12, 45 - (33 * ms) / 10_000);
      await vi.advanceTimersByTimeAsync(100);
      if (/ready/.test(title())) doneAt = ms;
    }
    expect(doneAt).toBeGreaterThan(0);
    expect(doneAt).toBeLessThan(13_000); // reaches <=15 at ~9.1 s, +1 s hold
    await vi.advanceTimersByTimeAsync(1500);
    expect(title()).toMatch(/Now point/);
    (document.querySelector('[data-testid="cal-next"]') as HTMLElement).click();
    await p;
  });

  it('iOS: accuracy stuck at 22 completes via the OK hold, stuck at 40 does not', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const o = fakeOrientation({ source: 'ios', accuracyDeg: 22 });
    const p = showCalibration(o);
    await vi.advanceTimersByTimeAsync(3500);
    expect(document.querySelector('.cal-title')?.textContent).toMatch(/ready/);
    (document.querySelector('[data-testid="cal-skip"]') as HTMLElement).click();
    await p;
    const q = showCalibration(fakeOrientation({ source: 'ios', accuracyDeg: 40 }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(document.querySelector('.cal-title')?.textContent).not.toMatch(/ready/);
    (document.querySelector('[data-testid="cal-skip"]') as HTMLElement).click();
    await q;
  });

  it('with no motion data it says so and Skip still works', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const p = showCalibration(fakeOrientation());
    await vi.advanceTimersByTimeAsync(7000);
    expect(document.querySelector('.cal-desc')?.textContent).toMatch(/No motion data/);
    (document.querySelector('[data-testid="cal-skip"]') as HTMLElement).click();
    await p;
  });

  it('is a labelled modal dialog with a polite live region', async () => {
    const p = showCalibration(fakeOrientation());
    const root = document.querySelector('[data-testid="calibrate"]') as HTMLElement;
    expect(root.getAttribute('role')).toBe('dialog');
    expect(root.getAttribute('aria-modal')).toBe('true');
    expect(root.querySelector('[aria-live="polite"]')).not.toBeNull();
    (root.querySelector('[data-testid="cal-skip"]') as HTMLElement).click();
    await p;
  });
});

describe('startCalibrationWatch', () => {
  it('shows one pill per 2 minutes of continuous bad accuracy, as a real button', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    let t = 0;
    const w = startCalibrationWatch(fakeOrientation({ source: 'ios', accuracyDeg: 45 }), { now: () => t });
    const step = (ms: number): void => {
      for (let i = 0; i < ms / 1000; i++) {
        t += 1000;
        vi.advanceTimersByTime(1000);
      }
    };
    step(4000);
    expect(document.querySelector('[data-testid="cal-pill"]')).toBeNull();
    step(3000);
    const pill = document.querySelector('[data-testid="cal-pill"]') as HTMLElement;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute('role')).toBeNull(); // role=status would strip the button semantics
    step(21_000); // auto-hides after 20 s
    expect(document.querySelector('[data-testid="cal-pill"]')).toBeNull();
    step(60_000);
    expect(document.querySelector('[data-testid="cal-pill"]')).toBeNull(); // rate limited
    step(40_000);
    expect(document.querySelector('[data-testid="cal-pill"]')).not.toBeNull();
    w.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never prompts for sources without a compass accuracy (Android)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    let t = 0;
    const w = startCalibrationWatch(fakeOrientation({ source: 'absolute', accuracyDeg: 45 }), { now: () => t });
    for (let i = 0; i < 200; i++) {
      t += 1000;
      vi.advanceTimersByTime(1000);
    }
    expect(document.querySelector('[data-testid="cal-pill"]')).toBeNull();
    w.stop();
  });

  it('stays quiet while a calibration card is open and for a full quiet period after it closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const o = fakeOrientation({ source: 'ios', accuracyDeg: 45 });
    const p = showCalibration(o);
    const w = startCalibrationWatch(o);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(document.querySelector('[data-testid="cal-pill"]')).toBeNull();
    (document.querySelector('[data-testid="cal-skip"]') as HTMLElement).click();
    await p;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(document.querySelector('[data-testid="cal-pill"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(document.querySelector('[data-testid="cal-pill"]')).not.toBeNull();
    w.stop();
  });
});
