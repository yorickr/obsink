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

  private tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction("kv", mode);
      const r = fn(t.objectStore("kv"));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.tx("readonly", (s) => s.get(key));
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.tx("readwrite", (s) => s.put(value, key));
  }

  async del(key: string): Promise<void> {
    await this.tx("readwrite", (s) => s.delete(key));
  }

  async entries<T>(prefix: string): Promise<[string, T][]> {
    return new Promise((resolve, reject) => {
      const out: [string, T][] = [];
      const t = this.db.transaction("kv", "readonly");
      const range = IDBKeyRange.bound(prefix, prefix + "￿");
      const req = t.objectStore("kv").openCursor(range);
      req.onsuccess = () => {
        const c = req.result;
        if (c) {
          out.push([c.key as string, c.value as T]);
          c.continue();
        }
      };
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
    });
  }

  close(): void {
    this.db.close();
  }
}
