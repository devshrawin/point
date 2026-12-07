import { angleDiff, bearingTo, destination, haversine, toDeg } from '../../geo/math';
import type { LatLon } from '../../geo/math';
import { intersectBearings, intersectMany } from './intersect';
import type { BearingLine, ErrorEllipse } from './intersect';

export const SESSION_KEY = 'point.tri.session';
export const MIN_BASELINE_FRACTION = 0.05;
export const RECOMMENDED_CROSSING_DEG = 20;
export const DEFAULT_EXPECTED_DISTANCE = 2000;
export const DEFAULT_HEADING_SIGMA_DEG = 3;

export type Phase = 'idle' | 'aim1' | 'moving' | 'result';

export interface Sighting {
  lat: number;
  lon: number;
  bearing: number;
  /** GPS horizontal accuracy, metres. */
  accuracy: number;
  /** Camera pitch in degrees (informational). */
  pitch: number;
  /** Epoch ms. */
  ts: number;
  /** Compass heading 1-sigma, degrees (default 3). */
  headingSigmaDeg?: number;
}

export interface TriResult extends LatLon {
  /** Distance from the most recent sighting to the fix, metres. */
  distance: number;
  /** Distance from each sighting, in order. */
  distances: number[];
  crossingAngle: number;
  errorEllipse: ErrorEllipse;
  /** Conservative scalar error (semi-major axis), metres. */
  errorM: number;
  rmsResidual: number;
  n: number;
}

export interface Snapshot {
  phase: Phase;
  expectedDistance: number;
  sightings: Sighting[];
  livePosition: (LatLon & { accuracy?: number }) | null;
  /** Distance between the live position and the first sighting. */
  baseline: number | null;
  minBaseline: number;
  /** Crossing angle a 2nd sighting taken now would have, assuming the target is at expectedDistance. */
  predictedCrossing: number | null;
  recommendedCrossing: number;
  /** True when baseline and predicted crossing both meet the recommendation. */
  ready: boolean;
  result: TriResult | null;
  warning: string | null;
}

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface SessionOptions {
  storage?: StorageLike | null;
  now?: () => number;
}

/** Effective angular sigma: compass error plus GPS error seen from the expected range. */
export function effectiveSigmaDeg(s: Sighting, expectedDistance: number): number {
  const h = s.headingSigmaDeg ?? DEFAULT_HEADING_SIGMA_DEG;
  const g = toDeg(Math.atan2(Math.max(0, s.accuracy), Math.max(1, expectedDistance)));
  return Math.sqrt(h * h + g * g);
}

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** True if a restored sighting has finite numbers within sane ranges. */
export function validSighting(x: unknown): x is Sighting {
  if (!x || typeof x !== 'object') return false;
  const s = x as Record<string, unknown>;
  return (
    fin(s.lat) &&
    Math.abs(s.lat) <= 90 &&
    fin(s.lon) &&
    Math.abs(s.lon) <= 180 &&
    fin(s.bearing) &&
    s.bearing >= -360 &&
    s.bearing <= 720 &&
    fin(s.accuracy) &&
    s.accuracy >= 0 &&
    fin(s.pitch) &&
    Math.abs(s.pitch) <= 180 &&
    fin(s.ts) &&
    (s.headingSigmaDeg === undefined || (fin(s.headingSigmaDeg) && s.headingSigmaDeg > 0 && s.headingSigmaDeg <= 90))
  );
}

const cleanSighting = (s: Sighting): Sighting => ({
  lat: s.lat,
  lon: s.lon,
  bearing: s.bearing,
  accuracy: s.accuracy,
  pitch: s.pitch,
  ts: s.ts,
  ...(s.headingSigmaDeg !== undefined ? { headingSigmaDeg: s.headingSigmaDeg } : {}),
});

export function predictCrossing(first: Sighting, here: LatLon, expectedDistance: number): number {
  const target = destination(first, first.bearing, expectedDistance);
  const b2 = bearingTo(here, target);
  return Math.abs(angleDiff(b2, first.bearing));
}

export function computeResult(sightings: Sighting[], expectedDistance: number): TriResult | null {
  if (sightings.length < 2) return null;
  const lines: BearingLine[] = sightings.map((s) => ({
    lat: s.lat,
    lon: s.lon,
    bearing: s.bearing,
    sigmaDeg: effectiveSigmaDeg(s, expectedDistance),
  }));
  const last = sightings[sightings.length - 1];
  if (sightings.length === 2) {
    const f = intersectBearings(lines[0], lines[1]);
    if (!f) return null;
    return {
      lat: f.lat,
      lon: f.lon,
      distance: f.distB,
      distances: [f.distA, f.distB],
      crossingAngle: f.crossingAngle,
      errorEllipse: f.errorEllipse,
      errorM: f.errorEllipse.semiMajor,
      rmsResidual: 0,
      n: 2,
    };
  }
  const f = intersectMany(lines);
  if (!f) return null;
  let maxCross = 0;
  for (let i = 0; i < lines.length; i++)
    for (let j = i + 1; j < lines.length; j++) {
      const d = Math.abs(angleDiff(lines[i].bearing, lines[j].bearing));
      maxCross = Math.max(maxCross, Math.min(d, 180 - d));
    }
  return {
    lat: f.lat,
    lon: f.lon,
    distance: haversine(last, f),
    distances: f.distances,
    crossingAngle: maxCross,
    errorEllipse: f.errorEllipse,
    errorM: f.errorEllipse.semiMajor,
    rmsResidual: f.rmsResidual,
    n: sightings.length,
  };
}

/** Instruction text for the current step. */
export function stepText(s: Snapshot): string {
  switch (s.phase) {
    case 'idle':
      return 'Start a triangulation to locate a distant target from two viewpoints.';
    case 'aim1':
      return 'Aim at the target and record sighting 1.';
    case 'moving': {
      if (s.warning) return s.warning;
      const base = s.baseline ?? 0;
      if (base < s.minBaseline) {
        return `Walk sideways about ${Math.ceil(s.minBaseline - base)} m more, then aim at the same target.`;
      }
      if (s.predictedCrossing !== null && s.predictedCrossing < s.recommendedCrossing) {
        return 'Move further sideways (perpendicular to the target) for a better angle.';
      }
      return `Aim at the same target and record sighting ${s.sightings.length + 1}.`;
    }
    case 'result':
      return 'Target located. Add another sighting to refine, or save the pin.';
  }
}

export interface TriSession {
  getSnapshot(): Snapshot;
  subscribe(cb: (s: Snapshot) => void): () => void;
  start(opts?: { expectedDistance?: number }): void;
  setExpectedDistance(m: number): void;
  updatePosition(p: LatLon & { accuracy?: number }): void;
  recordSighting(s: Omit<Sighting, 'ts'> & { ts?: number }): Snapshot;
  /** From the result, go back to take another sighting. */
  addAnother(): void;
  /** Drop the most recent sighting. */
  undoLast(): void;
  reset(): void;
}

interface Persisted {
  v: 1;
  phase: Phase;
  expectedDistance: number;
  sightings: Sighting[];
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function createSession(opts: SessionOptions = {}): TriSession {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const now = opts.now ?? Date.now;
  let phase: Phase = 'idle';
  let expectedDistance = DEFAULT_EXPECTED_DISTANCE;
  let sightings: Sighting[] = [];
  let live: (LatLon & { accuracy?: number }) | null = null;
  let warning: string | null = null;
  const subs = new Set<(s: Snapshot) => void>();

  const persist = (): void => {
    if (!storage) return;
    try {
      if (phase === 'idle') storage.removeItem(SESSION_KEY);
      else {
        const p: Persisted = { v: 1, phase, expectedDistance, sightings };
        storage.setItem(SESSION_KEY, JSON.stringify(p));
      }
    } catch {
      /* ignore */
    }
  };

  let lastEmitted: Snapshot | null = null;
  const snapshot = (): Snapshot => {
    const first = sightings[0];
    const minBaseline = expectedDistance * MIN_BASELINE_FRACTION;
    const baseline = first && live ? haversine(first, live) : null;
    const predicted = first && live ? predictCrossing(first, live, expectedDistance) : null;
    const ready =
      phase === 'moving' &&
      baseline !== null &&
      baseline >= minBaseline &&
      predicted !== null &&
      predicted >= RECOMMENDED_CROSSING_DEG;
    return {
      phase,
      expectedDistance,
      sightings: sightings.slice(),
      livePosition: live,
      baseline,
      minBaseline,
      predictedCrossing: predicted,
      recommendedCrossing: RECOMMENDED_CROSSING_DEG,
      ready,
      result: phase === 'result' ? computeResult(sightings, expectedDistance) : null,
      warning,
    };
  };

  const emit = (): Snapshot => {
    const s = snapshot();
    lastEmitted = s;
    for (const cb of [...subs]) cb(s);
    return s;
  };
  const change = (): Snapshot => {
    persist();
    return emit();
  };

  // Restore.
  if (storage) {
    try {
      const raw = storage.getItem(SESSION_KEY);
      if (raw) {
        const p = JSON.parse(raw) as Persisted;
        if (p && p.v === 1 && Array.isArray(p.sightings) && ['aim1', 'moving', 'result'].includes(p.phase)) {
          phase = p.phase;
          expectedDistance = p.expectedDistance > 0 ? p.expectedDistance : DEFAULT_EXPECTED_DISTANCE;
          sightings = p.sightings.filter(validSighting).map(cleanSighting);
          if (sightings.length === 0 && p.phase !== 'aim1') phase = 'aim1';
          if (phase !== 'aim1' && sightings.length === 0) phase = 'aim1';
          // Invalid records may have been dropped above: 'result' needs >= 2 sightings, 'moving' >= 1.
          if (phase === 'result' && sightings.length < 2) phase = 'moving';
          if (phase === 'aim1' && sightings.length > 0) phase = sightings.length === 1 ? 'moving' : 'result';
        }
      }
    } catch {
      /* ignore corrupt */
    }
  }

  return {
    getSnapshot: snapshot,
    subscribe(cb) {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
    start(o) {
      sightings = [];
      warning = null;
      expectedDistance = o?.expectedDistance && o.expectedDistance > 0 ? o.expectedDistance : DEFAULT_EXPECTED_DISTANCE;
      phase = 'aim1';
      change();
    },
    setExpectedDistance(m) {
      if (!(m > 0)) return;
      expectedDistance = m;
      change();
    },
    updatePosition(p) {
      live = p;
      // Only the 'moving' phase displays live data; avoid re-rendering on every GPS tick.
      if (phase !== 'moving') return;
      const snap = snapshot();
      const changed =
        !lastEmitted ||
        snap.ready !== lastEmitted.ready ||
        (snap.baseline === null) !== (lastEmitted.baseline === null) ||
        (snap.baseline !== null && lastEmitted.baseline !== null && Math.abs(snap.baseline - lastEmitted.baseline) > 1);
      if (changed) emit();
    },
    recordSighting(s) {
      if (phase !== 'aim1' && phase !== 'moving') return snapshot();
      sightings.push({ ...s, ts: s.ts ?? now() });
      warning = null;
      if (sightings.length === 1) {
        phase = 'moving';
      } else if (computeResult(sightings, expectedDistance)) {
        phase = 'result';
      } else {
        phase = 'moving';
        warning = 'Lines are nearly parallel or point away from each other. Move sideways and re-aim at the same target.';
        // Keep the bad sighting out so a retry replaces it rather than poisoning a fit.
        sightings.pop();
      }
      return change();
    },
    addAnother() {
      if (phase !== 'result') return;
      phase = 'moving';
      change();
    },
    undoLast() {
      if (sightings.length === 0) return;
      sightings.pop();
      warning = null;
      phase = sightings.length === 0 ? 'aim1' : sightings.length === 1 ? 'moving' : 'result';
      change();
    },
    reset() {
      sightings = [];
      warning = null;
      phase = 'idle';
      change();
    },
  };
}
