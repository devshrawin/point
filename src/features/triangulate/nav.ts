import { angleDiff, bearingTo, haversine } from '../../geo/math';
import type { LatLon } from '../../geo/math';

export const WALK_SPEED_MS = 5000 / 3600;

export interface NavInfo {
  /** Metres. */
  distance: number;
  /** True bearing from user to pin, [0, 360). */
  bearing: number;
  /** Bearing relative to heading, (-180, 180]; positive = pin is to the right. */
  relativeAngle: number;
  /** Walking time in seconds at 5 km/h (straight line). */
  etaSeconds: number;
}

export function navInfo(user: LatLon, heading: number, pin: LatLon): NavInfo {
  const distance = haversine(user, pin);
  const bearing = bearingTo(user, pin);
  const relativeAngle = angleDiff(bearing, Number.isFinite(heading) ? heading : 0);
  return { distance, bearing, relativeAngle, etaSeconds: distance / WALK_SPEED_MS };
}

export function formatDistance(m: number): string {
  if (!Number.isFinite(m)) return '–';
  if (m < 100) return `${Math.round(m)} m`;
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  const km = m / 1000;
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

const CARD8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const CARD16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

export function cardinal(deg: number, points: 8 | 16 = 8): string {
  const names = points === 16 ? CARD16 : CARD8;
  const n = names.length;
  const idx = Math.round((((deg % 360) + 360) % 360) / (360 / n)) % n;
  return names[idx];
}

export function formatBearing(deg: number): string {
  const d = ((Math.round(deg) % 360) + 360) % 360;
  return `${d}° ${cardinal(deg)}`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds)) return '–';
  const min = Math.round(seconds / 60);
  if (min < 1) return '<1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} h` : `${h} h ${String(m).padStart(2, '0')} min`;
}

/** Human hint like "ahead", "right 40°", "behind". */
export function formatRelative(rel: number): string {
  const a = Math.abs(rel);
  if (a < 10) return 'ahead';
  if (a > 170) return 'behind';
  return `${rel > 0 ? 'right' : 'left'} ${Math.round(a)}°`;
}
