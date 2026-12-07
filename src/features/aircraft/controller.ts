import { createAircraftSource, type AircraftSource, type FetchLike, type Provider } from './sources';
import { createMslConverter, loadGeoid, type UndulationFn } from './msl';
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
  /** Geoid loader (tests). Default lazy-imports src/sensors/geoid. Resolve null to skip the MSL correction. */
  loadGeoid?: () => Promise<UndulationFn | null>;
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
  /** Airborne aircraft in the latest poll (0 before the first one). */
  readonly count: number;
  /** Fires with the airborne count after every successful poll. Returns unsubscribe. */
  onCount(cb: (n: number) => void): () => void;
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
  const countCbs = new Set<(n: number) => void>();
  let conv: ReturnType<typeof createMslConverter> | null = null;
  const geoidLoader = opts.loadGeoid ?? loadGeoid;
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
      // alt_geom is ellipsoidal; convert to MSL (the eye elevation datum) before anyone uses it.
      let list = res.aircraft;
      if (list.some((a) => a.altEllipsoidal)) {
        const n = await geoidLoader().catch(() => null);
        if (n) list = (conv ??= createMslConverter(n))(list);
      }
      if (gen === generation && running) {
        latest = list;
        const u = { aircraft: list, provider: res.provider, ts: now() };
        for (const cb of [...updateCbs]) cb(u);
        const n = list.filter((a) => !a.onGround).length;
        for (const cb of [...countCbs]) cb(n);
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
      void geoidLoader().catch(() => null); // prefetch the chunk so the first poll is not delayed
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
    get count() {
      return latest.filter((a) => !a.onGround).length;
    },
    onCount(cb) {
      countCbs.add(cb);
      return () => countCbs.delete(cb);
    },
    isRunning: () => running,
  };
}
