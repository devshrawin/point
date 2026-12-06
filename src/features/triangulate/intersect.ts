import { angleDiff, destination, haversine, bearingTo, toDeg, toRad, norm360 } from '../../geo/math';
import type { LatLon } from '../../geo/math';

export interface BearingLine extends LatLon {
  /** Compass bearing, degrees clockwise from true north. */
  bearing: number;
  /** 1-sigma bearing uncertainty in degrees. */
  sigmaDeg: number;
}

export interface ErrorEllipse {
  /** 1-sigma semi-axes in metres. */
  semiMajor: number;
  semiMinor: number;
  /** Compass bearing of the major axis, [0, 180). */
  orientationDeg: number;
}

export interface Fix extends LatLon {
  distA: number;
  distB: number;
  /** Acute angle between the two lines, degrees (0..90). */
  crossingAngle: number;
  errorEllipse: ErrorEllipse;
}

export const MIN_CROSSING_DEG = 3;
export const MAX_RANGE_M = 200_000;

type V3 = [number, number, number];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: V3): number => Math.sqrt(dot(a, a));
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];

function toVec(p: LatLon): V3 {
  const la = toRad(p.lat);
  const lo = toRad(p.lon);
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
}

function fromVec(v: V3): LatLon {
  return { lat: toDeg(Math.atan2(v[2], Math.hypot(v[0], v[1]))), lon: toDeg(Math.atan2(v[1], v[0])) };
}

/** Unit tangent at p heading along bearing. */
function tangent(p: LatLon, bearing: number): V3 {
  const la = toRad(p.lat);
  const lo = toRad(p.lon);
  const b = toRad(bearing);
  const north: V3 = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)];
  const east: V3 = [-Math.sin(lo), Math.cos(lo), 0];
  return [
    north[0] * Math.cos(b) + east[0] * Math.sin(b),
    north[1] * Math.cos(b) + east[1] * Math.sin(b),
    north[2] * Math.cos(b) + east[2] * Math.sin(b),
  ];
}

/** Front intersection of two great circles (no quality filtering other than "in front"). */
function rawFront(a: LatLon & { bearing: number }, b: LatLon & { bearing: number }): LatLon | null {
  const na = toVec(a);
  const nb = toVec(b);
  const ta = tangent(a, a.bearing);
  const tb = tangent(b, b.bearing);
  const ca = cross(na, ta);
  const cb = cross(nb, tb);
  const x = cross(ca, cb);
  const l = len(x);
  if (l < 1e-12) return null;
  const u = scale(x, 1 / l);
  for (const cand of [u, scale(u, -1)]) {
    if (dot(cand, ta) > 0 && dot(cand, tb) > 0) return fromVec(cand);
  }
  return null;
}

/** Local east/north offset (metres) of p relative to origin (azimuthal equidistant). */
export function toEnu(origin: LatLon, p: LatLon): { e: number; n: number } {
  const d = haversine(origin, p);
  if (d < 1e-9) return { e: 0, n: 0 };
  const b = toRad(bearingTo(origin, p));
  return { e: d * Math.sin(b), n: d * Math.cos(b) };
}

export function fromEnu(origin: LatLon, e: number, n: number): LatLon {
  const d = Math.hypot(e, n);
  if (d < 1e-9) return { lat: origin.lat, lon: origin.lon };
  return destination(origin, norm360(toDeg(Math.atan2(e, n))), d);
}

/** Eigen-decomposition of a symmetric 2x2 covariance in (east, north) metres^2. */
export function covToEllipse(see: number, sne: number, snn: number): ErrorEllipse {
  const tr = see + snn;
  const det = see * snn - sne * sne;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l1 = tr / 2 + disc;
  const l2 = Math.max(0, tr / 2 - disc);
  // Major axis angle measured from east counter-clockwise.
  const theta = 0.5 * Math.atan2(2 * sne, see - snn);
  const bearing = norm360(90 - toDeg(theta)) % 180;
  return { semiMajor: Math.sqrt(l1), semiMinor: Math.sqrt(l2), orientationDeg: bearing };
}

/**
 * Great-circle intersection of two bearing lines. Returns null if the lines are nearly
 * parallel (< 3 deg crossing), the intersection is behind either observer, or farther
 * than 200 km from either.
 */
export function intersectBearings(a: BearingLine, b: BearingLine): Fix | null {
  const d = Math.abs(angleDiff(a.bearing, b.bearing));
  const crossing = Math.min(d, 180 - d);
  if (crossing < MIN_CROSSING_DEG) return null;
  const p = rawFront(a, b);
  if (!p) return null;
  const distA = haversine(a, p);
  const distB = haversine(b, p);
  if (distA > MAX_RANGE_M || distB > MAX_RANGE_M) return null;

  // Propagate bearing sigmas: central-difference sensitivities, independent errors.
  const sens = (which: 'a' | 'b'): { e: number; n: number } => {
    const s = which === 'a' ? a.sigmaDeg : b.sigmaDeg;
    const mk = (delta: number): LatLon | null =>
      which === 'a'
        ? rawFront({ ...a, bearing: a.bearing + delta }, b)
        : rawFront(a, { ...b, bearing: b.bearing + delta });
    const hi = mk(s);
    const lo = mk(-s);
    if (!hi || !lo) return { e: 0, n: 0 };
    const h = toEnu(p, hi);
    const l = toEnu(p, lo);
    return { e: (h.e - l.e) / 2, n: (h.n - l.n) / 2 };
  };
  const ja = sens('a');
  const jb = sens('b');
  const see = ja.e * ja.e + jb.e * jb.e;
  const snn = ja.n * ja.n + jb.n * jb.n;
  const sne = ja.e * ja.n + jb.e * jb.n;
  return {
    lat: p.lat,
    lon: p.lon,
    distA,
    distB,
    crossingAngle: crossing,
    errorEllipse: covToEllipse(see, sne, snn),
  };
}

export interface ManyFix extends LatLon {
  /** Distance from each sighting to the fix, metres (same order as input). */
  distances: number[];
  /** Signed perpendicular residual of each line to the fix, metres (+ = fix is right of line). */
  residuals: number[];
  rmsResidual: number;
  errorEllipse: ErrorEllipse;
}

/**
 * Weighted least-squares fix of >= 2 bearing lines. Solved in a local tangent plane that is
 * re-centred on the estimate each iteration; weights use 1/(sigma * range). Returns null when
 * degenerate (parallel lines) or when the fix lies behind any observer / beyond 200 km.
 */
export function intersectMany(sightings: BearingLine[]): ManyFix | null {
  if (sightings.length < 2) return null;
  let center: LatLon = {
    lat: sightings.reduce((s, x) => s + x.lat, 0) / sightings.length,
    lon: sightings.reduce((s, x) => s + x.lon, 0) / sightings.length,
  };
  // Seed from the first valid pair for faster convergence.
  let ranges = sightings.map(() => 1000);
  let cov: [number, number, number] = [0, 0, 0];
  for (let iter = 0; iter < 8; iter++) {
    let a00 = 0, a01 = 0, a11 = 0, r0 = 0, r1 = 0;
    for (let i = 0; i < sightings.length; i++) {
      const s = sightings[i];
      const o = toEnu(center, s);
      const th = toRad(s.bearing);
      const nx = Math.cos(th);
      const ny = -Math.sin(th);
      const sigmaM = Math.max(1e-6, toRad(Math.max(s.sigmaDeg, 1e-4)) * Math.max(ranges[i], 10));
      const w = 1 / (sigmaM * sigmaM);
      const c = nx * o.e + ny * o.n;
      a00 += w * nx * nx;
      a01 += w * nx * ny;
      a11 += w * ny * ny;
      r0 += w * nx * c;
      r1 += w * ny * c;
    }
    const det = a00 * a11 - a01 * a01;
    if (!(Math.abs(det) > 1e-30)) return null;
    const pe = (a11 * r0 - a01 * r1) / det;
    const pn = (a00 * r1 - a01 * r0) / det;
    cov = [a11 / det, -a01 / det, a00 / det];
    const next = fromEnu(center, pe, pn);
    const moved = Math.hypot(pe, pn);
    center = next;
    ranges = sightings.map((s) => haversine(s, center));
    if (moved < 0.01) break;
  }
  const distances: number[] = [];
  const residuals: number[] = [];
  for (const s of sightings) {
    const d = haversine(s, center);
    if (d > MAX_RANGE_M) return null;
    const rel = angleDiff(bearingTo(s, center), s.bearing);
    if (Math.abs(rel) > 90) return null;
    distances.push(d);
    // Perpendicular offset of fix from the line (+ right).
    residuals.push(-d * Math.sin(toRad(rel)));
  }
  const rms = Math.sqrt(residuals.reduce((t, r) => t + r * r, 0) / residuals.length);
  return {
    lat: center.lat,
    lon: center.lon,
    distances,
    residuals,
    rmsResidual: rms,
    errorEllipse: covToEllipse(cov[0], cov[1], cov[2]),
  };
}

/** Closed polygon ring ([lon, lat] pairs) approximating the error ellipse scaled by k sigma. */
export function ellipseRing(center: LatLon, ell: ErrorEllipse, k = 1, steps = 48): [number, number][] {
  const th = toRad(ell.orientationDeg); // bearing of major axis
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * 2 * Math.PI;
    const u = ell.semiMajor * k * Math.cos(t);
    const v = ell.semiMinor * k * Math.sin(t);
    // major axis direction (east, north) = (sin th, cos th); minor perpendicular.
    const e = u * Math.sin(th) + v * Math.cos(th);
    const n = u * Math.cos(th) - v * Math.sin(th);
    const p = fromEnu(center, e, n);
    ring.push([p.lon, p.lat]);
  }
  return ring;
}

