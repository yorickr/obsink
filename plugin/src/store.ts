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

/** The local namespace of a vault folder. The first folder that opens a vault ID owns its store. Another folder gets its own namespace. */
export async function localNamespace(vaultId: string, folder: string | undefined): Promise<string> {
  if (folder === undefined) return vaultId;

  const store = await KV.open(dbName(vaultId));
  const owner = await store.get<string>(META.FOLDER);

  if (owner === undefined) await store.set(META.FOLDER, folder);

  store.close();

  return owner === undefined || owner === folder ? vaultId : `${vaultId}:${folder}`;
}
