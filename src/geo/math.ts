export interface LatLon {
  lat: number;
  lon: number;
}

export const EARTH_RADIUS = 6371000;
/** Terrestrial refraction coefficient. */
export const REFRACTION_K = 0.13;

export const toRad = (d: number): number => (d * Math.PI) / 180;
export const toDeg = (r: number): number => (r * 180) / Math.PI;

/** Normalise to [0, 360). */
export const norm360 = (d: number): number => ((d % 360) + 360) % 360;

/** Signed smallest difference a - b in (-180, 180]. */
export function angleDiff(a: number, b: number): number {
  const d = norm360(a - b);
  return d > 180 ? d - 360 : d;
}

export function haversine(a: LatLon, b: LatLon): number {
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const dp = p2 - p1;
  const dl = toRad(b.lon - a.lon);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a to b in degrees [0, 360). */
export function bearingTo(a: LatLon, b: LatLon): number {
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const dl = toRad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return norm360(toDeg(Math.atan2(y, x)));
}

export function destination(origin: LatLon, bearingDeg: number, dist: number): LatLon {
  const ang = dist / EARTH_RADIUS;
  const br = toRad(bearingDeg);
  const p1 = toRad(origin.lat);
  const l1 = toRad(origin.lon);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(ang) + Math.cos(p1) * Math.sin(ang) * Math.cos(br));
  const l2 =
    l1 +
    Math.atan2(Math.sin(br) * Math.sin(ang) * Math.cos(p1), Math.cos(ang) - Math.sin(p1) * Math.sin(p2));
  return { lat: toDeg(p2), lon: ((toDeg(l2) + 540) % 360) - 180 };
}

/** Apparent drop of the line of sight due to Earth curvature, reduced by refraction. */
export function curvatureDrop(d: number): number {
  return ((d * d) / (2 * EARTH_RADIUS)) * (1 - REFRACTION_K);
}
