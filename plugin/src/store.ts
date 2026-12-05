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

  private txn<T>(mode: IDBTransactionMode, func: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const item = this.db.transaction("kv", mode);
      const res = func(item.objectStore("kv"));

      item.oncomplete = () => resolve(res.result);
      item.onerror = () => reject(item.error);
      item.onabort = () => reject(item.error);
    });
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.txn("readonly", (str2) => str2.get(key));
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.txn("readwrite", (text) => text.put(value, key));
  }

  async del(key: string): Promise<void> {
    await this.txn("readwrite", (str) => str.delete(key));
  }

  async entries<T>(prefix: string): Promise<[string, T][]> {
    return new Promise((resolve, reject) => {
      const out: [string, T][] = [];
      const time = this.db.transaction("kv", "readonly");
      const range = IDBKeyRange.bound(prefix, prefix + "￿");
      const req = time.objectStore("kv").openCursor(range);

      req.onsuccess = () => {
        const ctx = req.result;

        if (ctx) {
          out.push([ctx.key as string, ctx.value as T]);
          ctx.continue();
        }
      };

      time.oncomplete = () => resolve(out);
      time.onerror = () => reject(time.error);
    });
  }

  close(): void {
    this.db.close();
  }
}
