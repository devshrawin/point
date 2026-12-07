import { THUMB_SIZE, thumbnailFromSource } from './compose';
import type { CaptureMeta, CaptureShot, ShotSummary } from './types';

export const MAX_SHOTS = 100;
export { THUMB_SIZE };

/** Storage backend; IndexedDB in the browser, in-memory in tests. */
export interface ShotStore {
  put(shot: CaptureShot): Promise<void>;
  /** Stores `shot` and evicts everything beyond the `max` newest, atomically (one transaction). */
  putEvict(shot: CaptureShot, max: number): Promise<void>;
  get(id: string): Promise<CaptureShot | undefined>;
  getAll(): Promise<CaptureShot[]>;
  /** Newest first, without the full-size blobs. */
  listSummaries(): Promise<ShotSummary[]>;
  delete(id: string): Promise<void>;
  /** False when data only lives in memory (IndexedDB unavailable/failing). */
  readonly persistent: boolean;
}

const byNewest = (a: { createdAt: number; id: string }, b: { createdAt: number; id: string }): number =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

const summary = (s: CaptureShot): ShotSummary => ({ id: s.id, createdAt: s.createdAt, meta: s.meta, thumbBlob: s.thumbBlob });

export function createMemoryStore(): ShotStore {
  const m = new Map<string, CaptureShot>();
  return {
    persistent: false,
    put: async (s) => void m.set(s.id, s),
    putEvict: async (s, max) => {
      m.set(s.id, s);
      const all = [...m.values()].sort(byNewest);
      for (const old of all.slice(Math.max(0, max))) m.delete(old.id);
    },
    get: async (id) => m.get(id),
    getAll: async () => [...m.values()],
    listSummaries: async () => [...m.values()].sort(byNewest).map(summary),
    delete: async (id) => void m.delete(id),
  };
}

/**
 * Caches an async resource (an open IDBDatabase). A failed open is not cached, and
 * `reset()` drops (and closes) the cached value so the next `get()` reopens.
 * `reset(only)` is a no-op for the cache if `only` is no longer the current value.
 */
export interface DbCache<T extends { close(): void }> {
  get(): Promise<T>;
  reset(only?: T): void;
}
export function createDbCache<T extends { close(): void }>(opener: () => Promise<T>): DbCache<T> {
  let cur: Promise<T> | null = null;
  let val: T | undefined;
  const close = (db: T): void => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  };
  return {
    get() {
      if (!cur) {
        const p = opener().then(
          (db) => {
            if (cur === p) val = db;
            return db;
          },
          (e: unknown) => {
            if (cur === p) cur = null;
            throw e;
          },
        );
        cur = p;
      }
      return cur;
    },
    reset(only) {
      if (only && val !== only) return close(only);
      const p = cur;
      cur = null;
      const v = val;
      val = undefined;
      if (v) close(v);
      else void p?.then(close, () => undefined);
    },
  };
}

/**
 * Wraps a primary store: a failing operation resets it and is retried once; if the retry
 * fails too, the wrapper degrades to `fallback` (memory) and `persistent` turns false.
 * While degraded it still (a) reads the primary best-effort and merges it with memory, so shots
 * saved earlier do not vanish from the gallery after one transient failure (e.g. QuotaExceeded),
 * and (b) tries the primary again for each new write; the first success while nothing is held only
 * in memory restores `persistent`.
 */
export function withFallback(primary: ShotStore & { reset(): void }, fallback: ShotStore): ShotStore {
  let degraded = false;
  const quiet = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch {
      primary.reset();
      return undefined;
    }
  };
  const run = async <T>(fn: (s: ShotStore) => Promise<T>): Promise<T> => {
    let err: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fn(primary);
      } catch (e) {
        err = e;
        primary.reset();
      }
    }
    degraded = true;
    console.warn('Capture storage unavailable, keeping shots in memory only', err);
    return fn(fallback);
  };
  const write = async (fn: (s: ShotStore) => Promise<void>): Promise<void> => {
    if (!degraded) return run(fn);
    try {
      await fn(primary);
      // Back to normal only when no shot lives solely in memory (it would be lost on reload).
      if ((await fallback.listSummaries()).length === 0) degraded = false;
    } catch {
      primary.reset();
      await fn(fallback);
    }
  };
  const mergeSummaries = (a: ShotSummary[], b: ShotSummary[]): ShotSummary[] => {
    const seen = new Set(b.map((x) => x.id));
    return [...b, ...a.filter((x) => !seen.has(x.id))].sort(byNewest);
  };
  return {
    get persistent() {
      return !degraded && primary.persistent;
    },
    put: (s) => write((st) => st.put(s)),
    putEvict: (s, max) => write((st) => st.putEvict(s, max)),
    get: async (id) => {
      if (!degraded) return run((st) => st.get(id));
      return (await fallback.get(id)) ?? (await quiet(() => primary.get(id)));
    },
    getAll: async () => {
      if (!degraded) return run((st) => st.getAll());
      const [mem, disk] = await Promise.all([fallback.getAll(), quiet(() => primary.getAll())]);
      const ids = new Set(mem.map((x) => x.id));
      return [...mem, ...(disk ?? []).filter((x) => !ids.has(x.id))].sort(byNewest);
    },
    listSummaries: async () => {
      if (!degraded) return run((st) => st.listSummaries());
      const [mem, disk] = await Promise.all([fallback.listSummaries(), quiet(() => primary.listSummaries())]);
      return mergeSummaries(disk ?? [], mem);
    },
    delete: async (id) => {
      if (!degraded) return run((st) => st.delete(id));
      await fallback.delete(id);
      await quiet(() => primary.delete(id));
    },
  };
}

const DB_NAME = 'point-captures';
const DB_VERSION = 2;
const LEGACY = 'shots'; // v1: whole shot (incl. blobs) per record
const META = 'meta'; // v2: { id, createdAt, meta, thumbBlob }, index 'createdAt'
const BLOBS = 'blobs'; // v2: { id, blob }
const BY_TIME = 'createdAt';

interface BlobRow {
  id: string;
  blob: Blob;
}

const txDone = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });

function upgrade(db: IDBDatabase, tx: IDBTransaction): void {
  if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' }).createIndex(BY_TIME, BY_TIME);
  if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS, { keyPath: 'id' });
  if (db.objectStoreNames.contains(LEGACY)) {
    // v1 -> v2: split each record into meta (+thumb) and blob, then drop the old store.
    const meta = tx.objectStore(META);
    const blobs = tx.objectStore(BLOBS);
    const req = tx.objectStore(LEGACY).openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        const s = c.value as CaptureShot;
        meta.put(summary(s));
        blobs.put({ id: s.id, blob: s.blob } satisfies BlobRow);
        c.continue();
      } else db.deleteObjectStore(LEGACY);
    };
  }
}

/** IndexedDB-backed store without fallback logic (see createIdbStore). */
export function createRawIdbStore(factory: IDBFactory): ShotStore & { reset(): void } {
  let persistAsked = false;
  const cache: DbCache<IDBDatabase> = createDbCache(
    () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => upgrade(req.result, req.transaction!);
        req.onsuccess = () => {
          const db = req.result;
          // The browser closed the connection or another tab wants to upgrade: drop the cached handle.
          db.onclose = () => cache.reset(db);
          db.onversionchange = () => cache.reset(db);
          if (!persistAsked) {
            persistAsked = true;
            try {
              void navigator.storage?.persist?.()?.catch?.(() => undefined);
            } catch {
              /* best effort */
            }
          }
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      }),
  );
  const tx = async (stores: string[], mode: IDBTransactionMode): Promise<IDBTransaction> =>
    (await cache.get()).transaction(stores, mode);
  const row = (s: CaptureShot): [ShotSummary, BlobRow] => [summary(s), { id: s.id, blob: s.blob }];
  const join = (m: ShotSummary, b?: BlobRow): CaptureShot | undefined => (b ? { ...m, blob: b.blob } : undefined);

  return {
    persistent: true,
    reset: () => cache.reset(),
    async put(s) {
      const t = await tx([META, BLOBS], 'readwrite');
      const [m, b] = row(s);
      t.objectStore(META).put(m);
      t.objectStore(BLOBS).put(b);
      await txDone(t);
    },
    async putEvict(s, max) {
      const t = await tx([META, BLOBS], 'readwrite');
      const [m, b] = row(s);
      const metaS = t.objectStore(META);
      const blobS = t.objectStore(BLOBS);
      metaS.put(m);
      blobS.put(b);
      let i = 0;
      const cur = metaS.index(BY_TIME).openKeyCursor(null, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        if (i++ >= max) {
          metaS.delete(c.primaryKey);
          blobS.delete(c.primaryKey);
        }
        c.continue();
      };
      await txDone(t);
    },
    async get(id) {
      const t = await tx([META, BLOBS], 'readonly');
      const m = t.objectStore(META).get(id) as IDBRequest<ShotSummary | undefined>;
      const b = t.objectStore(BLOBS).get(id) as IDBRequest<BlobRow | undefined>;
      await txDone(t);
      return m.result ? join(m.result, b.result) : undefined;
    },
    async getAll() {
      const t = await tx([META, BLOBS], 'readonly');
      const m = t.objectStore(META).getAll() as IDBRequest<ShotSummary[]>;
      const b = t.objectStore(BLOBS).getAll() as IDBRequest<BlobRow[]>;
      await txDone(t);
      const blobs = new Map(b.result.map((r) => [r.id, r]));
      return m.result.flatMap((r) => join(r, blobs.get(r.id)) ?? []);
    },
    async listSummaries() {
      const t = await tx([META], 'readonly');
      const out: ShotSummary[] = [];
      const cur = t.objectStore(META).index(BY_TIME).openCursor(null, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        out.push(c.value as ShotSummary);
        c.continue();
      };
      await txDone(t);
      return out;
    },
    async delete(id) {
      const t = await tx([META, BLOBS], 'readwrite');
      t.objectStore(META).delete(id);
      t.objectStore(BLOBS).delete(id);
      await txDone(t);
    },
  };
}

/**
 * IndexedDB store ('point-captures' v2: 'meta' + 'blobs'; v1 'shots' is migrated) that
 * recovers from closed/failed connections (retry once) and otherwise degrades to a memory
 * store, reporting `persistent === false`.
 */
export function createIdbStore(factory?: IDBFactory): ShotStore {
  const f = factory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  const memory = createMemoryStore();
  if (!f) {
    return { ...memory, persistent: false };
  }
  return withFallback(createRawIdbStore(f), memory);
}

export interface Gallery {
  add(input: { blob: Blob; thumbBlob: Blob; meta: CaptureMeta; createdAt?: number }): Promise<CaptureShot>;
  /** Newest first, full shots (loads every blob; prefer listSummaries for grids). */
  list(): Promise<CaptureShot[]>;
  /** Newest first, without full-size blobs. */
  listSummaries(): Promise<ShotSummary[]>;
  get(id: string): Promise<CaptureShot | undefined>;
  remove(id: string): Promise<void>;
  /** False when shots are only kept in memory and will be lost on reload. */
  readonly persistent: boolean;
}

let seq = 0;
const newId = (t: number): string => `${t.toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function createGallery(store: ShotStore, max: number = MAX_SHOTS): Gallery {
  return {
    async add({ blob, thumbBlob, meta, createdAt }) {
      const t = createdAt ?? Date.now();
      const shot: CaptureShot = { id: newId(t), blob, thumbBlob, createdAt: t, meta };
      await store.putEvict(shot, max);
      return shot;
    },
    list: async () => (await store.getAll()).sort(byNewest),
    listSummaries: () => store.listSummaries(),
    get: (id) => store.get(id),
    remove: (id) => store.delete(id),
    get persistent() {
      return store.persistent;
    },
  };
}

/** Scales an image blob down so its longest side is `size` px (browser only). */
export async function makeThumbnail(blob: Blob, size: number = THUMB_SIZE): Promise<Blob> {
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    try {
      return await thumbnailFromSource(bmp, bmp.width, bmp.height, size);
    } finally {
      bmp.close?.();
    }
  }
  // No createImageBitmap (older Safari): decode through an <img>.
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return await thumbnailFromSource(img, img.naturalWidth, img.naturalHeight, size);
  } finally {
    URL.revokeObjectURL(url);
  }
}
