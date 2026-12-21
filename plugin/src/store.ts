import { dbName, META } from "./keys";

// eslint-disable-next-line id-length
export class KV {
  private constructor(private db: IDBDatabase) {}

  static open(name: string): Promise<KV> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);

      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onsuccess = () => resolve(new KV(req.result));
      req.onerror = () => reject(req.error);
    });
  }

  private txn<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction("kv", mode);
      const request = run(transaction.objectStore("kv"));

      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  get<T>(storeKey: string): Promise<T | undefined> {
    return this.txn("readonly", (store) => store.get(storeKey));
  }

  async set(storeKey: string, value: unknown): Promise<void> {
    await this.txn("readwrite", (store) => store.put(value, storeKey));
  }

  async del(storeKey: string): Promise<void> {
    await this.txn("readwrite", (store) => store.delete(storeKey));
  }

  async entries<T>(prefix: string): Promise<[string, T][]> {
    return new Promise((resolve, reject) => {
      const out: [string, T][] = [];
      const transaction = this.db.transaction("kv", "readonly");
      const range = IDBKeyRange.bound(prefix, prefix + "￿");
      const req = transaction.objectStore("kv").openCursor(range);

      req.onsuccess = () => {
        const cursor = req.result;

        if (cursor) {
          out.push([cursor.key as string, cursor.value as T]);
          cursor.continue();
        }
      };

      transaction.oncomplete = () => resolve(out);
      transaction.onerror = () => reject(transaction.error);
    });
  }

  close(): void {
    this.db.close();
  }
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);

    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

/** Copies a database: same version, object stores, key paths, keys and values. */
async function copyDb(from: string, to: string): Promise<void> {
  const open = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(from);

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const src = await open;

  try {
    const dst = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(to, src.version);

      req.onupgradeneeded = () => {
        const txn = src.transaction([...src.objectStoreNames], "readonly");

        for (const name of src.objectStoreNames) {
          const old = txn.objectStore(name);
          const made = req.result.createObjectStore(name, { keyPath: old.keyPath, autoIncrement: old.autoIncrement });

          for (const index of old.indexNames) {
            const idx = old.index(index);

            made.createIndex(index, idx.keyPath, { unique: idx.unique, multiEntry: idx.multiEntry });
          }
        }
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    try {
      for (const name of src.objectStoreNames) {
        const read = src.transaction(name, "readonly").objectStore(name);
        const [keys, values] = await Promise.all([idbRequest(read.getAllKeys()), idbRequest(read.getAll())]);
        const txn = dst.transaction(name, "readwrite");
        const out = txn.objectStore(name);

        keys.forEach((key, i) => out.put(values[i], out.keyPath === null ? key : undefined));
        await new Promise<void>((resolve, reject) => {
          txn.oncomplete = () => resolve();
          txn.onerror = () => reject(txn.error);
          txn.onabort = () => reject(txn.error);
        });
      }
    } finally {
      dst.close();
    }
  } finally {
    src.close();
  }
}

/** Moves the databases of one local namespace to another. Writes a marker as the last write; the old databases go only after it. A repeat run after a crash is safe. */
export async function migrateStores(oldNs: string, newNs: string): Promise<void> {
  if (oldNs === newNs) return;

  const names = (await indexedDB.databases()).map((db) => db.name ?? "");
  const oldKv = dbName(oldNs);
  const newKv = dbName(newNs);
  const old = names.filter((name) => name === oldKv || name.startsWith(`${oldNs}:doc:`));
  let migrated = false;

  if (names.includes(newKv)) {
    const store = await KV.open(newKv);

    migrated = (await store.get(META.MIGRATED)) !== undefined;
    store.close();
  }

  if (!migrated) {
    if (!names.includes(oldKv)) return;

    for (const name of old.filter((file) => file !== oldKv)) await copyDb(name, `${newNs}${name.slice(oldNs.length)}`);

    await copyDb(oldKv, newKv);

    const store = await KV.open(newKv);

    await store.set(META.MIGRATED, true);
    store.close();
  }

  for (const name of old.sort((first) => (first === oldKv ? -1 : 0))) await deleteDb(name);
}
