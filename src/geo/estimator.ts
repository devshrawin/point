import { angleDiff, haversine } from './math';
import { estimateTarget, type RayInput, type RaycastDeps, type TargetEstimate } from './raycast';

const MIN_INTERVAL_MS = 250; // ~4 Hz
const MAX_BACKOFF_MS = 5000;
export const RUN_TIMEOUT_MS = 15_000;

/** True if the new input differs enough from the last computed one to be worth recomputing. */
export function changedEnough(prev: RayInput | null, next: RayInput): boolean {
  if (!prev) return true;
  return (
    Math.abs(angleDiff(next.bearing, prev.bearing)) >= 0.25 ||
    Math.abs(next.pitch - prev.pitch) >= 0.1 ||
    Math.abs((next.accuracyDeg ?? 15) - (prev.accuracyDeg ?? 15)) >= 1 ||
    next.eyeHeight !== prev.eyeHeight ||
    next.useBuildings !== prev.useBuildings ||
    next.maxDist !== prev.maxDist ||
    haversine(prev, next) >= 3
  );
}

/** Coalesces sensor updates: ≤4 Hz, one computation at a time, skips negligible changes. */
export class TargetEstimator {
  private last: RayInput | null = null;
  private latest: RayInput | null = null;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastRun = 0;
  private generation = 0;
  private errors = 0;

  constructor(
    private readonly deps: RaycastDeps,
    private readonly onResult: (r: TargetEstimate) => void,
    private readonly onError: (e: Error) => void,
    private readonly timeoutMs = RUN_TIMEOUT_MS,
  ) {}

  update(input: RayInput): void {
    this.latest = input;
    if (!changedEnough(this.last, input)) return;
    this.schedule();
  }

  /** Discard cached inputs so the next update recomputes. */
  invalidate(): void {
    this.last = null;
    this.generation++;
  }

  private schedule(): void {
    if (this.running || this.timer) return;
    const interval =
      this.errors > 0 ? Math.min(MAX_BACKOFF_MS, MIN_INTERVAL_MS * 2 ** this.errors) : MIN_INTERVAL_MS;
    const wait = Math.max(0, interval - (Date.now() - this.lastRun));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, wait);
  }

  private async run(): Promise<void> {
    const input = this.latest;
    if (!input || this.running) return;
    this.running = true;
    const gen = this.generation;
    this.last = input;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Target estimation timed out')), this.timeoutMs);
      });
      const result = await Promise.race([estimateTarget(input, this.deps), timeout]);
      this.errors = 0;
      if (gen === this.generation) this.onResult(result);
    } catch (e) {
      this.errors++;
      this.last = null; // retry on next update (with backoff)
      this.onError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      clearTimeout(timer);
      this.running = false;
      this.lastRun = Date.now();
      if (this.latest && changedEnough(this.last, this.latest)) this.schedule();
    }
  }
}
