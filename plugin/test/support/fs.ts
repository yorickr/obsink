import { dirOf } from "../../src/paths";
import type { VaultFS } from "../../src/fs";

export class FakeFS implements VaultFS {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private clock = 1;
  private listener: {
    modified(p: string): void;
    deleted(p: string): void;
    renamed(a: string, b: string): void;
  } | null = null;
  writes: string[] = [];
  dirs = new Set<string>();
  readonly folder = Math.random().toString(36).slice(2);

  attach(l: FakeFS["listener"]): void {
    this.listener = l;
  }

  private emit(fn: () => void): void {
    setTimeout(fn, 0);
  }

  async list(): Promise<string[]> {
    return [...this.files.keys()];
  }

  async stat(p: string) {
    const f = this.files.get(p);
    return f ? { mtime: f.mtime, size: f.data.length } : null;
  }

  async read(p: string): Promise<string> {
    const f = this.files.get(p);
    if (!f) throw new Error("ENOENT " + p);
    return new TextDecoder().decode(f.data);
  }

  async readBinary(p: string): Promise<Uint8Array> {
    const f = this.files.get(p);
    if (!f) throw new Error("ENOENT " + p);
    return f.data.slice();
  }

  beforeWrite: ((p: string) => void) | null = null;

  async write(p: string, c: string, base?: string): Promise<boolean> {
    const hook = this.beforeWrite;
    this.beforeWrite = null;
    hook?.(p);
    const cur = this.files.get(p);
    if (base !== undefined && cur && new TextDecoder().decode(cur.data) !== base) return false;
    this.writes.push(p);
    this.put(p, new TextEncoder().encode(c));
    return true;
  }

  async writeBinary(p: string, d: Uint8Array): Promise<void> {
    this.writes.push(p);
    this.put(p, d.slice());
  }

  private addDirs(p: string): void {
    for (let d = dirOf(p); d; d = dirOf(d)) this.dirs.add(d);
  }

  async pruneEmptyDirs(p: string): Promise<void> {
    for (let d = dirOf(p); d; d = dirOf(d)) {
      const pre = d + "/";
      if ([...this.files.keys()].some((k) => k.startsWith(pre)) || [...this.dirs].some((k) => k.startsWith(pre)))
        return;
      this.dirs.delete(d);
    }
  }

  private put(p: string, data: Uint8Array): void {
    this.addDirs(p);
    this.files.set(p, { data, mtime: this.clock++ });
    this.emit(() => this.listener?.modified(p));
  }

  async rename(a: string, b: string): Promise<void> {
    const f = this.files.get(a);
    if (!f) throw new Error("ENOENT " + a);
    this.files.delete(a);
    this.files.set(b, f);
    this.addDirs(b);
    this.emit(() => this.listener?.renamed(a, b));
  }

  async remove(p: string): Promise<void> {
    this.files.delete(p);
    this.emit(() => this.listener?.deleted(p));
  }

  text(p: string): string | undefined {
    const f = this.files.get(p);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }

  userWrite(p: string, c: string | Uint8Array): void {
    this.put(p, typeof c === "string" ? new TextEncoder().encode(c) : c);
  }

  userRename(a: string, b: string): void {
    void this.rename(a, b);
  }

  userRemove(p: string): void {
    void this.remove(p);
  }

  clone(): FakeFS {
    const c = new FakeFS();
    for (const [p, f] of this.files) c.files.set(p, { data: f.data.slice(), mtime: f.mtime });
    c.clock = this.clock;
    return c;
  }

  paths(): string[] {
    return [...this.files.keys()].sort();
  }
}

export class FoldingFS extends FakeFS {
  private fold = new Map<string, string>();

  private key(p: string): string {
    return p.toLowerCase();
  }

  async stat(p: string) {
    const real = this.fold.get(this.key(p));
    return real === undefined ? null : super.stat(real);
  }

  async read(p: string): Promise<string> {
    return super.read(this.fold.get(this.key(p)) ?? p);
  }

  async readBinary(p: string): Promise<Uint8Array> {
    return super.readBinary(this.fold.get(this.key(p)) ?? p);
  }

  async write(p: string, c: string, base?: string): Promise<boolean> {
    return super.write(this.fold.get(this.key(p)) ?? this.track(p), c, base);
  }

  async writeBinary(p: string, d: Uint8Array): Promise<void> {
    return super.writeBinary(this.fold.get(this.key(p)) ?? this.track(p), d);
  }

  userWrite(p: string, c: string | Uint8Array): void {
    super.userWrite(this.fold.get(this.key(p)) ?? this.track(p), c);
  }

  private track(p: string): string {
    this.fold.set(this.key(p), p);
    return p;
  }

  async rename(a: string, b: string): Promise<void> {
    const from = this.fold.get(this.key(a));
    if (from === undefined) throw new Error("ENOENT " + a);
    const other = this.fold.get(this.key(b));
    if (other !== undefined && other !== from) throw new Error("EEXIST " + b);
    this.fold.delete(this.key(a));
    this.fold.set(this.key(b), b);
    await super.rename(from, b);
  }

  async remove(p: string): Promise<void> {
    const real = this.fold.get(this.key(p));
    if (real === undefined) return;
    this.fold.delete(this.key(p));
    await super.remove(real);
  }
}
