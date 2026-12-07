import { angleDiff, norm360 } from '../geo/math';

/**
 * Low-pass filter on a circular quantity (degrees). k in (0,1]: higher = less smoothing.
 * A non-finite `prev` (e.g. a poisoned state) is discarded so the filter always recovers.
 */
export function circularLowPass(prev: number | null, next: number, k: number): number {
  if (prev === null || !Number.isFinite(prev)) return norm360(next);
  return norm360(prev + k * angleDiff(next, prev));
}

export function lowPass(prev: number | null, next: number, k: number): number {
  return prev === null || !Number.isFinite(prev) ? next : prev + k * (next - prev);
}
