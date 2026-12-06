import { createAircraftSource, type AircraftSource, type FetchLike, type Provider } from './sources';
import type { Aircraft, Observer } from './types';

export interface ControllerOptions {
  getObserver: () => Observer | null | undefined;
  fetchImpl?: FetchLike;
  /** Query radius in km. Default 40. */
  radiusKm?: number;
  providers?: Provider[];
  /** Min ms between polls (>= 10000 enforced). */
  minIntervalMs?: number;
  now?: () => number;
  /** Override for tests/special environments. */
  isHidden?: () => boolean;
  source?: AircraftSource;
}

export interface AircraftUpdate {
  aircraft: Aircraft[];
  provider: string;
  ts: number;
}

export interface AircraftController {
  start(): void;
  stop(): void;
  /** Subscribe to poll results. Returns unsubscribe. */
  onUpdate(cb: (u: AircraftUpdate) => void): () => void;
  onError(cb: (e: unknown) => void): () => void;
  getAircraft(): Aircraft[];
  isRunning(): boolean;
}

export function createAircraftController(opts: ControllerOptions): AircraftController {
  const now = opts.now ?? (() => Date.now());
  const radiusKm = opts.radiusKm ?? 40;
  const source =
    opts.source ??
    createAircraftSource({
      fetchImpl: opts.fetchImpl,
      providers: opts.providers,
      minIntervalMs: opts.minIntervalMs,
      now,
    });
  const isHidden = opts.isHidden ?? (() => typeof document !== 'undefined' && document.hidden);
  const updateCbs = new Set<(u: AircraftUpdate) => void>();
  const errCbs = new Set<(e: unknown) => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let inflight = false;
  // Bumped on every stop(); results of fetches started in an older generation are dropped.
  let generation = 0;
  let latest: Aircraft[] = [];
  // First poll is allowed immediately.
  let noObserverRetryMs = 2000;

  function clear(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function schedule(delay: number): void {
    clear();
    if (!running || isHidden()) return; // resumed by visibilitychange
    timer = setTimeout(tick, Math.max(0, delay));
  }

  async function tick(): Promise<void> {
    timer = null;
    if (!running || inflight) return;
    if (isHidden()) return;
    const obs = opts.getObserver();
    if (!obs) return schedule(noObserverRetryMs);
    const wait = source.nextAllowedAt() - now();
    if (wait > 0) return schedule(wait);
    inflight = true;
    const gen = generation;
    try {
      const res = await source.fetchNearby(obs.lat, obs.lon, radiusKm);
      if (gen === generation && running) {
        latest = res.aircraft;
        const u = { aircraft: res.aircraft, provider: res.provider, ts: now() };
        for (const cb of [...updateCbs]) cb(u);
      }
    } catch (e) {
      if (gen === generation && running) for (const cb of [...errCbs]) cb(e);
    } finally {
      if (gen === generation) inflight = false;
    }
    if (gen !== generation || !running) return;
    schedule(Math.max(source.nextAllowedAt() - now(), 1000));
  }

  const onVis = (): void => {
    if (!running) return;
    if (isHidden()) clear();
    else schedule(Math.max(0, source.nextAllowedAt() - now()));
  };

  return {
    start() {
      if (running) return;
      running = true;
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
      schedule(0);
    },
    stop() {
      running = false;
      generation++;
      inflight = false;
      clear();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    },
    onUpdate(cb) {
      updateCbs.add(cb);
      return () => updateCbs.delete(cb);
    },
    onError(cb) {
      errCbs.add(cb);
      return () => errCbs.delete(cb);
    },
    getAircraft: () => latest,
    isRunning: () => running,
  };
}
