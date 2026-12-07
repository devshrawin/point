// Builds the context block sent with an identify request and picks POIs near the view bearing.

export interface CandidatePoi {
  name: string;
  kind?: string;
  lat: number;
  lon: number;
}

export interface ContextPoi {
  name: string;
  kind?: string;
  distanceM: number;
  bearingDeg: number;
}

export interface IdentifyTargetInfo {
  lat: number;
  lon: number;
  distanceM?: number;
  elevationM?: number;
  /** How the target was found, e.g. "terrain", "building", "flat". */
  method?: string;
}

/** What is actually sent: no exact target distance (it would allow back-projecting the user position). */
export type SentTargetInfo = Omit<IdentifyTargetInfo, 'distanceM'>;

export interface IdentifyContext {
  user: { lat: number; lon: number };
  heading?: number;
  pitch?: number;
  target?: SentTargetInfo;
  pois: ContextPoi[];
  localTime: string;
}

export interface BuildContextInput {
  user: { lat: number; lon: number };
  /** Compass heading, degrees clockwise from true north. */
  heading?: number | null;
  pitch?: number | null;
  target?: IdentifyTargetInfo | null;
  pois?: readonly CandidatePoi[];
  now?: Date;
  /** Half-width of the bearing window. Default 10. */
  windowDeg?: number;
  maxPois?: number;
  /** Ignore POIs farther than this. Default 20 km. */
  maxDistanceM?: number;
}

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export const norm360 = (d: number): number => ((d % 360) + 360) % 360;

/** Smallest absolute difference between two bearings, 0..180 (handles the 0/360 wrap). */
export function angleDiff(a: number, b: number): number {
  const d = Math.abs(norm360(a) - norm360(b));
  return d > 180 ? 360 - d : d;
}

export function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLon = rad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(dLon);
  return norm360((Math.atan2(y, x) * 180) / Math.PI);
}

/** Coarse distance: nearest 50 m below 1 km, else nearest 100 m. */
export const bucketDistance = (d: number): number => (d < 1000 ? Math.round(d / 50) * 50 : Math.round(d / 100) * 100);

/** Named POIs within +-windowDeg of heading, nearest first, de-duplicated by name. */
export function selectPois(
  user: { lat: number; lon: number },
  heading: number,
  pois: readonly CandidatePoi[],
  opts: { windowDeg?: number; maxPois?: number; maxDistanceM?: number } = {},
): ContextPoi[] {
  const { windowDeg = 10, maxPois = 8, maxDistanceM = 20_000 } = opts;
  const out: ContextPoi[] = [];
  for (const p of pois) {
    const name = p.name?.trim();
    if (!name || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    const b = bearingDeg(user.lat, user.lon, p.lat, p.lon);
    if (angleDiff(b, heading) > windowDeg) continue;
    const d = distanceM(user.lat, user.lon, p.lat, p.lon);
    if (d > maxDistanceM) continue;
    const poi: ContextPoi = { name, distanceM: bucketDistance(d), bearingDeg: Math.round(b / 5) * 5 % 360 };
    if (p.kind) poi.kind = p.kind;
    out.push(poi);
  }
  out.sort((a, b) => a.distanceM - b.distanceM);
  const seen = new Set<string>();
  return out
    .filter((p) => {
      const k = p.name.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, maxPois);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-12-06 14:05 (Sunday)" in the device's local time. */
export function formatLocalTime(d: Date): string {
  const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getDay()];
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${day})`;
}

/** ~110 m grid: enough to know the area, not the front door. Everything else sent (POI distance/bearing, target) derives from this rounded position or is itself coarse. */
const coarse = (v: number): number => Math.round(v * 1000) / 1000;

export function buildContext(input: BuildContextInput): IdentifyContext {
  const user = { lat: coarse(input.user.lat), lon: coarse(input.user.lon) };
  const ctx: IdentifyContext = {
    user,
    pois: [],
    localTime: formatLocalTime(input.now ?? new Date()),
  };
  if (input.heading != null && Number.isFinite(input.heading)) {
    ctx.heading = Math.round(norm360(input.heading) * 10) / 10;
    ctx.pois = selectPois(user, ctx.heading, input.pois ?? [], input);
  }
  if (input.pitch != null && Number.isFinite(input.pitch)) {
    ctx.pitch = Math.round(Math.max(-90, Math.min(90, input.pitch)) * 10) / 10;
  }
  if (input.target) {
    const t = input.target;
    const target: SentTargetInfo = { lat: coarse(t.lat), lon: coarse(t.lon) };
    if (t.elevationM != null && Number.isFinite(t.elevationM)) target.elevationM = Math.round(t.elevationM);
    if (t.method) target.method = t.method;
    ctx.target = target;
  }
  return ctx;
}

const fold = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Finds the candidate POI the answer's name refers to (exact, else containment of >= 4 chars). */
export function matchPoi<T extends { name: string }>(name: string | null | undefined, pois: readonly T[]): T | null {
  if (!name) return null;
  const n = fold(name);
  if (!n) return null;
  const exact = pois.find((p) => fold(p.name) === n);
  if (exact) return exact;
  return (
    pois.find((p) => {
      const f = fold(p.name);
      return f.length >= 4 && n.length >= 4 && (n.includes(f) || f.includes(n));
    }) ?? null
  );
}
