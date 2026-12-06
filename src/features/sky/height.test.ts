import { describe, expect, it } from 'vitest';
import {
  angularSize,
  createHeightSession,
  distanceFromAngularSize,
  distanceFromPitches,
  heightFromAngles,
  reduceHeight,
  initialHeightState,
} from './height';

const deg = (r: number): number => (r * 180) / Math.PI;

describe('heightFromAngles', () => {
  it('45 deg top, base level, 30 m away -> 30 m', () => {
    const r = heightFromAngles(30, 0, 45);
    expect(r.ok && r.height).toBeCloseTo(30, 9);
  });
  it('base below eye level adds to the height', () => {
    // D=50, base -10, top 35
    const r = heightFromAngles(50, -10, 35);
    expect(r.ok && r.height).toBeCloseTo(50 * (Math.tan((35 * Math.PI) / 180) + Math.tan((10 * Math.PI) / 180)), 9);
  });
  it('rejects top <= base and bad input', () => {
    expect(heightFromAngles(30, 10, 10)).toMatchObject({ ok: false, reason: 'top-below-base' });
    expect(heightFromAngles(-1, 0, 10)).toMatchObject({ ok: false, reason: 'invalid-input' });
    expect(heightFromAngles(10, NaN, 10)).toMatchObject({ ok: false });
  });
  it('curvature correction applies beyond 1 km and stays tiny / increases the answer', () => {
    const flatH = 3000 * (Math.tan((3 * Math.PI) / 180) - Math.tan((-1 * Math.PI) / 180));
    const r = heightFromAngles(3000, -1, 3);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.height).not.toBeCloseTo(flatH, 6);
      expect(Math.abs(r.height - flatH) / flatH).toBeLessThan(0.01);
    }
    // continuity at the threshold
    const a = heightFromAngles(1000, 0, 5);
    const b = heightFromAngles(1000.001, 0, 5);
    expect(a.ok && b.ok && Math.abs(a.height - b.height)).toBeLessThan(0.01);
  });
  it('far mountain: 20 km, base at -0.5 deg(ish), top ~ +1.2 deg is a sensible height', () => {
    const r = heightFromAngles(20000, -0.3, 1.0);
    expect(r.ok && r.height).toBeGreaterThan(400);
    expect(r.ok && r.height).toBeLessThan(600);
  });
});

describe('inverse', () => {
  it('distance from angular size', () => {
    // 10 m object subtending 5 deg
    const d = distanceFromAngularSize(10, 5)!;
    expect(angularSize(10, d)).toBeCloseTo(5, 9);
    expect(d).toBeCloseTo(114.52, 1);
    expect(distanceFromAngularSize(0, 5)).toBeNull();
    expect(distanceFromAngularSize(10, 0)).toBeNull();
  });
  it('distance from pitches round-trips', () => {
    const h = heightFromAngles(80, -2, 20);
    const d = distanceFromPitches(h.ok ? h.height : 0, -2, 20)!;
    expect(d).toBeCloseTo(80, 9);
    expect(deg(0)).toBe(0);
  });
});

describe('session', () => {
  it('base -> top -> result with callbacks', () => {
    const states: string[] = [];
    let heightSeen = NaN;
    const s = createHeightSession({
      onChange: (st) => states.push(st.step),
      onResult: (r) => {
        if (r.ok) heightSeen = r.height;
      },
    });
    s.capture(10); // ignored while idle
    expect(s.getState().step).toBe('idle');
    s.start(40);
    s.capture(0);
    s.capture(45);
    expect(states).toEqual(['aim-base', 'aim-top', 'result']);
    expect(heightSeen).toBeCloseTo(40, 9);
    s.capture(50); // ignored in result
    expect(s.getState().step).toBe('result');
    s.reset();
    expect(s.getState()).toEqual(initialHeightState);
  });

  it('back steps and invalid start', () => {
    let st = reduceHeight(initialHeightState, { type: 'start', distance: 0 });
    expect(st.step).toBe('idle');
    st = reduceHeight(st, { type: 'start', distance: 10 });
    st = reduceHeight(st, { type: 'capture', pitch: 1 });
    st = reduceHeight(st, { type: 'back' });
    expect(st.step).toBe('aim-base');
    expect(st.basePitch).toBeNull();
  });

  it('failed measurement ends in result with an error', () => {
    const s = createHeightSession();
    s.start(10);
    s.capture(20);
    s.capture(5);
    const st = s.getState();
    expect(st.step).toBe('result');
    expect(st.result).toMatchObject({ ok: false, reason: 'top-below-base' });
  });
});
