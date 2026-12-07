import { describe, expect, it } from 'vitest';
import { bearingTo, destination, haversine } from '../../geo/math';
import { intersectBearings, intersectMany } from './intersect';
import { cardinal, formatBearing, formatDistance, formatEta, navInfo } from './nav';
import { createSession, SESSION_KEY } from './session';
import type { StorageLike } from './session';
import { decodeShare, encodeShare, pinsToGeoJSON, pinsToKML } from './share';

const target = { lat: 47.5, lon: 8.5 };

function lookAt(from: { lat: number; lon: number }, to: { lat: number; lon: number }, sigmaDeg = 1) {
  return { ...from, bearing: bearingTo(from, to), sigmaDeg };
}

describe('intersectBearings', () => {
  it('recovers a known point from two observers 1 km apart within 1 m', () => {
    const a = destination(target, 200, 3000);
    const b = destination(a, 90, 1000);
    const f = intersectBearings(lookAt(a, target), lookAt(b, target));
    expect(f).not.toBeNull();
    expect(haversine(f!, target)).toBeLessThan(1);
    expect(f!.distA).toBeCloseTo(haversine(a, target), 0);
    expect(f!.distB).toBeCloseTo(haversine(b, target), 0);
  });

  it('returns null for parallel lines', () => {
    const a = { lat: 47, lon: 8, bearing: 10, sigmaDeg: 1 };
    const b = destination(a, 100, 1000);
    expect(intersectBearings(a, { ...b, bearing: 11, sigmaDeg: 1 })).toBeNull();
  });

  it('returns null when intersection is behind an observer', () => {
    const a = destination(target, 200, 3000);
    const b = destination(a, 90, 1000);
    const la = lookAt(a, target);
    const lb = lookAt(b, target);
    expect(intersectBearings({ ...la, bearing: la.bearing + 180 }, lb)).toBeNull();
    expect(intersectBearings(la, { ...lb, bearing: lb.bearing + 180 })).toBeNull();
  });

  it('returns null beyond 200 km', () => {
    const a = target;
    const far = destination(a, 0, 250_000);
    const b = destination(a, 90, 50_000);
    expect(intersectBearings(lookAt(a, far), lookAt(b, far))).toBeNull();
  });

  it('error ellipse grows as crossing angle shrinks', () => {
    const a = destination(target, 180, 5000);
    const semi = (baseline: number) => {
      const b = destination(a, 90, baseline);
      const f = intersectBearings(lookAt(a, target, 2), lookAt(b, target, 2));
      return f!.errorEllipse.semiMajor;
    };
    const wide = semi(4000);
    const mid = semi(1000);
    const narrow = semi(300);
    expect(mid).toBeGreaterThan(wide);
    expect(narrow).toBeGreaterThan(mid);
    expect(wide).toBeGreaterThan(0);
  });

  it('major axis points roughly along the line of sight for narrow crossings', () => {
    const a = destination(target, 180, 5000);
    const b = destination(a, 90, 500);
    const f = intersectBearings(lookAt(a, target, 2), lookAt(b, target, 2))!;
    const o = f.errorEllipse.orientationDeg;
    expect(Math.min(Math.abs(o - 0), Math.abs(o - 180))).toBeLessThan(10);
    expect(f.errorEllipse.semiMajor).toBeGreaterThan(f.errorEllipse.semiMinor);
  });
});

describe('intersectMany', () => {
  it('exact data: recovers target, ~zero residuals', () => {
    const a = destination(target, 200, 3000);
    const b = destination(a, 90, 1200);
    const c = destination(a, 270, 900);
    const f = intersectMany([lookAt(a, target), lookAt(b, target), lookAt(c, target)]);
    expect(f).not.toBeNull();
    expect(haversine(f!, target)).toBeLessThan(1);
    expect(f!.rmsResidual).toBeLessThan(0.5);
  });

  it('three noisy sightings land near target with sensible residuals', () => {
    const a = destination(target, 200, 3000);
    const pts = [a, destination(a, 90, 1200), destination(a, 270, 900)];
    const noise = [0.4, -0.5, 0.3];
    const lines = pts.map((p, i) => ({ ...lookAt(p, target, 1), bearing: bearingTo(p, target) + noise[i] }));
    const f = intersectMany(lines)!;
    expect(haversine(f, target)).toBeLessThan(120);
    expect(haversine(f, target)).toBeLessThan(3 * f.errorEllipse.semiMajor);
    expect(f.residuals).toHaveLength(3);
    expect(f.rmsResidual).toBeGreaterThan(0);
    expect(f.rmsResidual).toBeLessThan(40);
    expect(f.errorEllipse.semiMajor).toBeGreaterThan(0);
  });

  it('null for < 2 or parallel', () => {
    expect(intersectMany([{ lat: 1, lon: 1, bearing: 0, sigmaDeg: 1 }])).toBeNull();
    const a = { lat: 47, lon: 8, bearing: 10, sigmaDeg: 1 };
    const b = { ...destination(a, 100, 1000), bearing: 10, sigmaDeg: 1 };
    expect(intersectMany([a, b])).toBeNull();
  });
});

describe('share', () => {
  it('point round trip with tricky name', () => {
    const d = { kind: 'point' as const, lat: 47.123456789, lon: -8.987654321, name: 'Café, "Zürich" #1' };
    const h = encodeShare(d);
    expect(h.startsWith('#p=47.12346,-8.98765,')).toBe(true);
    expect(decodeShare(h)).toEqual({ ...d, lat: 47.12346, lon: -8.98765 });
  });
  it('point without name and sighting round trip', () => {
    expect(decodeShare(encodeShare({ kind: 'point', lat: 1, lon: 2 }))).toEqual({ kind: 'point', lat: 1, lon: 2 });
    const s = { kind: 'sighting' as const, lat: 47.1, lon: 8.2, bearing: 123.456789, dist: 2500.5 };
    expect(encodeShare(s)).toBe('#s=47.1,8.2,123.45679,2500.5');
    expect(decodeShare(encodeShare(s))).toEqual({ ...s, bearing: 123.45679 });
  });
  it('rejects garbage', () => {
    expect(decodeShare('#x=1,2')).toBeNull();
    expect(decodeShare('#p=abc,2')).toBeNull();
    expect(decodeShare('#p=91,2')).toBeNull();
    expect(decodeShare('#s=1,2,3')).toBeNull();
    expect(decodeShare('')).toBeNull();
  });
  it('exports', () => {
    const pins = [{ lat: 1, lon: 2, elevation: 30, name: 'A & B', ts: 0, distance: 120, bearing: 45, method: 'manual' as const }];
    const g = pinsToGeoJSON(pins);
    expect(g.features[0].geometry.coordinates).toEqual([2, 1, 30]);
    const k = pinsToKML(pins);
    expect(k).toContain('A &amp; B');
    expect(k).toContain('<coordinates>2,1,30</coordinates>');
  });
});

describe('nav', () => {
  const user = { lat: 47, lon: 8 };
  it('relative angle wraps into (-180,180]', () => {
    const pin = destination(user, 10, 1000);
    expect(navInfo(user, 350, pin).relativeAngle).toBeCloseTo(20, 3);
    expect(navInfo(user, 20, pin).relativeAngle).toBeCloseTo(-10, 3);
    const w = navInfo(user, 190, destination(user, 5, 500)).relativeAngle;
    expect(w).toBeGreaterThan(-180);
    expect(w).toBeLessThanOrEqual(180);
    expect(w).toBeCloseTo(175, 3);
  });
  it('distance and eta at 5 km/h', () => {
    const n = navInfo(user, 0, destination(user, 90, 5000));
    expect(n.distance).toBeCloseTo(5000, 0);
    expect(n.etaSeconds).toBeCloseTo(3600, 0);
  });
  it('formatting', () => {
    expect(formatDistance(42)).toBe('42 m');
    expect(formatDistance(847)).toBe('850 m');
    expect(formatDistance(1234)).toBe('1.2 km');
    expect(formatDistance(23400)).toBe('23 km');
    expect(cardinal(0)).toBe('N');
    expect(cardinal(359)).toBe('N');
    expect(cardinal(135)).toBe('SE');
    expect(formatBearing(44.6)).toBe('45° NE');
    expect(formatEta(3900)).toBe('1 h 05 min');
    expect(formatEta(600)).toBe('10 min');
  });
});

function memStore(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

describe('session', () => {
  const a = destination(target, 200, 3000);
  const sight = (p: { lat: number; lon: number }) => ({
    ...p,
    bearing: bearingTo(p, target),
    accuracy: 5,
    pitch: 2,
  });

  it('transitions idle -> aim1 -> moving -> result and persists', () => {
    const st = memStore();
    const s = createSession({ storage: st, now: () => 1234 });
    expect(s.getSnapshot().phase).toBe('idle');
    s.start({ expectedDistance: 3000 });
    expect(s.getSnapshot().phase).toBe('aim1');
    s.recordSighting(sight(a));
    expect(s.getSnapshot().phase).toBe('moving');
    expect(s.getSnapshot().sightings[0].ts).toBe(1234);

    // live baseline / crossing prediction
    const near = destination(a, 90, 20);
    s.updatePosition(near);
    let snap = s.getSnapshot();
    expect(snap.baseline).toBeCloseTo(20, 0);
    expect(snap.ready).toBe(false);
    const far = destination(a, 90, 1200);
    s.updatePosition(far);
    snap = s.getSnapshot();
    expect(snap.baseline).toBeCloseTo(1200, 0);
    expect(snap.predictedCrossing!).toBeGreaterThan(20);
    expect(snap.ready).toBe(true);

    expect(JSON.parse(st.map.get(SESSION_KEY)!).phase).toBe('moving');
    const seen: string[] = [];
    s.subscribe((x) => seen.push(x.phase));
    s.recordSighting(sight(far));
    snap = s.getSnapshot();
    expect(snap.phase).toBe('result');
    expect(haversine(snap.result!, target)).toBeLessThan(2);
    expect(seen).toContain('result');

    // restore from storage
    const s2 = createSession({ storage: st });
    expect(s2.getSnapshot().phase).toBe('result');
    expect(s2.getSnapshot().sightings).toHaveLength(2);

    s2.addAnother();
    expect(s2.getSnapshot().phase).toBe('moving');
    s2.recordSighting(sight(destination(a, 270, 900)));
    expect(s2.getSnapshot().result!.n).toBe(3);

    s2.reset();
    expect(s2.getSnapshot().phase).toBe('idle');
    expect(st.map.has(SESSION_KEY)).toBe(false);
  });

  it('rejects a parallel second sighting with a warning', () => {
    const s = createSession({ storage: null });
    s.start();
    s.recordSighting(sight(a));
    const p = destination(a, 90, 5);
    s.recordSighting({ ...sight(p), bearing: bearingTo(a, target) });
    const snap = s.getSnapshot();
    expect(snap.phase).toBe('moving');
    expect(snap.sightings).toHaveLength(1);
    expect(snap.warning).not.toBeNull();
  });

  it('ignores recordSighting while idle and tolerates corrupt storage', () => {
    const st = memStore();
    st.setItem(SESSION_KEY, '{nope');
    const s = createSession({ storage: st });
    s.recordSighting(sight(a));
    expect(s.getSnapshot().phase).toBe('idle');
  });
});

describe('hardening', () => {
  it('decodeShare strips control chars and caps name length', () => {
    const d = decodeShare('#p=1,2,' + encodeURIComponent('a\u0000b\u001Fc\u007Fd\ne') ) as { name: string };
    expect(d.name).toBe('abcd\ne');
    const long = decodeShare('#p=1,2,' + 'x'.repeat(500)) as { name: string };
    expect(long.name.length).toBe(100);
  });
  it('KML escapes and strips control chars', () => {
    const k = pinsToKML([{ id: 'a', lat: 1, lon: 2, name: 'x\u0001y\u000B<z>' } as never]);
    expect(k).toContain('<name>xy&lt;z&gt;</name>');
    expect(k).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });
  it('drops corrupt restored sightings', () => {
    const good = { lat: 46, lon: 8, bearing: 90, accuracy: 5, pitch: 0, ts: 1, headingSigmaDeg: 2 };
    const st = memStore();
    st.map.set(
      SESSION_KEY,
      JSON.stringify({
        v: 1,
        phase: 'moving',
        expectedDistance: 2000,
        sightings: [good, { ...good, lat: null }, { ...good, lon: 999 }, { ...good, bearing: 'x' }, { ...good, accuracy: -1 }, null, { ...good, headingSigmaDeg: 0 }],
      }),
    );
    const snap = createSession({ storage: st }).getSnapshot();
    expect(snap.sightings).toEqual([good]);
    expect(snap.phase).toBe('moving');
    st.map.set(SESSION_KEY, JSON.stringify({ v: 1, phase: 'result', expectedDistance: 1, sightings: [{ lat: NaN }] }));
    expect(createSession({ storage: st }).getSnapshot().phase).toBe('aim1');
    // 'result' with only one surviving sighting cannot show a result: go back to taking the 2nd sighting.
    st.map.set(SESSION_KEY, JSON.stringify({ v: 1, phase: 'result', expectedDistance: 2000, sightings: [good, { ...good, lat: null }] }));
    const one = createSession({ storage: st }).getSnapshot();
    expect(one.phase).toBe('moving');
    expect(one.sightings).toHaveLength(1);
  });
  it('updatePosition emits only on meaningful baseline change', () => {
    const s = createSession({ storage: memStore() });
    s.start();
    s.recordSighting({ lat: 46, lon: 8, bearing: 90, accuracy: 5, pitch: 0 });
    let n = 0;
    s.subscribe(() => n++);
    const p = destination({ lat: 46, lon: 8 }, 0, 100);
    s.updatePosition(p);
    s.updatePosition(p);
    s.updatePosition(destination({ lat: 46, lon: 8 }, 0, 100.4));
    expect(n).toBe(1);
    s.updatePosition(destination({ lat: 46, lon: 8 }, 0, 110));
    expect(n).toBe(2);
  });
});
