// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hud, type UiTarget } from './hud';
import type { OrientationState } from '../sensors/orientation';

/** Regression: the label used to wait for the phone to be still, because every new distance restarted its debounce. */
const orient = (pitch: number): OrientationState => ({ heading: 90, pitch, roll: 0, accuracyDeg: 5, source: 'ios', needsCalibration: false });
const ground = (distance: number): UiTarget =>
  ({ method: 'terrain', distance, lat: 46.5, lon: 8.0, elevation: 0, uncertainty: null, input: { lat: 46.5, lon: 8, eyeHeight: 40, bearing: 90, pitch: -10 } }) as unknown as UiTarget;
const none = (): UiTarget => ({ method: 'none', distance: 0, lat: 46.5, lon: 8.0, elevation: 0, uncertainty: null, input: { lat: 46.5, lon: 8, eyeHeight: 40, bearing: 90, pitch: 10 } }) as unknown as UiTarget;

describe('Hud label while the phone is tilting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows and keeps refreshing an answer during a continuous sweep (never waits for stillness)', () => {
    const hud = new Hud();
    document.body.append(hud.root ?? document.createElement('div'));
    const seen: (string | null)[] = [];
    // Tilt from -4 deg to -30 deg over 3 s at 60 Hz; the distance changes on every single sample.
    for (let i = 0; i <= 180; i++) {
      const pitch = -4 - (26 * i) / 180;
      const d = 40 / Math.tan((-pitch * Math.PI) / 180) + i * 0.013; // never repeats
      hud.update(orient(pitch), ground(d), true);
      vi.advanceTimersByTime(16);
      if (i % 30 === 0) seen.push(hud.answer ? hud.answer.distanceText : null);
    }
    expect(seen[1]).not.toBeNull(); // answer already on screen within ~0.5 s of the sweep
    const distinct = new Set(seen.filter(Boolean));
    expect(distinct.size).toBeGreaterThanOrEqual(3); // and it follows the tilt instead of freezing
  });

  it('drops to a status within about a second when the aim goes up into the sky', () => {
    const hud = new Hud();
    document.body.append(hud.root ?? document.createElement('div'));
    for (let i = 0; i < 40; i++) {
      hud.update(orient(-20), ground(110 + i * 0.01), true);
      vi.advanceTimersByTime(16);
    }
    expect(hud.answer).not.toBeNull();
    for (let i = 0; i < 90; i++) {
      hud.update(orient(15), none(), true); // ~1.4 s aiming at the sky
      vi.advanceTimersByTime(16);
    }
    expect(hud.answer).toBeNull();
  });
});
