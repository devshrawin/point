import { destination } from '../../geo/math';
import type { Aircraft } from './types';

export const MAX_EXTRAPOLATE_S = 30;
export const SMOOTH_MS = 2000;
/** Aircraft whose last fix is older than this are dropped (stale data / polling stopped): they would hang frozen in the sky. */
export const STALE_S = 90;

/**
 * Dead-reckon an aircraft to `nowMs` (age capped at 30 s). `lastSeenTs` must be on the client clock
 * (receive time minus reported age) — the parsers in sources.ts guarantee this.
 */
export function extrapolate(a: Aircraft, nowMs: number): Aircraft {
  const dt = Math.min(MAX_EXTRAPOLATE_S, Math.max(0, (nowMs - a.lastSeenTs) / 1000));
  if (dt === 0 || a.onGround) return a;
  let { lat, lon, altM } = a;
  if (a.speedMps !== undefined && a.trackDeg !== undefined && a.speedMps > 0) {
    const p = destination({ lat, lon }, a.trackDeg, a.speedMps * dt);
    lat = p.lat;
    lon = p.lon;
  }
  if (a.vertRateMps !== undefined) altM = Math.max(0, altM + a.vertRateMps * dt);
  return { ...a, lat, lon, altM };
}

interface Offset {
  dLat: number;
  dLon: number;
  dAlt: number;
  at: number;
}

/**
 * Holds the latest poll and returns extrapolated aircraft. When new data arrives,
 * the jump between the old displayed position and the new one is blended out over SMOOTH_MS.
 */
export class Extrapolator {
  private data = new Map<string, Aircraft>();
  private offsets = new Map<string, Offset>();

  setData(list: Aircraft[], nowMs: number): void {
    const next = new Map<string, Aircraft>();
    const offsets = new Map<string, Offset>();
    for (const a of list) {
      const prev = this.data.get(a.id);
      next.set(a.id, a);
      if (prev && !a.onGround) {
        const before = this.displayed(prev, this.offsets.get(a.id), nowMs);
        const after = extrapolate(a, nowMs);
        offsets.set(a.id, {
          dLat: before.lat - after.lat,
          dLon: before.lon - after.lon,
          dAlt: before.altM - after.altM,
          at: nowMs,
        });
      }
    }
    this.data = next;
    this.offsets = offsets;
  }

  private displayed(a: Aircraft, off: Offset | undefined, nowMs: number): Aircraft {
    const e = extrapolate(a, nowMs);
    if (!off) return e;
    const k = 1 - Math.min(1, Math.max(0, (nowMs - off.at) / SMOOTH_MS));
    if (k <= 0) return e;
    return { ...e, lat: e.lat + off.dLat * k, lon: e.lon + off.dLon * k, altM: e.altM + off.dAlt * k };
  }

  get(nowMs: number): Aircraft[] {
    const out: Aircraft[] = [];
    for (const [id, a] of this.data) {
      if (nowMs - a.lastSeenTs > STALE_S * 1000) continue;
      out.push(this.displayed(a, this.offsets.get(id), nowMs));
    }
    return out;
  }
}
