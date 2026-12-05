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
      const txn = this.db.transaction("kv", mode);
      const request = run(txn.objectStore("kv"));

      txn.oncomplete = () => resolve(request.result);
      txn.onerror = () => reject(txn.error);
      txn.onabort = () => reject(txn.error);
    });
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.txn("readonly", (store) => store.get(key));
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.txn("readwrite", (store) => store.put(value, key));
  }

  async del(key: string): Promise<void> {
    await this.txn("readwrite", (store) => store.delete(key));
  }

  async entries<T>(prefix: string): Promise<[string, T][]> {
    return new Promise((resolve, reject) => {
      const out: [string, T][] = [];
      const txn = this.db.transaction("kv", "readonly");
      const range = IDBKeyRange.bound(prefix, prefix + "￿");
      const req = txn.objectStore("kv").openCursor(range);

      req.onsuccess = () => {
        const cursor = req.result;

        if (cursor) {
          out.push([cursor.key as string, cursor.value as T]);
          cursor.continue();
        }
      };

      txn.oncomplete = () => resolve(out);
      txn.onerror = () => reject(txn.error);
    });
  }

  close(): void {
    this.db.close();
  }
}
