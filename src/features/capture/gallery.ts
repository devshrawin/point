import type { CaptureMeta, CaptureShot } from './types';

export const MAX_SHOTS = 100;
export const THUMB_SIZE = 256;

/** Storage backend; IndexedDB in the browser, in-memory in tests. */
export interface ShotStore {
  put(shot: CaptureShot): Promise<void>;
  get(id: string): Promise<CaptureShot | undefined>;
  getAll(): Promise<CaptureShot[]>;
  delete(id: string): Promise<void>;
}

export function createMemoryStore(): ShotStore {
  const m = new Map<string, CaptureShot>();
  return {
    put: async (s) => void m.set(s.id, s),
    get: async (id) => m.get(id),
    getAll: async () => [...m.values()],
    delete: async (id) => void m.delete(id),
  };
}

const DB_NAME = 'point-captures';
const STORE = 'shots';

export function createIdbStore(factory: IDBFactory = indexedDB): ShotStore {
  let dbp: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> =>
    (dbp ??= new Promise((resolve, reject) => {
      const req = factory.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    put: async (s) => void (await run('readwrite', (st) => st.put(s))),
    get: (id) => run<CaptureShot | undefined>('readonly', (st) => st.get(id)),
    getAll: () => run<CaptureShot[]>('readonly', (st) => st.getAll()),
    delete: async (id) => void (await run('readwrite', (st) => st.delete(id))),
  };
}

export interface Gallery {
  add(input: { blob: Blob; thumbBlob: Blob; meta: CaptureMeta; createdAt?: number }): Promise<CaptureShot>;
  /** Newest first. */
  list(): Promise<CaptureShot[]>;
  get(id: string): Promise<CaptureShot | undefined>;
  remove(id: string): Promise<void>;
}

let seq = 0;
const newId = (t: number): string => `${t.toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function createGallery(store: ShotStore, max: number = MAX_SHOTS): Gallery {
  const sorted = async (): Promise<CaptureShot[]> =>
    (await store.getAll()).sort((a, b) => b.createdAt - a.createdAt);
  return {
    async add({ blob, thumbBlob, meta, createdAt }) {
      const t = createdAt ?? Date.now();
      const shot: CaptureShot = { id: newId(t), blob, thumbBlob, createdAt: t, meta };
      await store.put(shot);
      const all = await sorted();
      for (const old of all.slice(max)) await store.delete(old.id);
      return shot;
    },
    list: sorted,
    get: (id) => store.get(id),
    remove: (id) => store.delete(id),
  };
}

/** Scales an image blob down so its longest side is `size` px (browser only). */
export async function makeThumbnail(blob: Blob, size: number = THUMB_SIZE): Promise<Blob> {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, size / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('thumb failed'))), 'image/jpeg', 0.8));
}
