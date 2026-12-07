export interface PickBox {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Hit-slop radius (px): pills are 18 px tall, so taps within this distance of a pill still select it. */
export const PICK_SLOP = 22;

/** Distance (px) from a point to a box; 0 when inside. */
export function distToBox(x: number, y: number, b: PickBox): number {
  const dx = Math.max(b.left - x, 0, x - (b.left + b.width));
  const dy = Math.max(b.top - y, 0, y - (b.top + b.height));
  return Math.hypot(dx, dy);
}

/** Id of the box nearest to the tap within `slop` px (ties: first), or null. Replaces enlarging pills so neighbours never steal taps. */
export function pickNearest(x: number, y: number, boxes: Iterable<PickBox>, slop = PICK_SLOP): string | null {
  let best: string | null = null;
  let bd = Infinity;
  for (const b of boxes) {
    const d = distToBox(x, y, b);
    if (d <= slop && d < bd) {
      bd = d;
      best = b.id;
    }
  }
  return best;
}
