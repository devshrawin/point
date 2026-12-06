import type { PoiKind } from './pois';

export interface LabelInput {
  id: string;
  /** Anchor point on screen (exact point). */
  x: number;
  y: number;
  width: number;
  height: number;
  priority: number;
}

export interface PlacedLabel {
  id: string;
  /** Top-left of the label box. */
  left: number;
  top: number;
  width: number;
  height: number;
  anchorX: number;
  anchorY: number;
  /** True when the label is displaced enough to need a leader line. */
  leader: boolean;
}

export interface DeclutterOptions {
  screenWidth: number;
  screenHeight: number;
  maxLabels?: number;
  /** Gap between labels / anchor (px). */
  gap?: number;
  /** Screen areas labels must not cover (e.g. the main answer label). */
  obstacles?: { left: number; top: number; width: number; height: number }[];
  /** Vertical gap between the anchor and the label's bottom edge (px). Default 10. */
  lift?: number;
}

const overlaps = (a: { left: number; top: number; width: number; height: number }, b: typeof a, gap: number): boolean =>
  a.left < b.left + b.width + gap && b.left < a.left + a.width + gap && a.top < b.top + b.height + gap && b.top < a.top + a.height + gap;

/** Greedy placement by descending priority; labels stack upward from their anchor. */
export function declutter(labels: LabelInput[], opts: DeclutterOptions): PlacedLabel[] {
  const max = opts.maxLabels ?? 25;
  const gap = opts.gap ?? 4;
  const sorted = [...labels].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  const placed: PlacedLabel[] = [];
  for (const l of sorted) {
    if (placed.length >= max) break;
    const left = Math.max(2, Math.min(opts.screenWidth - l.width - 2, l.x - l.width / 2));
    const step = l.height + gap;
    const baseTop = l.y - l.height - (opts.lift ?? 10);
    let found: PlacedLabel | null = null;
    for (let k = 0; k < 12 && !found; k++) {
      const top = baseTop - k * step;
      if (top < 2) break;
      if (top + l.height > opts.screenHeight - 2) continue;
      const box = { left, top, width: l.width, height: l.height };
      // The leader runs from the anchor up to the label: it must not cross an obstacle either (lifting higher only makes it longer).
      const stem = { left: l.x - 1, top: top + l.height, width: 2, height: Math.max(0, l.y - top - l.height) };
      if (opts.obstacles?.some((o) => overlaps(stem, o, 0))) break;
      if (!placed.some((p) => overlaps(box, p, gap)) && !opts.obstacles?.some((o) => overlaps(box, o, gap))) {
        found = { id: l.id, ...box, anchorX: l.x, anchorY: l.y, leader: k > 0 || Math.abs(l.x - (left + l.width / 2)) > 4 };
      }
    }
    if (found) placed.push(found);
  }
  return placed;
}

const KIND_WEIGHT: Record<PoiKind, number> = {
  peak: 5,
  volcano: 5,
  saddle: 1,
  landmark: 3,
  tower: 2.5,
  place: 3,
  building: 1.5,
};

/** Priority: kind weight, elevation (peaks), and nearness. Higher is better. */
export function poiPriority(kind: PoiKind, distanceM: number, elev?: number): number {
  const w = KIND_WEIGHT[kind] ?? 1;
  const elevScore = kind === 'peak' || kind === 'volcano' ? Math.min(3, Math.max(0, (elev ?? 0) / 1500)) : 0;
  const near = 3 / (1 + distanceM / 5000);
  return w + elevScore + near;
}
