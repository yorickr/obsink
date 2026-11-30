import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import * as awarenessProtocol from "y-protocols/awareness";
import type { EditorView } from "@codemirror/view";
import { b64dec, b64enc, fastHash, newFileId } from "./util";
import { dirOf, baseOf, extOf } from "./paths";
import { classify, type ClassifyOptions } from "./classify";
import { applyFile, renderFile, LOCAL, REMOTE, LOCAL_ORIGINS, type FileType, type Format } from "./models";
import type { Codec } from "./codec";
import type { VaultFS } from "./fs";
import { Api, type Http } from "./http";
import { KV } from "./store";
import { Transport } from "./transport";
import { createNoteBinding, type NoteBindingHandle } from "./editor";

export type Status = "connected" | "syncing" | "offline" | "error";

export interface FileRec {
  file: string;
  type: FileType;
  format: Format | null;
  pathKey: string;
  path: string;
  blob: string | null;
  deleted: boolean;
  rev: number;
}

export interface EngineOptions {
  fs: VaultFS;
  kv: KV;
  codec: Codec;
  http: Http;
  baseUrl: string;
  token: string;
  deviceName: string;
  vaultId: string;
  settings: () => ClassifyOptions;
  onStatus?: (s: Status, detail?: string) => void;
  WebSocketCtor?: typeof WebSocket;
  compactAfter?: number;
  quietMs?: number;
  evictMs?: number;
  log?: (...a: unknown[]) => void;
}

interface DocState {
  id: string;
  ydoc: Y.Doc;
  persistence: IndexeddbPersistence | null;
  ready: Promise<void>;
  last: number;
  bound: BoundEditor | null;
  acked: Uint8Array;
  awareness: awarenessProtocol.Awareness | null;
}

interface BoundEditor {
  handle: NoteBindingHandle;
}

const EMPTY_SV = Y.encodeStateVector(new Y.Doc());
const dec = new TextDecoder();
const enc = new TextEncoder();

function isDocType(t: FileType): boolean {
  return t !== "blob";
}

function svMerge(a: Uint8Array, b: Uint8Array): Uint8Array {
  const ma = Y.decodeStateVector(a);
  for (const [c, n] of Y.decodeStateVector(b)) if ((ma.get(c) ?? 0) < n) ma.set(c, n);
  return encodeSv(ma);
}

function encodeSv(m: Map<number, number>): Uint8Array {
  const parts: number[] = [];
  const w = (n: number) => {
    while (n > 127) {
      parts.push(128 | (n & 127));
      n = Math.floor(n / 128);
    }
    parts.push(n);
  };
  w(m.size);
  for (const [c, n] of m) {
    w(c);
    w(n);
  }
  return new Uint8Array(parts);
}

export class SyncEngine {
  private o: EngineOptions;
  private api: Api;
  private tr: Transport;
  files = new Map<string, FileRec>();
  private byPathKey = new Map<string, string>();
  private cursors = new Map<string, number>();
  private lastHash = new Map<string, string>();
  private stats = new Map<string, { mtime: number; size: number }>();
  private pendingIdx = new Set<string>();
  private pendingIdxVer = new Map<string, number>();
  private dirty = new Set<string>();
  private snapUpto = new Map<string, number>();
  private docs = new Map<string, DocState>();
  private locks = new Map<string, Promise<unknown>>();
  private tags = new Map<string, { hash: string; until: number }>();
  private selfOps = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pullWaiters = new Map<string, ((ok: boolean) => void)[]>();
  private pullDirty = new Set<string>();
  private pulling = new Set<string>();
  private indexWaiter: ((ok: boolean) => void) | null = null;
  private inbox: Promise<void> = Promise.resolve();
  private indexRev = 0;
  private epoch = 0;
  private ready = false;
  private busy = 0;
  private status: Status = "offline";
  private evictTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private compacting = new Set<string>();

  constructor(opts: EngineOptions) {
    this.o = opts;
    this.api = new Api(opts.http, opts.baseUrl, opts.token);
    const url = opts.baseUrl.replace(/\/+$/, "").replace(/^http/, "ws") + "/ws";
    this.tr = new Transport({
      url,
      token: opts.token,
      WebSocketCtor: opts.WebSocketCtor,
      onMessage: (m) => this.enqueue(m),
      onOpen: () => void this.resync(),
      onClose: (authFailed) => this.onClose(authFailed),
    });
  }

  get apiClient(): Api {
    return this.api;
  }

  get connected(): boolean {
    return this.tr.connected;
  }

  private log(...a: unknown[]): void {
    this.o.log?.(...a);
  }

  private setStatus(s: Status, detail?: string): void {
    if (s === this.status && !detail) return;
    this.status = s;
    this.o.onStatus?.(s, detail);
  }

  private begin(): void {
    this.busy++;
    this.setStatus("syncing");
  }

  private end(): void {
    this.busy = Math.max(0, this.busy - 1);
    if (this.busy === 0 && this.tr.connected) this.setStatus("connected");
  }

  async start(): Promise<void> {
    this.stopped = false;
    const kv = this.o.kv;
    for (const [, r] of await kv.entries<FileRec>("index:")) {
      this.files.set(r.file, r);
      if (!r.deleted) this.byPathKey.set(r.pathKey, r.file);
    }
    for (const [k, v] of await kv.entries<number>("cur:")) this.cursors.set(k.slice(4), v);
    for (const [k, v] of await kv.entries<string>("lh:")) this.lastHash.set(k.slice(3), v);
    for (const [k, v] of await kv.entries<{ mtime: number; size: number }>("st:")) this.stats.set(k.slice(3), v);
    for (const [k, v] of await kv.entries<number>("pidx:")) {
      this.pendingIdx.add(k.slice(5));
      this.pendingIdxVer.set(k.slice(5), v);
    }
    for (const [k] of await kv.entries("dirty:")) this.dirty.add(k.slice(6));
    for (const [k, v] of await kv.entries<number>("snap:")) this.snapUpto.set(k.slice(5), v);
    this.indexRev = (await kv.get<number>("meta:indexRev")) ?? 0;
    if (this.indexRev > 0) this.ready = true;
    this.evictTimer = setInterval(() => void this.evictIdle(), 5000);
    this.tr.start();
    if (this.ready) void this.scan().catch((e) => this.log("scan failed", e));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.epoch++;
    this.tr.stop();
    if (this.evictTimer) clearInterval(this.evictTimer);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    await this.inbox.catch(() => {});
    for (const st of [...this.docs.values()]) {
      st.bound?.handle.destroy();
      await this.unload(st);
    }
  }

  reconnectNow(): void {
    this.tr.reconnectNow();
  }

  private onClose(authFailed: boolean): void {
    this.epoch++;
    this.indexWaiter?.(false);
    this.indexWaiter = null;
    for (const [, ws] of this.pullWaiters) for (const w of ws) w(false);
    this.pullWaiters.clear();
    this.pulling.clear();
    this.busy = 0;
    if (!this.stopped) this.setStatus(authFailed ? "error" : "offline", authFailed ? "authentication failed" : undefined);
  }

  // ---------- helpers ----------

  idByPath(path: string): string | undefined {
    try {
      const id = this.byPathKey.get(this.o.codec.pathKey(path));
      return id;
    } catch {
      return undefined;
    }
  }

  recByPath(path: string): FileRec | undefined {
    const id = this.idByPath(path);
    return id ? this.files.get(id) : undefined;
  }

  private lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return next;
  }

  private async persistRec(rec: FileRec): Promise<void> {
    await this.o.kv.set("index:" + rec.file, rec);
  }

  private setCursor(id: string, n: number): void {
    this.cursors.set(id, n);
    void this.o.kv.set("cur:" + id, n);
  }

  private setLastHash(id: string, h: string | undefined): void {
    if (h === undefined) {
      this.lastHash.delete(id);
      void this.o.kv.del("lh:" + id);
    } else {
      this.lastHash.set(id, h);
      void this.o.kv.set("lh:" + id, h);
    }
  }

  private setStat(id: string, s: { mtime: number; size: number } | null): void {
    if (s) {
      this.stats.set(id, s);
      void this.o.kv.set("st:" + id, s);
    } else {
      this.stats.delete(id);
      void this.o.kv.del("st:" + id);
    }
  }

  private tag(path: string, content: string): void {
    this.tags.set(path, { hash: fastHash(content), until: Date.now() + 3000 });
  }

  private selfOp(key: string): void {
    this.selfOps.set(key, Date.now() + 3000);
  }

  private consumeSelfOp(key: string): boolean {
    const until = this.selfOps.get(key);
    if (until === undefined) return false;
    this.selfOps.delete(key);
    return until > Date.now();
  }

  // ---------- documents ----------

  private load(id: string): Promise<DocState> {
    let st = this.docs.get(id);
    if (st) {
      st.last = Date.now();
      return st.ready.then(() => st!);
    }
    const ydoc = new Y.Doc();
    const s: DocState = { id, ydoc, persistence: null, ready: Promise.resolve(), last: Date.now(), bound: null, acked: EMPTY_SV, awareness: null };
    st = s;
    this.docs.set(id, s);
    s.ready = (async () => {
      const p = new IndexeddbPersistence(`${this.o.vaultId}:doc:${id}`, ydoc);
      await p.whenSynced;
      s.persistence = p;
      s.acked = (await this.o.kv.get<Uint8Array>("sv:" + id)) ?? EMPTY_SV;
      ydoc.on("update", (u: Uint8Array, origin: unknown) => this.onDocUpdate(s, u, origin));
    })();
    return s.ready.then(() => s);
  }

  private async unload(st: DocState): Promise<void> {
    this.docs.delete(st.id);
    st.awareness?.destroy();
    await st.persistence?.destroy();
    st.ydoc.destroy();
  }

  private async evictIdle(): Promise<void> {
    const limit = this.o.evictMs ?? 30000;
    for (const st of [...this.docs.values()]) {
      if (st.bound || Date.now() - st.last < limit || this.locks.has(st.id) || this.timers.has("r:" + st.id)) continue;
      if (this.dirtyUnpushed(st)) continue;
      await this.unload(st);
    }
  }

  private dirtyUnpushed(st: DocState): boolean {
    const rec = this.files.get(st.id);
    return !!rec && rec.rev === 0;
  }

  private canPush(id: string): boolean {
    const rec = this.files.get(id);
    return this.tr.connected && !!rec && rec.rev > 0 && !this.pendingIdx.has(id);
  }

  private onDocUpdate(st: DocState, u: Uint8Array, origin: unknown): void {
    if (origin === REMOTE) {
      st.acked = svMerge(st.acked, Y.encodeStateVectorFromUpdate(u));
      void this.o.kv.set("sv:" + st.id, st.acked);
      return;
    }
    if (!LOCAL_ORIGINS.has(origin)) return;
    this.dirty.add(st.id);
    void this.o.kv.set("dirty:" + st.id, true);
    if (this.canPush(st.id)) void this.sendPush(st, u);
  }

  private async sendPush(st: DocState, u: Uint8Array): Promise<void> {
    const covered = Y.encodeStateVectorFromUpdate(u);
    const data = b64enc(this.o.codec.seal("update", st.id, u));
    this.begin();
    try {
      const r = await this.tr.request({ t: "push", doc: st.id, data });
      if (r.t !== "ack") throw new Error(r.message ?? "push failed");
      st.acked = svMerge(st.acked, covered);
      void this.o.kv.set("sv:" + st.id, st.acked);
      if (Y.encodeStateAsUpdate(st.ydoc, st.acked).length <= 2) {
        this.dirty.delete(st.id);
        void this.o.kv.del("dirty:" + st.id);
      }
      this.noteSeq(st.id, r.seq);
    } catch {
    } finally {
      this.end();
    }
  }

  private async pushDiff(st: DocState): Promise<void> {
    if (!this.canPush(st.id)) return;
    const diff = Y.encodeStateAsUpdate(st.ydoc, st.acked);
    if (diff.length <= 2) {
      this.dirty.delete(st.id);
      void this.o.kv.del("dirty:" + st.id);
      return;
    }
    await this.sendPush(st, diff);
  }

  private noteSeq(_id: string, _seq: number): void {}

  // ---------- inbound messages ----------

  private enqueue(m: any): void {
    this.inbox = this.inbox.then(() => this.handle(m)).catch((e) => this.log("handle error", e));
  }

  private async handle(m: any): Promise<void> {
    switch (m.t) {
      case "index":
        for (const e of m.entries) await this.applyEntry(e);
        this.indexRev = Math.max(this.indexRev, m.rev);
        await this.o.kv.set("meta:indexRev", this.indexRev);
        this.indexWaiter?.(true);
        this.indexWaiter = null;
        break;
      case "index_entry":
        await this.applyEntry(m.entry);
        this.indexRev = Math.max(this.indexRev, m.entry.rev);
        await this.o.kv.set("meta:indexRev", this.indexRev);
        break;
      case "update":
      case "snapshot":
        await this.applyRemote(m);
        break;
      case "synced":
        await this.onSynced(m.doc, m.seq);
        break;
      case "awareness":
        await this.onAwareness(m);
        break;
      case "error":
        this.log("server error", m.message);
        break;
    }
  }

  private async applyRemote(m: { t: string; doc: string; seq?: number; upto?: number; data: string }): Promise<void> {
    const rec = this.files.get(m.doc);
    if (!rec) return;
    const st = await this.load(m.doc);
    const kind = m.t === "snapshot" ? "snapshot" : "update";
    let bytes: Uint8Array;
    try {
      bytes = this.o.codec.open(kind, m.doc, b64dec(m.data));
    } catch (e) {
      this.log("cannot decrypt", m.doc, e);
      return;
    }
    Y.applyUpdate(st.ydoc, bytes, REMOTE);
    this.pullDirty.add(m.doc);
    const cur = this.cursors.get(m.doc) ?? 0;
    if (m.t === "snapshot") {
      this.setCursor(m.doc, m.upto!);
    } else if (m.seq === cur + 1) {
      this.setCursor(m.doc, m.seq!);
    } else if (m.seq! > cur + 1 && !this.pulling.has(m.doc)) {
      void this.pull(m.doc).catch(() => {});
    }
    if (!this.pulling.has(m.doc)) this.scheduleReconcile(m.doc);
    this.maybeCompact(st);
  }

  private async onSynced(doc: string, seq: number): Promise<void> {
    const cur = this.cursors.get(doc);
    if (cur === undefined || seq >= cur) {
      this.setCursor(doc, seq);
    } else {
      this.setCursor(doc, seq);
      const st = await this.load(doc);
      st.acked = EMPTY_SV;
      this.dirty.add(doc);
    }
    this.pulling.delete(doc);
    const was = this.pullDirty.delete(doc);
    const rec = this.files.get(doc);
    if (rec && !rec.deleted && (was || !this.lastHash.has(doc))) await this.reconcile(doc);
    const ws = this.pullWaiters.get(doc);
    this.pullWaiters.delete(doc);
    ws?.forEach((w) => w(true));
  }

  private pull(id: string): Promise<boolean> {
    return new Promise((resolve) => {
      const list = this.pullWaiters.get(id) ?? [];
      list.push(resolve);
      this.pullWaiters.set(id, list);
      this.pulling.add(id);
      if (!this.tr.send({ t: "pull", doc: id, after: this.cursors.get(id) ?? 0 })) {
        this.pulling.delete(id);
        this.pullWaiters.delete(id);
        resolve(false);
      }
    });
  }

  // ---------- resync ----------

  private async resync(): Promise<void> {
    const epoch = ++this.epoch;
    const alive = () => epoch === this.epoch && !this.stopped;
    this.begin();
    try {
      const gotIndex = await new Promise<boolean>((resolve) => {
        this.indexWaiter = resolve;
        if (!this.tr.send({ t: "index_pull", after: this.indexRev })) resolve(false);
      });
      if (!gotIndex || !alive()) return;
      if (!this.ready) {
        this.ready = true;
      }
      await this.sendPendingIndex();
      if (!alive()) return;
      await this.scan();
      if (!alive()) return;
      for (const id of [...this.dirty]) {
        const rec = this.files.get(id);
        if (!rec || rec.deleted) continue;
        const st = await this.load(id);
        await this.pushDiff(st);
      }
      if (!alive()) return;
      await this.pullAll(alive);
    } catch (e) {
      this.log("resync failed", e);
    } finally {
      this.end();
    }
  }

  private async pullAll(alive: () => boolean): Promise<void> {
    const recs = [...this.files.values()].filter((r) => !r.deleted && isDocType(r.type));
    recs.sort((a, b) => Number(this.docs.has(b.file)) - Number(this.docs.has(a.file)));
    const batch = 24;
    for (let i = 0; i < recs.length && alive(); i += batch) {
      await Promise.all(recs.slice(i, i + batch).map((r) => this.pull(r.file)));
    }
    await this.afterPullAll();
  }

  protected async afterPullAll(): Promise<void> {}

  // ---------- index ----------

  private metaFor(rec: FileRec): string {
    return b64enc(this.o.codec.seal("meta", rec.file, enc.encode(JSON.stringify({ path: rec.path }))));
  }

  private async putIndex(rec: FileRec): Promise<void> {
    await this.persistRec(rec);
    const ver = (this.pendingIdxVer.get(rec.file) ?? 0) + 1;
    this.pendingIdxVer.set(rec.file, ver);
    this.pendingIdx.add(rec.file);
    await this.o.kv.set("pidx:" + rec.file, ver);
    if (this.tr.connected) void this.sendIndexPut(rec, ver);
  }

  private async sendIndexPut(rec: FileRec, ver: number): Promise<void> {
    this.begin();
    try {
      const r = await this.tr.request({
        t: "index_put",
        entry: { file: rec.file, type: rec.type, path_key: rec.pathKey, meta: this.metaFor(rec), blob: rec.blob, deleted: rec.deleted },
      });
      if (r.t === "reject") {
        await this.onConflict(rec, r.file);
        return;
      }
      if (r.t !== "ack") throw new Error(r.message ?? "index put failed");
      const cur = this.files.get(rec.file);
      if (cur) {
        cur.rev = Math.max(cur.rev, r.rev);
        await this.persistRec(cur);
      }
      this.indexRev = Math.max(this.indexRev, r.rev);
      if (this.pendingIdxVer.get(rec.file) === ver) {
        this.pendingIdx.delete(rec.file);
        this.pendingIdxVer.delete(rec.file);
        await this.o.kv.del("pidx:" + rec.file);
      }
      if (cur && !cur.deleted && isDocType(cur.type)) {
        const st = await this.load(cur.file);
        await this.pushDiff(st);
      }
      if (cur && !cur.deleted && cur.type === "blob") await this.afterBlobIndexed(cur);
    } catch (e) {
      this.log("index put failed", e);
    } finally {
      this.end();
    }
  }

  protected async afterBlobIndexed(_rec: FileRec): Promise<void> {}

  private async sendPendingIndex(): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const id of [...this.pendingIdx]) {
      const rec = this.files.get(id);
      if (rec) jobs.push(this.sendIndexPut(rec, this.pendingIdxVer.get(id) ?? 1));
    }
    await Promise.all(jobs);
  }

  private async onConflict(rec: FileRec, otherId: string): Promise<void> {
    const cur = this.files.get(rec.file);
    if (!cur) return;
    if (cur.rev === 0) {
      await this.adopt(cur, otherId);
      return;
    }
    const newPath = this.uniquePath(cur.path);
    await this.renameLocal(cur.path, newPath);
    this.byPathKey.delete(cur.pathKey);
    cur.path = newPath;
    cur.pathKey = this.o.codec.pathKey(newPath);
    this.byPathKey.set(cur.pathKey, cur.file);
    await this.putIndex(cur);
  }

  private uniquePath(path: string): string {
    const dir = dirOf(path);
    const base = baseOf(path);
    const ext = extOf(base);
    const stem = ext ? base.slice(0, -(ext.length + 1)) : base;
    for (let n = 1; ; n++) {
      const cand = `${dir ? dir + "/" : ""}${stem} (conflict ${this.o.deviceName}${n > 1 ? " " + n : ""})${ext ? "." + ext : ""}`;
      if (!this.byPathKey.has(this.o.codec.pathKey(cand))) return cand;
    }
  }

  private async adopt(mine: FileRec, otherId: string): Promise<void> {
    this.pendingIdx.delete(mine.file);
    this.pendingIdxVer.delete(mine.file);
    await this.o.kv.del("pidx:" + mine.file);
    this.files.delete(mine.file);
    this.byPathKey.delete(mine.pathKey);
    await this.o.kv.del("index:" + mine.file);
    this.cursors.delete(mine.file);
    await this.o.kv.del("cur:" + mine.file);
    this.dirty.delete(mine.file);
    await this.o.kv.del("dirty:" + mine.file);
    await this.o.kv.del("sv:" + mine.file);
    this.setLastHash(mine.file, undefined);
    const st = this.docs.get(mine.file);
    if (st) await this.unload(st);
    await new Promise<void>((resolve) => {
      this.indexWaiter = () => resolve();
      if (!this.tr.send({ t: "index_pull", after: Math.max(0, this.indexRev - 1) })) resolve();
    });
    if (!this.files.has(otherId)) return;
    await this.pull(otherId);
    await this.reconcile(otherId);
  }

  private async applyEntry(e: any): Promise<void> {
    if (this.pendingIdx.has(e.file)) return;
    const old = this.files.get(e.file);
    if (old && e.rev <= old.rev) return;
    let path: string;
    try {
      path = JSON.parse(dec.decode(this.o.codec.open("meta", e.file, b64dec(e.meta)))).path;
    } catch (err) {
      this.log("cannot decrypt index entry", e.file, err);
      return;
    }
    const cls = classify(path, this.o.settings());
    const rec: FileRec = {
      file: e.file,
      type: e.type,
      format: cls?.format ?? null,
      pathKey: e.path_key,
      path,
      blob: e.blob,
      deleted: e.deleted,
      rev: e.rev,
    };
    if (old && !old.deleted) {
      if (rec.deleted) await this.removeLocal(old);
      else if (old.path !== rec.path) await this.renameLocal(old.path, rec.path);
    }
    if (old && !old.deleted && this.byPathKey.get(old.pathKey) === old.file) this.byPathKey.delete(old.pathKey);
    this.files.set(rec.file, rec);
    if (!rec.deleted) this.byPathKey.set(rec.pathKey, rec.file);
    await this.persistRec(rec);
    if (rec.deleted) return;
    if (isDocType(rec.type)) {
      if (!old || old.deleted) {
        if (this.tr.connected) void this.pull(rec.file);
      }
    } else {
      await this.onRemoteBlob(rec, old);
    }
  }

  protected async onRemoteBlob(_rec: FileRec, _old: FileRec | undefined): Promise<void> {}

  private async removeLocal(rec: FileRec): Promise<void> {
    this.selfOp("del:" + rec.path);
    try {
      if (await this.o.fs.stat(rec.path)) await this.o.fs.remove(rec.path);
    } catch (e) {
      this.log("remove failed", rec.path, e);
    }
    const st = this.docs.get(rec.file);
    if (st?.bound) st.bound.handle.destroy();
    this.setLastHash(rec.file, undefined);
    this.setStat(rec.file, null);
  }

  private async renameLocal(from: string, to: string): Promise<void> {
    this.selfOp(`mv:${from}>${to}`);
    try {
      if (await this.o.fs.stat(from)) await this.o.fs.rename(from, to);
    } catch (e) {
      this.log("rename failed", from, to, e);
    }
  }

  // ---------- local file events ----------

  notifyModified(path: string): void {
    const tag = this.tags.get(path);
    if (tag && tag.until > Date.now()) {
      void this.o.fs.read(path).then(
        (c) => {
          if (fastHash(c) !== tag.hash) this.debounceLocal(path);
        },
        () => this.debounceLocal(path),
      );
      return;
    }
    this.debounceLocal(path);
  }

  notifyCreated(path: string): void {
    this.notifyModified(path);
  }

  notifyDeleted(path: string): void {
    if (this.consumeSelfOp("del:" + path)) return;
    const rec = this.recByPath(path);
    if (rec && !rec.deleted) void this.lock(rec.file, () => this.localDeleted(rec));
  }

  notifyRenamed(from: string, to: string): void {
    if (this.consumeSelfOp(`mv:${from}>${to}`)) return;
    void (async () => {
      const rec = this.recByPath(from);
      if (!rec || rec.deleted) return this.notifyModified(to);
      const c = classify(to, this.o.settings());
      await this.lock(rec.file, async () => {
        if (!c) return this.localDeleted(rec);
        if (c.type !== rec.type) {
          await this.localDeleted(rec);
          return this.debounceLocal(to);
        }
        this.byPathKey.delete(rec.pathKey);
        rec.path = to;
        rec.pathKey = this.o.codec.pathKey(to);
        rec.format = c.format;
        this.byPathKey.set(rec.pathKey, rec.file);
        await this.putIndex(rec);
      });
    })();
  }

  private debounceLocal(path: string): void {
    const k = "p:" + path;
    const t = this.timers.get(k);
    if (t) clearTimeout(t);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        void this.localChanged(path).catch((e) => this.log("local change failed", path, e));
      }, this.o.quietMs ?? 150),
    );
  }

  private async localChanged(path: string): Promise<void> {
    const c = classify(path, this.o.settings());
    if (!c || this.stopped) return;
    if (!this.ready) return;
    const rec = this.recByPath(path);
    if (rec && !rec.deleted) return this.reconcile(rec.file);
    if (!(await this.o.fs.stat(path))) return;
    await this.createLocal(path, c.type, c.format);
  }

  private async localDeleted(rec: FileRec): Promise<void> {
    rec.deleted = true;
    this.byPathKey.delete(rec.pathKey);
    this.setLastHash(rec.file, undefined);
    this.setStat(rec.file, null);
    await this.putIndex(rec);
  }

  private async createLocal(path: string, type: FileType, format: Format | null): Promise<void> {
    const id = newFileId();
    const rec: FileRec = { file: id, type, format, pathKey: this.o.codec.pathKey(path), path, blob: null, deleted: false, rev: 0 };
    this.files.set(id, rec);
    this.byPathKey.set(rec.pathKey, id);
    await this.persistRec(rec);
    this.setCursor(id, 0);
    await this.lock(id, async () => {
      if (isDocType(type)) {
        const raw = await this.o.fs.read(path);
        const st = await this.load(id);
        applyFile(st.ydoc, format!, raw, LOCAL);
        this.setLastHash(id, fastHash(raw));
        const s = await this.o.fs.stat(path);
        if (s) this.setStat(id, s);
      } else {
        await this.onLocalBlob(rec);
      }
    });
    await this.putIndex(rec);
  }

  protected async onLocalBlob(_rec: FileRec): Promise<void> {}

  async scan(): Promise<void> {
    const paths = await this.o.fs.list();
    const seen = new Set<string>();
    for (const path of paths) {
      const c = classify(path, this.o.settings());
      if (!c) continue;
      seen.add(path);
      const rec = this.recByPath(path);
      if (rec && !rec.deleted) {
        const s = await this.o.fs.stat(path);
        const cached = this.stats.get(rec.file);
        if (s && cached && cached.mtime === s.mtime && cached.size === s.size && this.lastHash.has(rec.file)) continue;
        await this.reconcile(rec.file);
      } else {
        await this.createLocal(path, c.type, c.format);
      }
    }
    for (const rec of [...this.files.values()]) {
      if (!rec.deleted && this.lastHash.has(rec.file) && !seen.has(rec.path) && !(await this.o.fs.stat(rec.path))) {
        await this.lock(rec.file, () => this.localDeleted(rec));
      }
    }
  }

  // ---------- reconcile disk <-> CRDT ----------

  private scheduleReconcile(id: string): void {
    const k = "r:" + id;
    const t = this.timers.get(k);
    if (t) clearTimeout(t);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        void this.reconcile(id).catch((e) => this.log("reconcile failed", e));
      }, 60),
    );
  }

  reconcile(id: string): Promise<void> {
    return this.lock(id, () => this.reconcileInner(id));
  }

  private async reconcileInner(id: string): Promise<void> {
    const rec = this.files.get(id);
    if (!rec || rec.deleted || this.stopped) return;
    if (!isDocType(rec.type)) return this.reconcileBlob(rec);
    const st = await this.load(id);
    if (st.bound) return;
    const exists = !!(await this.o.fs.stat(rec.path));
    if (!exists) {
      if (this.lastHash.has(id)) return this.localDeleted(rec);
      if (!this.cursors.has(id)) return;
    }
    if (exists && !this.cursors.has(id)) return;
    let disk: string | null = null;
    if (exists) disk = await this.o.fs.read(rec.path);
    const format = rec.format ?? "text";
    if (disk !== null && fastHash(disk) !== this.lastHash.get(id)) {
      if (!applyFile(st.ydoc, format, disk, LOCAL)) return;
    }
    const rendered = renderFile(st.ydoc, format, disk);
    if (rendered !== disk) {
      this.setLastHash(id, fastHash(rendered));
      this.tag(rec.path, rendered);
      await this.o.fs.write(rec.path, rendered);
    } else {
      this.setLastHash(id, fastHash(rendered));
    }
    const s = await this.o.fs.stat(rec.path);
    if (s) this.setStat(id, s);
    await this.pushDiff(st);
  }

  protected async reconcileBlob(_rec: FileRec): Promise<void> {}

  // ---------- editor ----------

  async attachEditor(path: string, view: EditorView, user: { name: string; color: string }): Promise<(() => void) | null> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted || rec.type !== "note") return null;
    return this.lock(rec.file, async () => {
      const st = await this.load(rec.file);
      if (st.bound) st.bound.handle.destroy();
      await this.reconcileInner(rec.file);
      const awareness = st.awareness ?? new awarenessProtocol.Awareness(st.ydoc);
      if (!st.awareness) {
        st.awareness = awareness;
        awareness.on("update", ({ added, updated, removed }: any, origin: unknown) => {
          if (origin === "remote") return;
          const changed = added.concat(updated, removed);
          const upd = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
          const payload = new Uint8Array(16 + upd.length);
          payload.set(hexToBytes(st.id), 0);
          payload.set(upd, 16);
          this.tr.send({ t: "awareness", data: b64enc(this.o.codec.seal("awareness", "", payload)) });
        });
      }
      awareness.setLocalStateField("user", { name: user.name, color: user.color, colorLight: user.color + "33" });
      const handle = createNoteBinding(view, st.ydoc, awareness, () => this.markActivity(st));
      st.bound = { handle };
      const origDestroy = handle.destroy;
      handle.destroy = () => {
        if (st.bound?.handle !== handle) return;
        origDestroy();
        st.bound = null;
        awareness.setLocalState(null);
        this.setLastHash(rec.file, fastHash(renderFile(st.ydoc, "md", null)));
        this.scheduleReconcile(rec.file);
      };
      return () => handle.destroy();
    });
  }

  private markActivity(st: DocState): void {
    st.last = Date.now();
  }

  private async onAwareness(m: { from: string; data: string }): Promise<void> {
    let payload: Uint8Array;
    try {
      payload = this.o.codec.open("awareness", "", b64dec(m.data));
    } catch {
      return;
    }
    const id = bytesToHex(payload.subarray(0, 16));
    const st = this.docs.get(id);
    if (!st?.awareness || !st.bound) return;
    const before = new Set(st.awareness.getStates().keys());
    awarenessProtocol.applyAwarenessUpdate(st.awareness, payload.subarray(16), "remote");
    for (const c of st.awareness.getStates().keys()) {
      if (!before.has(c) && c !== st.ydoc.clientID) {
        const s = st.awareness.getLocalState();
        if (s) st.awareness.setLocalState(s);
        break;
      }
    }
  }

  // ---------- compaction (extended later) ----------

  protected maybeCompact(_st: DocState): void {}
}

function hexToBytes(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(u: Uint8Array): string {
  return Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
}
