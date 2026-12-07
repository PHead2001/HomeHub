// Durable tablet storage (docs/modules/devices/README.md, "Offline queue and Undo
// journal"; design 10.3, 11.2). One IndexedDB database, `homehub-device`, with two
// stores keyed by `opId`: `queue` (face actions waiting to sync) and `undo` (the Undo
// journal). Deleted as a whole when the tablet observes its removal (section 13).
// `memoryStore` has the same interface for tests and for browsers without IndexedDB
// (nothing then survives a reload, and the UI never claims it did).

export const DEVICE_DB_NAME = 'homehub-device';
export const DEVICE_DB_VERSION = 1;
export type DeviceStoreName = 'queue' | 'undo';

export type RecordStore<T extends { opId: string }> = {
  /** True when writes survive a reload (IndexedDB), false for the in-memory fallback. */
  readonly durable: boolean;
  all(): Promise<T[]>;
  get(opId: string): Promise<T | undefined>;
  put(value: T): Promise<void>;
  delete(opId: string): Promise<void>;
  clear(): Promise<void>;
};

export function memoryStore<T extends { opId: string }>(): RecordStore<T> {
  const rows = new Map<string, T>();
  const copy = (value: T): T => structuredClone(value);
  return {
    durable: false,
    all: async () => [...rows.values()].map(copy),
    get: async (opId) => (rows.has(opId) ? copy(rows.get(opId)!) : undefined),
    put: async (value) => { rows.set(value.opId, copy(value)); },
    delete: async (opId) => { rows.delete(opId); },
    clear: async () => { rows.clear(); },
  };
}

const request = <R,>(req: IDBRequest<R>): Promise<R> => new Promise<R>((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
});

/**
 * One IndexedDB database of opId-keyed record stores, opened once per page and closed when
 * another tab deletes it. Shared by the tablet's `homehub-device` and a person's
 * `homehub-personal` scanner queue (src/lib/scanner/personal-store.ts).
 */
export function recordDatabase<S extends string>(dbName: string, version: number, storeNames: readonly S[]) {
  let opening: Promise<IDBDatabase> | null = null;
  const openDb = (): Promise<IDBDatabase> => {
    if (opening) return opening;
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of storeNames) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'opId' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab deleting the database (revocation, sign-out) closes this connection.
        db.onversionchange = () => { db.close(); opening = null; };
        resolve(db);
      };
      req.onerror = () => { opening = null; reject(req.error ?? new Error('IndexedDB open failed')); };
      req.onblocked = () => undefined;
    });
    return opening;
  };

  /** The IndexedDB-backed store, or the in-memory one where IndexedDB is missing. */
  const store = <T extends { opId: string }>(name: S): RecordStore<T> => {
    if (typeof indexedDB === 'undefined') return memoryStore<T>();
    const run = async <R,>(mode: IDBTransactionMode, work: (objects: IDBObjectStore) => IDBRequest<R>): Promise<R> => {
      const db = await openDb();
      const tx = db.transaction(name, mode);
      // Attached before the request settles, so the completion is never missed.
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      });
      const [result] = await Promise.all([request(work(tx.objectStore(name))), done]);
      return result;
    };
    return {
      durable: true,
      all: () => run('readonly', (objects) => objects.getAll() as IDBRequest<T[]>),
      get: (opId) => run('readonly', (objects) => objects.get(opId) as IDBRequest<T | undefined>),
      put: async (value) => { await run('readwrite', (objects) => objects.put(value)); },
      delete: async (opId) => { await run('readwrite', (objects) => objects.delete(opId)); },
      clear: async () => { await run('readwrite', (objects) => objects.clear()); },
    };
  };

  /**
   * Deletes the whole database. Best effort and never waits on other tabs: when another tab
   * still has it open the delete is blocked; this resolves `false` at once and the browser
   * finishes the delete when that tab closes its connection (every connection here closes on
   * `versionchange`).
   */
  const remove = async (): Promise<boolean> => {
    if (typeof indexedDB === 'undefined') return true;
    if (opening) {
      try { (await opening).close(); } catch { /* never opened */ }
      opening = null;
    }
    return new Promise<boolean>((resolve) => {
      const req = indexedDB.deleteDatabase(dbName);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      req.onblocked = () => resolve(false);
    });
  };

  return { store, remove };
}

const deviceDatabase = recordDatabase<DeviceStoreName>(DEVICE_DB_NAME, DEVICE_DB_VERSION, ['queue', 'undo']);

/** The IndexedDB-backed store, or the in-memory one where IndexedDB is missing. */
export function deviceStore<T extends { opId: string }>(name: DeviceStoreName): RecordStore<T> {
  return deviceDatabase.store<T>(name);
}

/** Deletes the whole `homehub-device` database (queue and Undo journal); see `recordDatabase`. */
export function deleteDeviceDatabase(): Promise<boolean> {
  return deviceDatabase.remove();
}

/** The cross-tab lock every queue reader and writer holds (design 10.3, 11.2). */
export const QUEUE_LOCK = 'homehub-device-queue';

type LockManagerLike = { request: <R>(name: string, callback: () => Promise<R>) => Promise<R> };

const localChains = new Map<string, Promise<unknown>>();

const browserLocks = (): LockManagerLike | undefined =>
  typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManagerLike }).locks : undefined;

/**
 * Runs `work` holding the Web Lock `name` (one owner across tabs). Without the Web Locks
 * API it serializes within this page only.
 */
export function withNamedLock<R>(name: string, work: () => Promise<R>, locks: LockManagerLike | null | undefined = browserLocks()): Promise<R> {
  if (locks) return locks.request(name, work);
  const next = (localChains.get(name) ?? Promise.resolve()).then(work, work);
  localChains.set(name, next.catch(() => undefined));
  return next;
}

/** Runs `work` holding the Web Lock `homehub-device-queue` (one sync owner across tabs). */
export function withQueueLock<R>(work: () => Promise<R>, locks: LockManagerLike | null | undefined = browserLocks()): Promise<R> {
  return withNamedLock(QUEUE_LOCK, work, locks);
}
