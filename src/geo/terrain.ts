export const TILE_SIZE = 256;
const MAX_LAT = 85.0511287798;
const FAILURE_COOLDOWN_MS = 20_000;
const MAX_FAILURES = 256;
export const FETCH_TIMEOUT_MS = 10_000;
export const MIN_ELEVATION = -11000;
export const MAX_ELEVATION = 9000;
/** Sentinel for invalid / no-data samples in stored (Int16) tiles. */
export const INVALID_ELEVATION = -32768;
/** Bytes per stored tile (Int16 per pixel). */
export const TILE_BYTES = TILE_SIZE * TILE_SIZE * 2;

/** fetch() that aborts after `ms` (AbortSignal.timeout, or AbortController fallback for older Safari). */
export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = FETCH_TIMEOUT_MS): Promise<Response> {
  const outer = init.signal ?? undefined; // caller's cancellation, combined with the timeout
  if (!outer && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const onAbort = (): void => ctrl.abort();
  if (outer?.aborted) ctrl.abort();
  else outer?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

/**
 * Returns TILE_SIZE*TILE_SIZE elevations in metres, row-major. Int16Array (whole metres, INVALID_ELEVATION
 * = no data) is stored as is; a Float32Array (NaN = no data) is rounded into an Int16Array on insert.
 */
export type TileFetcher = (z: number, x: number, y: number, signal?: AbortSignal) => Promise<Int16Array | Float32Array>;

function toInt16(t: Int16Array | Float32Array): Int16Array {
  if (t instanceof Int16Array) return t;
  const out = new Int16Array(t.length);
  for (let i = 0; i < t.length; i++) {
    const v = t[i]!;
    out[i] = v >= MIN_ELEVATION && v <= MAX_ELEVATION ? Math.round(v) : INVALID_ELEVATION;
  }
  return out;
}

/**
 * Terrarium: elevation = (R*256 + G + B/256) - 32768.
 * Rounded to whole metres. Values outside [MIN_ELEVATION, MAX_ELEVATION] (e.g. canvas readback
 * noise) become INVALID_ELEVATION.
 */
export function decodeTerrarium(rgba: ArrayLike<number>): Int16Array {
  const out = new Int16Array(TILE_SIZE * TILE_SIZE);
  for (let i = 0; i < out.length; i++) {
    const v = rgba[i * 4] * 256 + rgba[i * 4 + 1] + rgba[i * 4 + 2] / 256 - 32768;
    out[i] = v >= MIN_ELEVATION && v <= MAX_ELEVATION ? Math.round(v) : INVALID_ELEVATION;
  }
  return out;
}

export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

export const fetchTerrariumTile: TileFetcher = async (z, x, y, signal) => {
  const res = await fetchWithTimeout(
    TERRARIUM_URL.replace('{z}', `${z}`).replace('{x}', `${x}`).replace('{y}', `${y}`),
    signal ? { signal } : {},
  );
  if (!res.ok) throw new Error(`Elevation tile ${z}/${x}/${y}: HTTP ${res.status}`);
  const blob = await res.blob();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  } catch {
    bitmap = await createImageBitmap(blob); // options unsupported
  }
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(TILE_SIZE, TILE_SIZE).getContext('2d', { willReadFrequently: true });
  } else {
    const c = document.createElement('canvas');
    c.width = c.height = TILE_SIZE;
    ctx = c.getContext('2d', { willReadFrequently: true });
  }
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return decodeTerrarium(ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data);
};

/** Fractional global pixel coordinates at zoom z. */
function globalPixel(lat: number, lon: number, z: number): { gx: number; gy: number } {
  const n = 2 ** z * TILE_SIZE;
  const la = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  const gx = ((lon + 180) / 360) * n;
  const gy = ((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n;
  return { gx: gx - 0.5, gy: gy - 0.5 }; // pixel centres
}

export interface TerrainOptions {
  /** Cache budget in tiles (128 KB each). If both are given the smaller budget wins. */
  maxTiles?: number;
  /** Cache budget in bytes (default, if neither option is given: 64 tiles = 8 MB). */
  maxBytes?: number;
  /** Max tile requests in flight at once (default 6); the rest queue, nearest first. */
  maxConcurrent?: number;
}

/** Per-request options: `priority` (lower loads first, e.g. distance from the observer) and `signal` (cancel when no longer needed). */
export interface LoadOptions {
  signal?: AbortSignal;
  priority?: number;
}

const DEFAULT_TILE_CONCURRENCY = 6;
/** Zoom and probe radius of the shared observer-ground datum (Terrain.groundAt). */
export const GROUND_ZOOM = 14;
const GROUND_RADIUS_M = 25;
/** Background prefetch queues behind any interactive (distance-prioritised) request. */
const PREFETCH_PRIORITY = 1e9;

interface TileJob {
  key: string;
  z: number;
  x: number;
  y: number;
  priority: number;
  seq: number;
  started: boolean;
  ctl: AbortController;
  /** Callers still interested; the fetch is cancelled (or dequeued) only when this reaches zero. */
  waiters: number;
  promise: Promise<Int16Array>;
  resolve: (d: Int16Array) => void;
  reject: (e: Error) => void;
}

export interface TileRef {
  z: number;
  x: number;
  y: number;
}

export interface PrefetchOptions {
  signal?: AbortSignal;
  /** Parallel tile fetches (default 6). */
  concurrency?: number;
  /** Called after each tile settles (loaded or failed). */
  onProgress?: (done: number, total: number) => void;
}

function abortError(): Error {
  return typeof DOMException !== 'undefined'
    ? new DOMException('Tile prefetch aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

/** Metres per DEM pixel at latitude `lat` and Terrarium zoom `z`. */
export function pixelSizeM(lat: number, z: number): number {
  return (40075016 * Math.cos((lat * Math.PI) / 180)) / (TILE_SIZE * 2 ** z);
}

/**
 * Tiles (zoom z, incl. bilinear neighbours) covering the annulus rMin..rMax metres around a point.
 * Probed on a polar grid with spacing a quarter of the tile edge, so every tile overlapping the
 * annulus by more than a sliver is included. Deterministic order: by increasing radius.
 */
export function tilesForRadius(lat: number, lon: number, z: number, rMin: number, rMax: number): TileRef[] {
  const tileM = pixelSizeM(lat, z) * TILE_SIZE;
  const spacing = tileM / 4;
  const out = new Map<number, TileRef>();
  const R = 6371008.8;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const probe = (plat: number, plon: number): void => {
    const { gx, gy } = globalPixel(plat, plon, z);
    const n = 2 ** z;
    for (const dx of [0, 1]) {
      for (const dy of [0, 1]) {
        const ix = Math.floor(gx) + dx;
        const iy = Math.floor(gy) + dy;
        const tx = (((Math.floor(ix / TILE_SIZE) % n) + n) % n);
        const ty = Math.max(0, Math.min(n - 1, Math.floor(iy / TILE_SIZE)));
        const k = tx * 16384 + ty;
        if (!out.has(k)) out.set(k, { z, x: tx, y: ty });
      }
    }
  };
  for (let r = rMin === 0 ? 0 : rMin; r <= rMax + spacing; r += spacing) {
    const rr = Math.min(r, rMax);
    if (rr === 0) {
      probe(lat, lon);
      continue;
    }
    const nAz = Math.max(8, Math.ceil((2 * Math.PI * rr) / spacing));
    const ang = rr / R;
    for (let i = 0; i < nAz; i++) {
      const br = (i / nAz) * 2 * Math.PI;
      const p2 = Math.asin(Math.sin(p1) * Math.cos(ang) + Math.cos(p1) * Math.sin(ang) * Math.cos(br));
      const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(ang) * Math.cos(p1), Math.cos(ang) - Math.sin(p1) * Math.sin(p2));
      probe((p2 * 180) / Math.PI, (((l2 * 180) / Math.PI + 540) % 360) - 180);
    }
  }
  return [...out.values()];
}

export class Terrain {
  private readonly cache = new Map<string, Int16Array>(); // insertion order = LRU order
  private readonly failures = new Map<string, { at: number; error: Error }>();
  private readonly maxTiles: number;
  private readonly maxConcurrent: number;
  private readonly queue: TileJob[] = [];
  private readonly jobs = new Map<string, TileJob>();
  private active = 0;
  private seq = 0;

  constructor(
    private readonly fetchTile: TileFetcher = fetchTerrariumTile,
    opts: TerrainOptions = {},
  ) {
    const byBytes = opts.maxBytes === undefined ? undefined : opts.maxBytes / TILE_BYTES;
    const cap = Math.min(opts.maxTiles ?? Infinity, byBytes ?? Infinity);
    this.maxTiles = Math.max(1, Math.floor(Number.isFinite(cap) ? cap : 64));
    this.maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrent ?? DEFAULT_TILE_CONCURRENCY));
  }

  private tileCoords(z: number, gx: number, gy: number): { tx: number; ty: number; px: number; py: number } {
    const n = 2 ** z;
    const ix = Math.floor(gx);
    const iy = Math.floor(gy);
    const tx = Math.floor(ix / TILE_SIZE);
    const ty = Math.floor(iy / TILE_SIZE);
    return {
      tx: ((tx % n) + n) % n,
      ty: Math.max(0, Math.min(n - 1, ty)),
      px: ix - tx * TILE_SIZE,
      py: Math.max(0, Math.min(TILE_SIZE - 1, iy - ty * TILE_SIZE)),
    };
  }

  /**
   * Cache -> failure cooldown -> shared job. Jobs are queued (lowest `priority` first, then FIFO) and at most
   * `maxConcurrent` run at once. Each caller can cancel via `signal`: its promise rejects at once, and the
   * underlying request is dropped or aborted only when no other caller still wants the tile.
   */
  private loadTile(z: number, x: number, y: number, opts: LoadOptions = {}): Promise<Int16Array> {
    const key = `${z}/${x}/${y}`;
    const hit = this.cached(z, x, y);
    if (hit) return Promise.resolve(hit);
    const { signal } = opts;
    if (signal?.aborted) return Promise.reject(abortError());
    let job = this.jobs.get(key);
    if (job?.ctl.signal.aborted) job = undefined; // being torn down: start afresh
    if (!job) {
      const failed = this.failures.get(key);
      if (failed && Date.now() - failed.at < FAILURE_COOLDOWN_MS) return Promise.reject(failed.error);
      job = this.enqueue(key, z, x, y, opts.priority ?? 0);
    } else if (opts.priority !== undefined && opts.priority < job.priority) {
      job.priority = opts.priority;
    }
    job.waiters++;
    const j = job;
    if (!signal) return j.promise;
    return new Promise<Int16Array>((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortError());
        this.release(j);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      j.promise.then(
        (d) => {
          signal.removeEventListener('abort', onAbort);
          resolve(d);
        },
        (e) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  private enqueue(key: string, z: number, x: number, y: number, priority: number): TileJob {
    let resolve!: (d: Int16Array) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<Int16Array>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => undefined); // waiters handle it; a job whose waiters all left must not be an unhandled rejection
    const job: TileJob = { key, z, x, y, priority, seq: this.seq++, started: false, ctl: new AbortController(), waiters: 0, promise, resolve, reject };
    this.jobs.set(key, job);
    this.queue.push(job);
    this.pump();
    return job;
  }

  /** A caller gave up: drop a queued job nobody wants, or abort its running request. */
  private release(job: TileJob): void {
    if (--job.waiters > 0) return;
    if (!job.started) {
      const i = this.queue.indexOf(job);
      if (i >= 0) this.queue.splice(i, 1);
      this.jobs.delete(job.key);
      job.reject(abortError());
    } else job.ctl.abort();
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      let bi = 0;
      for (let i = 1; i < this.queue.length; i++) {
        const q = this.queue[i]!;
        const b = this.queue[bi]!;
        if (q.priority < b.priority || (q.priority === b.priority && q.seq < b.seq)) bi = i;
      }
      const job = this.queue.splice(bi, 1)[0]!;
      job.started = true;
      this.active++;
      this.fetchTile(job.z, job.x, job.y, job.ctl.signal).then(
        (raw) => {
          const data = toInt16(raw);
          this.finish(job);
          this.failures.delete(job.key);
          this.cache.set(job.key, data);
          while (this.cache.size > this.maxTiles) {
            this.cache.delete(this.cache.keys().next().value as string);
            this.memo = null;
          }
          job.resolve(data);
        },
        (err: unknown) => {
          this.finish(job);
          const error = err instanceof Error ? err : new Error(String(err));
          // A cancelled request says nothing about the tile: no failure cooldown.
          if (!job.ctl.signal.aborted) {
            this.failures.set(job.key, { at: Date.now(), error });
            if (this.failures.size > MAX_FAILURES) this.failures.delete(this.failures.keys().next().value as string);
          }
          job.reject(job.ctl.signal.aborted ? abortError() : error);
        },
      );
    }
  }

  private finish(job: TileJob): void {
    this.active--;
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
    this.pump();
  }

  private cached(z: number, x: number, y: number): Int16Array | undefined {
    const key = `${z}/${x}/${y}`;
    const t = this.cache.get(key);
    if (t) {
      this.cache.delete(key);
      this.cache.set(key, t);
    }
    return t;
  }

  /** The (up to 4) tiles needed for bilinear interpolation at a point. */
  private neighbourhood(lat: number, lon: number, z: number) {
    const { gx, gy } = globalPixel(lat, lon, z);
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    return {
      fx: gx - x0,
      fy: gy - y0,
      px: [
        this.tileCoords(z, x0, y0),
        this.tileCoords(z, x0 + 1, y0),
        this.tileCoords(z, x0, y0 + 1),
        this.tileCoords(z, x0 + 1, y0 + 1),
      ],
    };
  }

  /**
   * Looks up an elevation. `ready` is false if a needed tile is not cached; `value` is null if
   * all four neighbouring samples are invalid (NaN).
   */
  // One-entry memo of the last tile used by the fast path (sequential samples mostly hit the same tile).
  private memo: { z: number; tx: number; ty: number; data: Int16Array } | null = null;

  private lookup(lat: number, lon: number, z: number): { ready: boolean; value: number | null } {
    // NaN/Infinity coordinates would otherwise turn into "NaN/NaN" tile keys and bogus fetches.
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(z)) return { ready: true, value: null };
    const fast = this.lookupFast(lat, lon, z);
    if (fast !== undefined) return { ready: true, value: fast };
    return this.lookupSlow(lat, lon, z);
  }

  /** Allocation-free bilinear lookup when the 2x2 block lies in one cached tile with valid data; else undefined. */
  private lookupFast(lat: number, lon: number, z: number): number | undefined {
    const { gx, gy } = globalPixel(lat, lon, z);
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const tx = Math.floor(x0 / TILE_SIZE);
    const ty = Math.floor(y0 / TILE_SIZE);
    const px = x0 - tx * TILE_SIZE;
    const py = y0 - ty * TILE_SIZE;
    const n = 2 ** z;
    if (px >= TILE_SIZE - 1 || py >= TILE_SIZE - 1 || tx < 0 || tx >= n || ty < 0 || ty >= n) return undefined;
    let m = this.memo;
    if (!m || m.z !== z || m.tx !== tx || m.ty !== ty) {
      const data = this.cached(z, tx, ty);
      if (!data) return undefined;
      m = this.memo = { z, tx, ty, data };
    }
    const t = m.data;
    const i = py * TILE_SIZE + px;
    const a = t[i]!;
    const b = t[i + 1]!;
    const c = t[i + TILE_SIZE]!;
    const d = t[i + TILE_SIZE + 1]!;
    if (a === INVALID_ELEVATION || b === INVALID_ELEVATION || c === INVALID_ELEVATION || d === INVALID_ELEVATION) return undefined;
    const fx = gx - x0;
    const fy = gy - y0;
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }

  private lookupSlow(lat: number, lon: number, z: number): { ready: boolean; value: number | null } {
    const { fx, fy, px } = this.neighbourhood(lat, lon, z);
    const v: number[] = [];
    for (const p of px) {
      const t = this.cached(z, p.tx, p.ty);
      if (!t) return { ready: false, value: null };
      const e = t[p.py * TILE_SIZE + p.px]!;
      v.push(e === INVALID_ELEVATION ? NaN : e);
    }
    const w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
    let sum = 0;
    let wsum = 0;
    for (let i = 0; i < 4; i++) {
      if (Number.isNaN(v[i])) continue; // invalid sample: renormalise over valid neighbours
      sum += v[i] * w[i];
      wsum += w[i];
    }
    if (wsum <= 1e-9) {
      const valid = v.filter((x) => !Number.isNaN(x));
      return { ready: true, value: valid.length ? valid[0] : null };
    }
    return { ready: true, value: sum / wsum };
  }

  /** Elevation if all needed tiles are already cached (and valid), else null. */
  sample(lat: number, lon: number, z: number): number | null {
    return this.lookup(lat, lon, z).value;
  }

  /** Bilinearly interpolated elevation in metres; fetches tiles as needed. Rejects if a tile fails. */
  async getElevation(lat: number, lon: number, z: number, opts: LoadOptions = {}): Promise<number> {
    const fast = this.lookup(lat, lon, z);
    if (fast.value !== null) return fast.value;
    if (!fast.ready) {
      const { px } = this.neighbourhood(lat, lon, z);
      const unique = new Map(px.map((p) => [`${p.tx}/${p.ty}`, p]));
      await Promise.all([...unique.values()].map((p) => this.loadTile(z, p.tx, p.ty, opts)));
    }
    const r = this.lookup(lat, lon, z);
    if (!r.ready) throw new Error('Elevation tile evicted while sampling');
    if (r.value === null) throw new Error('Elevation data invalid at this location');
    return r.value;
  }

  /**
   * Ground elevation for height-above-ground estimates, robust to DEMs that include roofs (SRTM-style
   * surface models): the lowest of the centre and four points `radiusM` away. A roof-inflated centre
   * sample would otherwise make the observer look lower than they are. Fetches tiles as needed.
   */
  async getGroundElevation(lat: number, lon: number, z: number, radiusM = 25, opts: LoadOptions = {}): Promise<number> {
    const centre = await this.getElevation(lat, lon, z, opts);
    const dLat = radiusM / 111_195;
    const dLon = dLat / Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    const probes: [number, number][] = [[lat + dLat, lon], [lat - dLat, lon], [lat, lon + dLon], [lat, lon - dLon]];
    // Neighbour unavailable (tile failed): ignored, the centre stands. (Reduce after all settle: no shared-min race.)
    const vals = await Promise.all(probes.map(([la, lo]) => this.getElevation(la, lo, z, opts).catch((e: unknown) => {
      if (opts.signal?.aborted) throw e;
      return Infinity;
    })));
    // Opposite probes are averaged: a roof-inflated centre still reads as the surrounding ground, but a plain
    // slope (N 2.5 m higher, S 2.5 m lower) does not drag the datum 2.5 m below the feet like a raw minimum would.
    const pairs = [[vals[0]!, vals[1]!], [vals[2]!, vals[3]!]].map(([a, b]) => (Number.isFinite(a) && Number.isFinite(b) ? (a + b) / 2 : Infinity));
    return Math.min(centre, ...pairs);
  }

  /**
   * THE ground datum under the observer, shared by the height estimate (GPS altitude - ground) and the
   * ray-march start (ground + eye height) so both agree: lowest of the centre and the two opposite-pair means of four points 25 m away
   * at GROUND_ZOOM, which ignores roof-inflated DEM cells without a slope bias. Use this, not getGroundElevation(…, 12).
   */
  async groundAt(lat: number, lon: number, opts: LoadOptions = {}): Promise<number> {
    return this.getGroundElevation(lat, lon, GROUND_ZOOM, GROUND_RADIUS_M, opts);
  }

  /** True if the tile is cached right now. */
  hasTile(t: TileRef): boolean {
    return this.cache.has(`${t.z}/${t.x}/${t.y}`);
  }

  /** Cache capacity in tiles. */
  get capacity(): number {
    return this.maxTiles;
  }

  /**
   * Loads tiles with bounded concurrency. Failed tiles are skipped (their samples read as null) and
   * counted in the result. Rejects with an AbortError as soon as `signal` aborts.
   */
  async prefetchTiles(list: readonly TileRef[], opts: PrefetchOptions = {}): Promise<{ loaded: number; failed: number }> {
    const { signal, onProgress } = opts;
    const conc = Math.max(1, opts.concurrency ?? 6);
    let next = 0;
    let done = 0;
    let failed = 0;
    const worker = async (): Promise<void> => {
      while (next < list.length) {
        if (signal?.aborted) throw abortError();
        const idx = next++;
        const t = list[idx]!;
        try {
          await this.loadTile(t.z, t.x, t.y, { priority: PREFETCH_PRIORITY + idx, signal });
        } catch {
          failed++;
        }
        onProgress?.(++done, list.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, list.length) }, worker));
    if (signal?.aborted) throw abortError();
    return { loaded: list.length - failed, failed };
  }

  get size(): number {
    return this.cache.size;
  }
}
