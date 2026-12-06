import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import * as awarenessProtocol from "y-protocols/awareness";
import type { EditorView } from "@codemirror/view";
import { b64dec, b64enc, fastHash, newFileId, sha256Hex } from "./util";
import { dirOf, baseOf, extOf } from "./paths";
import { classify, pluginFileOf, pluginSettingsOf, ENABLED_PLUGINS, PLUGIN_FILE_MAX, PLUGIN_ID, SHARED_PLUGINS, type ClassifyOptions, type PluginOverride } from "./classify";
import { merge3 } from "./linediff";
import { applyFile, applyFileAt, renderFile, renderFileAt, contentEqual, mergeData, LOCAL, REMOTE, LOCAL_ORIGINS, type FileType, type Format } from "./models";
import type { Codec } from "./codec";
import type { VaultFS } from "./fs";
import { Api, type Http } from "./http";
import { KV } from "./store";
import { Transport } from "./transport";
import { AUDIT_QUEUE_LIMIT, openAudit, sealAudit, type AuditEntry, type AuditFields, type AuditKind } from "./audit";
import type { Auth } from "./auth";
import { createNoteBinding, type NoteBindingHandle } from "./editor";

const BLOB_RETRY_MS = [5000, 30000, 120000, 300000];

export type Status = "connected" | "syncing" | "offline" | "error" | "paused";

export type ActivityKind = "push" | "pull" | "create" | "delete" | "rename" | "conflict" | "snapshot" | "restore" | "error" | "connect" | "disconnect" | "plugin";

export interface ActivityEvent {
  time: number;
  kind: ActivityKind;
  path?: string;
  size?: number;
  seq?: number;
  message?: string;
  /** A "conflict" event for a clash that waits for the user. */
  pending?: boolean;
  /** A "conflict" event for a local file that may be an old copy and waits for the user. */
  oldCopy?: boolean;
}

/** Two files with the same path and different content. `file` is the renamed copy, `other` the file at `origPath`. */
export interface PendingConflict {
  file: string;
  other: string;
  origPath: string;
  kind: "text" | "blob";
}

export type ConflictChoice = "mine" | "theirs" | "both";

export interface VersionInfo {
  upto: number;
  created: number;
  size: number;
}

export type FileState = "synced" | "unpushed edits" | "not loaded";

export interface FileInfo {
  path: string;
  type: FileType;
  state: FileState;
  cursor: number | null;
  snapshot: number | null;
  versions: VersionInfo[];
  versionsError: string | null;
  events: ActivityEvent[];
}

export interface EngineSummary {
  status: Status;
  working: number;
  unsynced: number;
  known: number;
  lastSync: number | null;
  lastError: { time: number; message: string } | null;
}

export type OldCopy = { kind: "deleted"; file: string } | { kind: "moved"; file: string; to: string } | { kind: "ask"; file: string };

const MASS_DELETE_COUNT = 20;
const MASS_DELETE_MIN_PERCENT = 5;
const ACTIVITY_LIMIT = 500;
const FILE_EVENTS = 20;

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

/** Calls into the running app after the engine changed plugin or config files on disk. */
export interface PluginHooks {
  /** Before the files of a plugin are deleted. */
  removing(id: string): Promise<void>;
  /** After a plugin bundle was written, or its files were deleted. */
  bundleWritten(id: string, info: { version: string; from: string | null; update: boolean } | null): void;
  /** After a remote change to a config file was written. */
  configWritten(path: string): void;
  /** After the shared plugin list changed, by a local or a remote write. */
  sharedChanged(): void;
  /** After each full catch-up with the server. */
  caughtUp(): void;
}

export interface EngineOptions {
  fs: VaultFS;
  kv: KV;
  codec: Codec;
  http: Http;
  baseUrl: string;
  auth: Auth;
  deviceName: string;
  appVersion?: string;
  vaultId: string;
  settings: () => ClassifyOptions;
  /** The per-device plugin overrides. Null when plugin code sync is off. */
  pluginOverrides?: () => Record<string, PluginOverride> | null;
  plugins?: PluginHooks;
  /** Asked before a scan or an index pull deletes many files. Without it, the deletes go through. */
  confirmMassDelete?: (count: number, total: number, what: "remote deletes" | "local deletes") => Promise<boolean>;
  pluginQuietMs?: number;
  onStatus?: (s: Status, detail?: string) => void;
  onActivity?: (e: ActivityEvent) => void;
  WebSocketCtor?: typeof WebSocket;
  compactAfter?: number;
  quietMs?: number;
  evictMs?: number;
  collisionWaitMs?: number;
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
  ver: number;
  pushingDiff: boolean;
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
  private seen = new Map<string, number>();
  private enrolledAt: number | undefined;
  private pendingIdx = new Set<string>();
  private pendingIdxVer = new Map<string, number>();
  private dirty = new Set<string>();
  private keptAfterDelete = new Set<string>();
  private pendingOld = new Map<string, { file: string; type: FileType; format: Format | null }>();
  private deferredEntries = new Map<string, any>();
  private snapUpto = new Map<string, number>();
  private docs = new Map<string, DocState>();
  private locks = new Map<string, Promise<unknown>>();
  private tags = new Map<string, { hash: string; until: number }>();
  private selfOps = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Docs whose open editor ended before Obsidian saved it. Maps the doc to the disk hash at detach (null if no file). */
  private editorNewer = new Map<string, string | null>();
  private dlFails = new Map<string, { blob: string; n: number }>();
  private pullWaiters = new Map<string, ((ok: boolean) => void)[]>();
  private pullDirty = new Set<string>();
  private pulling = new Set<string>();
  private broken = new Set<string>();
  private indexWaiter: ((ok: boolean) => void) | null = null;
  private conflicts = new Map<string, PendingConflict>();
  private collisionHold = new Set<string>();
  private invalid = new Set<string>();
  private collisionSince = new Map<string, number>();
  private undecided = new Map<string, string>();
  private inbox: Promise<void> = Promise.resolve();
  private indexRev = 0;
  private readyRev: number | null = null;
  private readyEpoch: string | null = null;
  private epoch = 0;
  private ready = false;
  private busy = 0;
  private working = new Map<string, number>();
  private events: ActivityEvent[] = [];
  private auditQueue: { kind: AuditKind; payload: string }[] = [];
  private auditFlushing = false;
  private lastSync: number | null = null;
  private lastError: { time: number; message: string } | null = null;
  private status: Status = "offline";
  private evictTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private compacting = new Set<string>();
  private blobState = new Map<string, { blob: string; plain: string }>();
  private blobPending = new Set<string>();
  private senders = new Map<string, string>();
  private shared = new Set<string>();
  private enabled = new Set<string>();
  private bundleUploading = new Set<string>();

  constructor(opts: EngineOptions) {
    this.o = opts;
    this.api = new Api(opts.http, opts.baseUrl, opts.auth);
    const url = opts.baseUrl.replace(/\/+$/, "").replace(/^http/, "ws") + "/ws";
    this.tr = new Transport({
      url,
      auth: opts.auth,
      onLoginRequired: () => this.setStatus("error", "log in again"),
      WebSocketCtor: opts.WebSocketCtor,
      onMessage: (m) => {
        if (m.t === "ready" && typeof m.rev === "number") {
          this.readyRev = m.rev;
          this.readyEpoch = typeof m.epoch === "string" ? m.epoch : null;
        }
        this.enqueue(m);
      },
      onOpen: () => {
        this.emit("connect");
        void this.flushAudit();
        void this.resync();
      },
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

  private begin(id?: string): void {
    this.busy++;
    if (id) this.working.set(id, (this.working.get(id) ?? 0) + 1);
    this.setStatus("syncing");
  }

  private end(id?: string): void {
    this.busy = Math.max(0, this.busy - 1);
    if (id) {
      const n = (this.working.get(id) ?? 0) - 1;
      if (n > 0) this.working.set(id, n);
      else this.working.delete(id);
    }
    if (this.busy === 0 && this.tr.connected) {
      this.lastSync = Date.now();
      this.setStatus("connected");
    }
  }

  private emit(kind: ActivityKind, o: { path?: string; size?: number; seq?: number; message?: string; pending?: boolean; oldCopy?: boolean } = {}): void {
    const e: ActivityEvent = { time: Date.now(), kind, ...o };
    this.events.push(e);
    if (this.events.length > ACTIVITY_LIMIT) this.events.splice(0, this.events.length - ACTIVITY_LIMIT);
    if (kind === "error") this.lastError = { time: e.time, message: o.message ?? "" };
    this.o.onActivity?.(e);
  }

  /** Queues an encrypted event for the shared audit log. A failure never blocks sync. */
  private audit(kind: AuditKind, f: AuditFields): void {
    this.auditQueue.push({ kind, payload: sealAudit(this.o.codec, f, this.o.appVersion) });
    if (this.auditQueue.length > AUDIT_QUEUE_LIMIT) this.auditQueue.splice(0, this.auditQueue.length - AUDIT_QUEUE_LIMIT);
    void this.flushAudit();
  }

  private async flushAudit(): Promise<void> {
    if (this.auditFlushing) return;
    this.auditFlushing = true;
    try {
      while (this.auditQueue.length && this.tr.connected) {
        const m = this.auditQueue[0];
        await this.tr.request({ t: "audit_put", kind: m.kind, payload: m.payload });
        this.auditQueue.shift();
      }
    } catch {
    } finally {
      this.auditFlushing = false;
    }
  }

  /** Reads the newest rows of the shared audit log from the server and decrypts them. */
  async auditLog(limit = 500): Promise<AuditEntry[]> {
    const r = await this.tr.request({ t: "audit_pull", after: 0, limit });
    if (r.t !== "audit") throw new Error(r.message ?? "audit pull failed");
    return openAudit(this.o.codec, r.rows, r.devices).reverse();
  }

  private pathOf(id: string): string {
    return this.files.get(id)?.path ?? id;
  }

  activity(): ActivityEvent[] {
    return [...this.events].reverse();
  }

  summary(): EngineSummary {
    const unsynced = new Set<string>();
    for (const set of [this.dirty, this.pendingIdx, this.blobPending]) for (const id of set) if (this.files.has(id)) unsynced.add(id);
    let known = 0;
    for (const r of this.files.values()) if (!r.deleted) known++;
    return { status: this.status, working: this.working.size, unsynced: unsynced.size, known, lastSync: this.lastSync, lastError: this.lastError };
  }

  async fileInfo(path: string): Promise<FileInfo | null> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted) return null;
    const id = rec.file;
    let state: FileState;
    if (this.dirty.has(id) || this.pendingIdx.has(id) || this.blobPending.has(id) || rec.rev === 0) state = "unpushed edits";
    else if (isDocType(rec.type) && !this.docs.has(id)) state = "not loaded";
    else state = "synced";
    let versions: VersionInfo[] = [];
    let versionsError: string | null = null;
    if (isDocType(rec.type)) {
      try {
        versions = await this.listVersions(path);
      } catch (e) {
        versionsError = (e as Error).message;
      }
    }
    const events = this.activity()
      .filter((e) => e.path === rec.path)
      .slice(0, FILE_EVENTS);
    return { path: rec.path, type: rec.type, state, cursor: this.cursors.get(id) ?? null, snapshot: this.snapUpto.get(id) ?? null, versions, versionsError, events };
  }

  async currentText(path: string): Promise<string> {
    const rec = this.recByPath(path);
    if (!rec || !rec.format || rec.deleted) throw new Error("unknown file");
    const st = await this.load(rec.file);
    return renderFile(st.ydoc, rec.format, null);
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
    for (const [k, v] of await kv.entries<number>("sn:")) this.seen.set(k.slice(3), v);
    for (const [k, v] of await kv.entries<number>("pidx:")) {
      this.pendingIdx.add(k.slice(5));
      this.pendingIdxVer.set(k.slice(5), v);
    }
    for (const [k] of await kv.entries("dirty:")) this.dirty.add(k.slice(6));
    for (const [, c] of await kv.entries<PendingConflict>("conflict:")) this.conflicts.set(c.file, c);
    for (const [k, v] of await kv.entries<{ blob: string; plain: string }>("bs:")) this.blobState.set(k.slice(3), v);
    for (const [k] of await kv.entries("bup:")) this.blobPending.add(k.slice(4));
    for (const [k, v] of await kv.entries<number>("snap:")) this.snapUpto.set(k.slice(5), v);
    this.indexRev = (await kv.get<number>("meta:indexRev")) ?? 0;
    this.enrolledAt = await kv.get<number>("meta:enrolledAt");
    if (this.enrolledAt === undefined && this.indexRev === 0) {
      this.enrolledAt = Date.now();
      await kv.set("meta:enrolledAt", this.enrolledAt);
    }
    this.shared = (await this.readIds(SHARED_PLUGINS)) ?? new Set();
    this.enabled = (await this.readIds(ENABLED_PLUGINS)) ?? new Set();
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
    this.dlFails.clear();
    await this.inbox.catch(() => {});
    for (const st of [...this.docs.values()]) {
      st.bound?.handle.destroy();
      await this.unload(st);
    }
  }

  reconnectNow(): void {
    this.tr.reconnectNow();
  }

  pause(): void {
    this.tr.stop();
  }

  resume(): void {
    if (!this.stopped) this.tr.start();
  }

  private onClose(authFailed: boolean): void {
    this.epoch++;
    this.indexWaiter?.(false);
    this.indexWaiter = null;
    for (const [, ws] of this.pullWaiters) for (const w of ws) w(false);
    this.pullWaiters.clear();
    this.pulling.clear();
    this.busy = 0;
    this.working.clear();
    if (authFailed) {
      this.emit("error", { message: "authentication failed" });
      this.audit("error", { message: "authentication failed" });
    }
    this.emit("disconnect");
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

  private cursorWrites = new Map<string, Promise<void>>();

  private setCursor(id: string, n: number): void {
    this.cursors.set(id, n);
    const st = this.docs.get(id);
    const prev = this.cursorWrites.get(id) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (st?.persistence) await this.awaitStored(st);
      if (this.cursors.get(id) !== n) return;
      await this.o.kv.set("cur:" + id, n);
    });
    const tail = next.catch(() => {});
    this.cursorWrites.set(id, tail);
    void tail.then(() => {
      if (this.cursorWrites.get(id) === tail) this.cursorWrites.delete(id);
    });
  }

  /** Resolves after every earlier write of the doc to its y-indexeddb database is complete. */
  private awaitStored(st: DocState): Promise<void> {
    return new Promise((resolve) => {
      try {
        const t = st.persistence!.db!.transaction("updates", "readwrite");
        t.oncomplete = () => resolve();
        t.onerror = () => resolve();
        t.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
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
      this.seen.set(id, s.mtime);
      void this.o.kv.set("st:" + id, s);
      void this.o.kv.set("sn:" + id, s.mtime);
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
    const s: DocState = { id, ydoc, persistence: null, ready: Promise.resolve(), last: Date.now(), bound: null, acked: EMPTY_SV, awareness: null, ver: 0, pushingDiff: false };
    st = s;
    this.docs.set(id, s);
    s.ready = (async () => {
      const p = new IndexeddbPersistence(`${this.o.vaultId}:doc:${id}`, ydoc);
      await p.whenSynced;
      s.persistence = p;
      s.acked = (await this.o.kv.get<Uint8Array>("sv:" + id)) ?? EMPTY_SV;
      if (ydoc.store.clients.size === 0 && (this.cursors.get(id) ?? 0) > 0) {
        this.setCursor(id, 0);
        s.acked = EMPTY_SV;
      }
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
    st.ver++;
    this.dirty.add(st.id);
    void this.o.kv.set("dirty:" + st.id, true);
    if (this.canPush(st.id)) void this.sendPush(st, u);
  }

  private async sendPush(st: DocState, u: Uint8Array): Promise<void> {
    const covered = Y.encodeStateVectorFromUpdate(u);
    const ver = st.ver;
    this.log("push", this.files.get(st.id)?.path, u.length);
    const data = b64enc(this.o.codec.seal("update", st.id, u));
    this.begin(st.id);
    try {
      const r = await this.tr.request({ t: "push", doc: st.id, data });
      if (r.t !== "ack") throw new Error(r.message ?? "push failed");
      st.acked = svMerge(st.acked, covered);
      void this.o.kv.set("sv:" + st.id, st.acked);
      if (st.ver === ver) {
        this.dirty.delete(st.id);
        void this.o.kv.del("dirty:" + st.id);
      }
      this.emit("push", { path: this.pathOf(st.id), size: u.length, seq: r.seq });
      this.noteSeq(st.id, r.seq);
    } catch (e) {
      this.emit("error", { path: this.pathOf(st.id), message: (e as Error).message });
      this.audit("error", { path: this.pathOf(st.id), doc: st.id, message: (e as Error).message });
    } finally {
      this.end(st.id);
    }
  }

  private async pushDiff(st: DocState): Promise<void> {
    if (!this.canPush(st.id) || !this.dirty.has(st.id) || st.pushingDiff) return;
    st.pushingDiff = true;
    try {
      await this.sendPush(st, Y.encodeStateAsUpdate(st.ydoc, st.acked));
    } finally {
      st.pushingDiff = false;
    }
  }

  private noteSeq(id: string, seq: number): void {
    if (seq === (this.cursors.get(id) ?? 0) + 1) this.setCursor(id, seq);
    const st = this.docs.get(id);
    if (st) this.maybeCompact(st);
  }

  // ---------- inbound messages ----------

  private enqueue(m: any): void {
    this.inbox = this.inbox.then(() => this.handle(m)).catch((e) => this.log("handle error", e));
  }

  private async handle(m: any): Promise<void> {
    switch (m.t) {
      case "index":
        if (!(await this.allowRemoteDeletes(m.entries))) break;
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
        this.emit("error", { message: m.message });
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
      Y.applyUpdate(st.ydoc, bytes, REMOTE);
    } catch (e) {
      this.log("cannot apply", m.doc, e);
      this.broken.add(m.doc);
      this.emit("error", { path: rec.path, message: `cannot apply ${m.t}: ${(e as Error).message}` });
      return;
    }
    if (m.t === "snapshot") this.broken.delete(m.doc);
    this.log("remote", rec.path, m.t, m.seq ?? m.upto);
    this.emit("pull", { path: rec.path, size: bytes.length, seq: m.seq ?? m.upto, message: m.t === "snapshot" ? "snapshot" : undefined });
    this.pullDirty.add(m.doc);
    const cur = this.cursors.get(m.doc) ?? 0;
    if (m.t === "snapshot") {
      this.setCursor(m.doc, m.upto!);
      this.setSnap(m.doc, m.upto!);
    } else if (m.seq === cur + 1) {
      this.setCursor(m.doc, m.seq!);
    } else if (m.seq! > cur + 1 && !this.pulling.has(m.doc)) {
      void this.pull(m.doc).catch(() => {});
    }
    if (!this.pulling.has(m.doc)) this.scheduleReconcile(m.doc);
    this.maybeCompact(st);
    if (this.undecided.has(m.doc)) this.retryCollision(m.doc);
  }

  private async onSynced(doc: string, seq: number): Promise<void> {
    const cur = this.cursors.get(doc);
    if (this.broken.has(doc)) {
      // keep the cursor
    } else if (cur === undefined || seq >= cur) {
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
    if (rec && !rec.deleted && seq === 0 && !this.lastHash.has(doc)) {
      const t = setTimeout(() => void this.reconcile(doc).catch(() => {}), 1500);
      (t as any).unref?.();
    } else if (rec && !rec.deleted && (was || !this.lastHash.has(doc))) {
      await this.reconcile(doc);
    }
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
      const fail = () => {
        this.pulling.delete(id);
        const ws = this.pullWaiters.get(id);
        this.pullWaiters.delete(id);
        ws?.forEach((w) => w(false));
      };
      this.load(id).then(
        () => {
          if (!this.pulling.has(id)) return;
          if (!this.tr.send({ t: "pull", doc: id, after: this.cursors.get(id) ?? 0 })) fail();
        },
        fail,
      );
    });
  }

  // ---------- resync ----------

  /** The server index is older than this device (restored backup): pull the whole index again. */
  private async resetIndexRev(): Promise<void> {
    this.log("server index is older than this device or has a new epoch, pulling the whole index again", this.readyRev, this.indexRev);
    this.indexRev = 0;
    await this.o.kv.set("meta:indexRev", 0);
    for (const rec of this.files.values()) {
      rec.rev = 0;
      await this.persistRec(rec);
      if (rec.deleted) await this.markIndexPending(rec);
    }
  }

  /** Queues the live files that the server index does not have (rev 0, nothing queued yet), as if they were new. */
  private async queueUnknownFiles(): Promise<void> {
    for (const rec of [...this.files.values()]) {
      if (rec.deleted || rec.rev > 0 || this.pendingIdx.has(rec.file) || this.blobPending.has(rec.file)) continue;
      if (!(await this.o.fs.stat(rec.path))) continue;
      if (!isDocType(rec.type)) {
        await this.lock(rec.file, async () => {
          if (await this.uploadBlob(rec)) await this.markIndexPending(rec);
        });
        continue;
      }
      if (this.lastHash.has(rec.file)) {
        const st = await this.load(rec.file);
        st.acked = EMPTY_SV;
        await this.o.kv.set("sv:" + rec.file, EMPTY_SV);
        this.dirty.add(rec.file);
        await this.o.kv.set("dirty:" + rec.file, true);
      }
      await this.markIndexPending(rec);
    }
  }

  private async resync(): Promise<void> {
    const epoch = ++this.epoch;
    const alive = () => epoch === this.epoch && !this.stopped;
    this.begin();
    try {
      let epochChanged = false;
      if (this.readyEpoch !== null) {
        const stored = await this.o.kv.get<string>("meta:epoch");
        epochChanged = stored !== undefined && stored !== this.readyEpoch;
      }
      if (epochChanged || (this.readyRev !== null && this.readyRev < this.indexRev)) await this.resetIndexRev();
      if (this.readyEpoch !== null) await this.o.kv.set("meta:epoch", this.readyEpoch);
      const gotIndex = await new Promise<boolean>((resolve) => {
        this.indexWaiter = resolve;
        if (!this.tr.send({ t: "index_pull", after: this.indexRev })) resolve(false);
      });
      if (!gotIndex || !alive()) return;
      if (!this.ready) {
        this.ready = true;
      }
      await this.queueUnknownFiles();
      if (!alive()) return;
      const unpushed = new Set([...this.dirty, ...this.pendingIdx, ...this.blobPending]).size;
      if (unpushed > 0) this.audit("resync", { message: `${unpushed} unpushed files after reconnect` });
      await this.sendPendingIndex();
      if (!alive()) return;
      await this.flushBlobUploads();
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
      if (!alive()) return;
      await this.downloadMissingBlobs(alive);
      if (alive()) await this.ensureSharedPlugins();
      if (alive()) this.o.plugins?.caughtUp();
    } catch (e) {
      this.log("resync failed", e);
      this.emit("error", { message: "resync failed: " + (e as Error).message });
      this.audit("error", { message: "resync failed: " + (e as Error).message });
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
    return b64enc(this.o.codec.seal("meta", rec.file, enc.encode(JSON.stringify({ path: rec.path, dev: this.o.deviceName }))));
  }

  private async markIndexPending(rec: FileRec): Promise<number> {
    await this.persistRec(rec);
    const ver = (this.pendingIdxVer.get(rec.file) ?? 0) + 1;
    this.pendingIdxVer.set(rec.file, ver);
    this.pendingIdx.add(rec.file);
    await this.o.kv.set("pidx:" + rec.file, ver);
    return ver;
  }

  private async putIndex(rec: FileRec): Promise<void> {
    const ver = await this.markIndexPending(rec);
    if (this.tr.connected) void this.sendIndexPut(rec, ver);
  }

  private async sendIndexPut(rec: FileRec, ver: number): Promise<void> {
    this.begin(rec.file);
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
      await this.o.kv.set("meta:indexRev", this.indexRev);
      const pf = pluginFileOf(rec.path);
      if (pf?.file === "manifest.json" && !rec.deleted) await this.o.kv.set("prev:" + pf.id, r.rev);
      if (this.pendingIdxVer.get(rec.file) === ver) {
        this.pendingIdx.delete(rec.file);
        this.pendingIdxVer.delete(rec.file);
        await this.o.kv.del("pidx:" + rec.file);
        const d = this.deferredEntries.get(rec.file);
        this.deferredEntries.delete(rec.file);
        if (d && d.rev > r.rev) this.inbox = this.inbox.then(() => this.applyEntry(d)).catch((e) => this.log("handle error", e));
      }
      if (cur && !cur.deleted && isDocType(cur.type)) {
        const st = await this.load(cur.file);
        await this.pushDiff(st);
      }
    } catch (e) {
      this.log("index put failed", e);
      this.emit("error", { path: rec.path, message: "index put failed: " + (e as Error).message });
      this.audit("error", { path: rec.path, doc: rec.file, message: "index put failed: " + (e as Error).message });
    } finally {
      this.end(rec.file);
    }
  }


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
    await this.lock(cur.file, () => this.loseCollision(cur, otherId));
  }

  private async loseCollision(cur: FileRec, otherId: string): Promise<void> {
    if (cur.deleted || this.files.get(cur.file) !== cur || this.conflicts.get(cur.file)?.other === otherId) return;
    if (cur.type === "data" || cur.type === "config" || (cur.type === "blob" && cur.rev === 0)) {
      this.collisionHold.delete(otherId);
      await this.adopt(cur, otherId);
      return;
    }
    this.collisionHold.add(otherId);
    let held = false;
    try {
      if (cur.type === "note" || cur.type === "canvas") {
        const same = await this.sameContent(cur, otherId);
        if (same === "equal") {
          this.collisionHold.delete(otherId);
          await this.adopt(cur, otherId);
          return;
        }
        if (same === "undecided") {
          const wait = this.o.collisionWaitMs ?? 30000;
          let since = this.collisionSince.get(cur.file);
          if (since === undefined) {
            since = Date.now();
            this.collisionSince.set(cur.file, since);
            const t = setTimeout(() => this.retryCollision(otherId), wait + 50);
            (t as any).unref?.();
          }
          if (Date.now() - since < wait) {
            held = true;
            this.undecided.set(otherId, cur.file);
            return;
          }
        }
      }
      const origPath = cur.path;
      const newPath = this.uniquePath(cur.path);
      const message = `same path as another file, renamed from ${cur.path}`;
      this.emit("conflict", { path: newPath, message, pending: cur.type !== "blob" });
      this.audit("conflict", { path: newPath, doc: cur.file, other: otherId, message });
      await this.moveRec(cur, newPath);
      if (cur.type !== "blob") await this.addConflict({ file: cur.file, other: otherId, origPath, kind: "text" });
    } finally {
      if (!held) {
        this.collisionHold.delete(otherId);
        this.collisionSince.delete(cur.file);
        this.undecided.delete(otherId);
      }
    }
    const other = this.files.get(otherId);
    if (other && !other.deleted) {
      if (isDocType(other.type)) {
        void this.pull(otherId);
        this.scheduleReconcile(otherId);
      } else {
        await this.onRemoteBlob(other);
      }
    }
  }

  private retryCollision(otherId: string): void {
    const mineId = this.undecided.get(otherId);
    if (!mineId) return;
    const mine = this.files.get(mineId);
    if (!mine || mine.deleted) {
      this.undecided.delete(otherId);
      this.collisionSince.delete(mineId);
      this.collisionHold.delete(otherId);
      return;
    }
    void this.lock(mineId, () => this.loseCollision(mine, otherId)).catch((e) => this.log("collision failed", e));
  }

  /** Moves a file on disk and in the index to `newPath`. */
  private async moveRec(rec: FileRec, newPath: string): Promise<void> {
    await this.renameLocal(rec.path, newPath);
    if (this.byPathKey.get(rec.pathKey) === rec.file) this.byPathKey.delete(rec.pathKey);
    rec.path = newPath;
    rec.pathKey = this.o.codec.pathKey(newPath);
    rec.format = classify(newPath, this.o.settings())?.format ?? rec.format;
    this.byPathKey.set(rec.pathKey, rec.file);
    await this.putIndex(rec);
  }

  /** Compares the local file `cur` with the live file `otherId`. Pulls the other file. */
  private async sameContent(cur: FileRec, otherId: string): Promise<"equal" | "different" | "undecided"> {
    await this.learn(otherId);
    const other = this.files.get(otherId);
    if (!other || other.deleted || other.type !== cur.type || !this.tr.connected) return "different";
    if (!(await this.o.fs.stat(cur.path))) return "different";
    const disk = await this.o.fs.read(cur.path);
    const fmt = other.format ?? "text";
    await this.pull(otherId);
    const st = await this.load(otherId);
    const rendered = renderFile(st.ydoc, fmt, null);
    if ((this.cursors.get(otherId) ?? 0) === 0 && rendered.trim() === "" && disk.trim() !== "") return "undecided";
    return contentEqual(fmt, rendered, disk) ? "equal" : "different";
  }

  /** Makes the index entry of `id` known, from the server if needed. */
  private async learn(id: string): Promise<void> {
    if (this.files.has(id)) return;
    await new Promise<void>((resolve) => {
      this.indexWaiter = () => resolve();
      if (!this.tr.send({ t: "index_pull", after: Math.max(0, this.indexRev - 1) })) resolve();
    });
  }

  private async addConflict(c: PendingConflict): Promise<void> {
    this.conflicts.set(c.file, c);
    await this.o.kv.set("conflict:" + c.file, c);
  }

  private async clearConflictsOf(id: string): Promise<void> {
    for (const c of [...this.conflicts.values()]) {
      if (c.file !== id && c.other !== id) continue;
      this.conflicts.delete(c.file);
      await this.o.kv.del("conflict:" + c.file);
    }
  }

  /** The unresolved path conflicts whose conflict copy still exists. */
  pendingConflicts(): (PendingConflict & { path: string })[] {
    const out: (PendingConflict & { path: string })[] = [];
    for (const c of this.conflicts.values()) {
      const mine = this.files.get(c.file);
      if (mine && !mine.deleted) out.push({ ...c, path: mine.path });
    }
    return out;
  }

  /** The text of the conflict copy and of the file at the original path. */
  async conflictTexts(file: string): Promise<{ mine: string; theirs: string }> {
    const c = this.conflicts.get(file);
    const mine = this.files.get(file);
    const theirs = c && this.files.get(c.other);
    if (!c || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error("conflict is gone");
    if (c.kind === "blob") throw new Error("not a text conflict");
    return { mine: await this.currentText(mine.path), theirs: await this.currentText(theirs.path) };
  }

  /** Device, time and size of the two sides of a conflict. The device of the remote side is not known. */
  async conflictInfo(file: string): Promise<{ mine: { device: string; mtime: number; size: number }; theirs: { device: string | null; size: number } }> {
    const c = this.conflicts.get(file);
    const mine = this.files.get(file);
    const theirs = c && this.files.get(c.other);
    if (!c || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error("conflict is gone");
    const ms = await this.o.fs.stat(mine.path);
    const ts = await this.o.fs.stat(theirs.path);
    return {
      mine: { device: this.o.deviceName, mtime: ms?.mtime ?? 0, size: ms?.size ?? 0 },
      theirs: { device: null, size: ts?.size ?? 0 },
    };
  }

  async resolveConflict(file: string, choice: ConflictChoice): Promise<void> {
    const c = this.conflicts.get(file);
    if (!c) throw new Error("conflict is gone");
    const mine = this.files.get(file);
    const theirs = this.files.get(c.other);
    if (choice === "theirs" && mine && !mine.deleted) {
      await this.lock(mine.file, async () => {
        await this.removeLocal(mine);
        await this.localDeleted(mine);
      });
    }
    if (choice === "mine" && c.kind === "blob") {
      if (theirs && !theirs.deleted && mine && !mine.deleted && (await this.o.fs.stat(mine.path))) {
        const bytes = await this.o.fs.readBinary(mine.path);
        await this.lock(mine.file, async () => {
          await this.removeLocal(mine);
          await this.localDeleted(mine);
        });
        await this.lock(theirs.file, async () => {
          await this.o.fs.writeBinary(theirs.path, bytes);
          if (await this.uploadBlob(theirs)) await this.putIndex(theirs);
        });
      }
    } else if (choice === "mine") {
      if (theirs && !theirs.deleted) {
        await this.lock(theirs.file, async () => {
          await this.removeLocal(theirs);
          await this.localDeleted(theirs);
        });
      }
      if (mine && !mine.deleted) await this.lock(mine.file, () => this.moveRec(mine, c.origPath));
    }
    this.conflicts.delete(file);
    await this.o.kv.del("conflict:" + file);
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
    this.emit("conflict", { path: mine.path, message: "adopted the remote file" });
    this.audit("conflict", { path: mine.path, doc: mine.file, other: otherId, message: "adopted the remote file" });
    if (mine.rev > 0) {
      await this.tombstone(mine);
    } else {
      this.pendingIdx.delete(mine.file);
      this.pendingIdxVer.delete(mine.file);
      await this.o.kv.del("pidx:" + mine.file);
      this.files.delete(mine.file);
      if (this.byPathKey.get(mine.pathKey) === mine.file) this.byPathKey.delete(mine.pathKey);
      await this.o.kv.del("index:" + mine.file);
      this.cursors.delete(mine.file);
      await this.o.kv.del("cur:" + mine.file);
      this.dirty.delete(mine.file);
      await this.o.kv.del("dirty:" + mine.file);
      await this.o.kv.del("sv:" + mine.file);
      this.setLastHash(mine.file, undefined);
      this.setBlobState(mine.file, null);
      this.markBlobPending(mine.file, false);
    }
    const st = this.docs.get(mine.file);
    if (st) await this.unload(st);
    await this.learn(otherId);
    const other = this.files.get(otherId);
    if (!other) return;
    const merge = mine.type === "data" || mine.type === "config";
    if (merge && !this.lastHash.has(otherId)) this.setLastHash(otherId, "adopted");
    if (merge) this.collisionHold.add(otherId);
    try {
      await this.pull(otherId);
      if (merge) await this.mergeIntoDisk(other);
    } finally {
      this.collisionHold.delete(otherId);
    }
    await this.reconcile(otherId);
  }

  /** Writes the keys of the shared document that the file on disk lacks into the file on disk. */
  private async mergeIntoDisk(rec: FileRec): Promise<void> {
    if (!rec.format || !(await this.o.fs.stat(rec.path))) return;
    const disk = await this.o.fs.read(rec.path);
    const st = await this.load(rec.file);
    const merged = mergeData(rec.format, renderFile(st.ydoc, rec.format, disk), disk);
    if (merged === null || merged === disk || contentEqual(rec.format, merged, disk)) return;
    this.tag(rec.path, merged);
    if (!(await this.o.fs.write(rec.path, merged, disk)) && !(await this.writeMerged(rec, st, rec.format, disk, merged))) this.scheduleReconcile(rec.file);
  }

  /** Called when a write was refused because the file changed since we read it. Adds the user's edit to the doc and writes the merge of both edits. */
  private async writeMerged(rec: FileRec, st: DocState, format: Format, disk: string, rendered: string): Promise<boolean> {
    if (!(await this.o.fs.stat(rec.path))) return false;
    const ours = await this.o.fs.read(rec.path);
    const merged = merge3(disk, ours, rendered);
    if (merged === null) return false;
    if (!applyFileAt(st.ydoc, rec.path, format, merged, LOCAL)) return false;
    this.tag(rec.path, merged);
    if (!(await this.o.fs.write(rec.path, merged, ours))) return false;
    this.setLastHash(rec.file, fastHash(merged));
    const stat = await this.o.fs.stat(rec.path);
    if (stat) this.setStat(rec.file, stat);
    await this.pushDiff(st);
    return true;
  }

  private liveCount(): number {
    let n = 0;
    for (const r of this.files.values()) if (!r.deleted) n++;
    return n;
  }

  /** Asks the user before many files are deleted. When refused, stops the sync and returns false. */
  private async massGuard(count: number, what: "remote deletes" | "local deletes"): Promise<boolean> {
    const total = Math.max(this.liveCount(), 1);
    if (!(count > MASS_DELETE_COUNT || (count > MASS_DELETE_MIN_PERCENT && count * 4 > total))) return true;
    if (!this.o.confirmMassDelete || (await this.o.confirmMassDelete(count, total, what))) return true;
    const message = `${what}: ${count} of ${total} files would be deleted. Stopped.`;
    this.emit("error", { message });
    this.audit("error", { message });
    this.stopped = true;
    this.epoch++;
    this.tr.stop();
    this.indexWaiter?.(false);
    this.indexWaiter = null;
    this.setStatus("error", "stopped: mass delete");
    return false;
  }

  private async allowRemoteDeletes(entries: any[]): Promise<boolean> {
    let count = 0;
    for (const e of entries) {
      const old = this.files.get(e.file);
      if (e.deleted && old && !old.deleted && e.rev > old.rev) count++;
    }
    return this.massGuard(count, "remote deletes");
  }

  private async applyEntry(e: any): Promise<void> {
    if (this.pendingIdx.has(e.file)) {
      const d = this.deferredEntries.get(e.file);
      if (!d || e.rev > d.rev) this.deferredEntries.set(e.file, e);
      return;
    }
    const old = this.files.get(e.file);
    if (old && e.rev <= old.rev) return;
    let path: string;
    try {
      const meta = JSON.parse(dec.decode(this.o.codec.open("meta", e.file, b64dec(e.meta))));
      path = meta.path;
      if (typeof meta.dev === "string") this.senders.set(e.file, meta.dev);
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
      if (rec.deleted) {
        const keepDoc = isDocType(old.type) && (await this.docEditedLocally(old));
        this.clearDirty(old.file);
        if (keepDoc) {
          this.keptAfterDelete.add(old.path);
          this.setLastHash(old.file, undefined);
          this.setStat(old.file, null);
          const st = this.docs.get(old.file);
          if (st?.bound) st.bound.handle.destroy();
          this.debounceLocal(old.path);
        } else if (old.type === "blob" && (await this.blobEditedLocally(old))) {
          this.setBlobState(old.file, null);
          this.markBlobPending(old.file, false);
          this.setStat(old.file, null);
          this.debounceLocal(old.path);
        } else if (pluginFileOf(old.path)) {
          const id = pluginFileOf(old.path)!.id;
          const over = this.o.pluginOverrides?.();
          if (over && over[id] !== "off") {
            this.emit("delete", { path: old.path, message: "remote" });
            await this.o.plugins?.removing(id);
            await this.removeLocal(old);
            this.o.plugins?.bundleWritten(id, null);
          }
        } else {
          this.emit("delete", { path: old.path, message: "remote" });
          await this.removeLocal(old);
        }
      } else if (old.path !== rec.path) {
        this.emit("rename", { path: rec.path, message: `from ${old.path}` });
        await this.renameLocal(old.path, rec.path);
        this.selfOp("del:" + old.path);
        try {
          await this.o.fs.pruneEmptyDirs(old.path);
        } catch (e) {
          this.log("prune failed", old.path, e);
        }
      }
    }
    if (old && !old.deleted && this.byPathKey.get(old.pathKey) === old.file) this.byPathKey.delete(old.pathKey);
    const holderId = rec.deleted ? undefined : this.byPathKey.get(rec.pathKey);
    const holder = holderId && holderId !== rec.file ? this.files.get(holderId) : undefined;
    this.files.set(rec.file, rec);
    if (!rec.deleted) this.byPathKey.set(rec.pathKey, rec.file);
    if (rec.deleted) await this.clearConflictsOf(rec.file);
    await this.persistRec(rec);
    let collided = false;
    if (holder && !holder.deleted && this.pendingIdx.has(holder.file)) {
      collided = isDocType(rec.type);
      if (collided) this.collisionHold.add(rec.file);
      void this.lock(holder.file, () => this.loseCollision(holder, rec.file)).catch((e) => this.log("collision failed", e));
    }
    if (rec.deleted) return;
    if (!old || old.deleted) this.emit("create", { path: rec.path, message: "remote" });
    if (collided) return;
    if (isDocType(rec.type)) {
      if (!old || old.deleted) {
        if (this.tr.connected) void this.pull(rec.file);
      }
    } else {
      await this.onRemoteBlob(rec);
    }
  }


  private clearDirty(id: string): void {
    this.dirty.delete(id);
    void this.o.kv.del("dirty:" + id);
  }

  private async docEditedLocally(rec: FileRec): Promise<boolean> {
    if (this.dirty.has(rec.file)) return true;
    if (!(await this.o.fs.stat(rec.path))) return false;
    return fastHash(await this.o.fs.read(rec.path)) !== this.lastHash.get(rec.file);
  }

  private async blobEditedLocally(rec: FileRec): Promise<boolean> {
    if (!(await this.o.fs.stat(rec.path))) return false;
    if (this.blobPending.has(rec.file)) return true;
    const bs = this.blobState.get(rec.file);
    if (!bs) return false;
    return (await sha256Hex(await this.o.fs.readBinary(rec.path))) !== bs.plain;
  }

  private async removeLocal(rec: FileRec): Promise<void> {
    this.selfOp("del:" + rec.path);
    try {
      if (await this.o.fs.stat(rec.path)) await this.o.fs.remove(rec.path);
      await this.o.fs.pruneEmptyDirs(rec.path);
    } catch (e) {
      this.log("remove failed", rec.path, e);
    }
    const st = this.docs.get(rec.file);
    if (st?.bound) st.bound.handle.destroy();
    this.setLastHash(rec.file, undefined);
    this.setStat(rec.file, null);
    this.setBlobState(rec.file, null);
    this.markBlobPending(rec.file, false);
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
    if (rec && !rec.deleted) void this.lock(rec.file, async () => void (this.skipExcluded(rec) || (await this.localDeleted(rec))));
  }

  /** For a bundle file of a plugin that does not sync on this device: forgets the local copy and returns true.
   *  The local delete does not reach the other devices, and the next `applyBundle` downloads the file again. */
  private skipExcluded(rec: FileRec): boolean {
    const pf = pluginFileOf(rec.path);
    if (!pf || this.o.settings().pluginRuns(pf.id)) return false;
    this.setBlobState(rec.file, null);
    this.setStat(rec.file, null);
    return true;
  }

  /** The IDs of the plugins with a `manifest.json` on the server. */
  remotePlugins(): string[] {
    const ids = new Set<string>();
    for (const r of this.files.values()) {
      const pf = pluginFileOf(r.path);
      if (!r.deleted && pf?.file === "manifest.json") ids.add(pf.id);
    }
    return [...ids];
  }

  /** Deletes all files of one plugin, `data.json` included, here and on the server, and removes it from the shared list.
   *  Each device that syncs the plugin then removes it. */
  async deletePlugin(id: string): Promise<void> {
    await this.o.plugins?.removing(id);
    for (const rec of [...this.files.values()]) {
      if (rec.deleted || (pluginFileOf(rec.path)?.id ?? pluginSettingsOf(rec.path)) !== id) continue;
      await this.lock(rec.file, async () => {
        await this.removeLocal(rec);
        await this.localDeleted(rec);
      });
    }
    if (this.shared.has(id)) await this.setSharedPlugins([...this.shared].filter((x) => x !== id));
  }

  /** The plugin IDs in the local `.obsidian/obsink-plugins.json`. */
  sharedPlugins(): ReadonlySet<string> {
    return this.shared;
  }

  /** Writes the shared plugin list. It syncs to the other devices. */
  async setSharedPlugins(ids: Iterable<string>): Promise<void> {
    await this.o.fs.write(SHARED_PLUGINS, JSON.stringify([...new Set(ids)].sort(), null, 2));
    await this.sharedWritten();
  }

  /** With plugin code sync on: creates the shared list from the local `community-plugins.json`
   *  when neither the server nor the disk has it. */
  async ensureSharedPlugins(): Promise<void> {
    if (!this.o.pluginOverrides?.()) return;
    const rec = this.recByPath(SHARED_PLUGINS);
    if ((rec && !rec.deleted) || (await this.o.fs.stat(SHARED_PLUGINS))) return;
    const ids = (await this.readIds(ENABLED_PLUGINS)) ?? new Set<string>();
    ids.delete(PLUGIN_ID);
    await this.setSharedPlugins(ids);
  }

  /** Writes `community-plugins.json` as Obsink's own write, so it does not change the shared list. */
  async writeEnabled(ids: Iterable<string>): Promise<void> {
    const want = new Set(ids);
    const cur = await this.readIds(ENABLED_PLUGINS);
    this.enabled = want;
    if (cur && cur.size === want.size && [...want].every((id) => cur.has(id))) return;
    const text = JSON.stringify([...want], null, 2);
    this.tag(ENABLED_PLUGINS, text);
    await this.o.fs.write(ENABLED_PLUGINS, text);
  }

  private async readIds(path: string): Promise<Set<string> | null> {
    try {
      const v = JSON.parse(await this.o.fs.read(path));
      return Array.isArray(v) ? new Set(v.filter((x): x is string => typeof x === "string")) : null;
    } catch {
      return null;
    }
  }

  /** After a write of the shared list: installs the bundles that now run here and tells the app. */
  private async sharedWritten(): Promise<void> {
    const next = await this.readIds(SHARED_PLUGINS);
    if (!next) return;
    const changed = [...new Set([...next, ...this.shared])].filter((id) => next.has(id) !== this.shared.has(id));
    if (!changed.length) return;
    this.shared = next;
    await this.pluginToggled(changed);
    this.o.plugins?.sharedChanged();
  }

  /** A local write of `community-plugins.json` that Obsink did not make: plugins turned on or off without an override go to the shared list. */
  private async enabledWritten(): Promise<void> {
    const now = await this.readIds(ENABLED_PLUGINS);
    if (!now) return;
    const prev = this.enabled;
    this.enabled = now;
    const over = this.o.pluginOverrides?.();
    if (!over) return;
    const next = new Set(this.shared);
    for (const id of now) if (!prev.has(id) && !over[id] && id !== PLUGIN_ID) next.add(id);
    for (const id of prev) if (!now.has(id) && !over[id]) next.delete(id);
    if (next.size !== this.shared.size || [...next].some((id) => !this.shared.has(id))) await this.setSharedPlugins(next);
  }

  /** Call after the user turns plugin sync on or off. For each plugin that now syncs: uploads the local files and installs the server bundle. */
  async pluginToggled(ids: string[]): Promise<void> {
    const on = ids.filter((id) => this.o.settings().pluginRuns(id));
    if (!on.length) return;
    await this.scan();
    for (const id of on) await this.lock("bundle:" + id, () => this.applyBundle(id)).catch((e) => this.log("plugin bundle failed", id, e));
  }

  notifyRenamed(from: string, to: string): void {
    if (this.consumeSelfOp(`mv:${from}>${to}`)) return;
    void (async () => {
      const rec = this.recByPath(from);
      if (!rec || rec.deleted) return this.notifyModified(to);
      const c = classify(to, this.o.settings());
      await this.lock(rec.file, async () => {
        if (!c) return void (this.skipExcluded(rec) || (await this.localDeleted(rec)));
        if (c.type !== rec.type) {
          await this.localDeleted(rec);
          return this.debounceLocal(to);
        }
        this.emit("rename", { path: to, message: `from ${rec.path}` });
        this.audit("rename", { path: to, doc: rec.file, message: `from ${rec.path}` });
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
      }, pluginFileOf(path) ? (this.o.pluginQuietMs ?? 3000) : (this.o.quietMs ?? 150)),
    );
  }

  private async localChanged(path: string): Promise<void> {
    if (path === ENABLED_PLUGINS && !this.stopped) return this.enabledWritten();
    const c = classify(path, this.o.settings());
    if (!c || this.stopped) return;
    if (!this.ready) return;
    const pf = pluginFileOf(path);
    if (pf) return this.scheduleUpload(pf.id);
    const rec = this.recByPath(path);
    if (rec && !rec.deleted && rec.path !== path && (await this.o.fs.stat(path)) && (await this.o.fs.stat(rec.path))) {
      return this.createFoldedName(path, c.type, c.format);
    }
    if (rec && !rec.deleted) return this.reconcile(rec.file);
    if (!(await this.o.fs.stat(path))) return;
    await this.createLocal(path, c.type, c.format);
  }

  private async localDeleted(rec: FileRec): Promise<void> {
    this.emit("delete", { path: rec.path, message: "local" });
    this.audit("delete", { path: rec.path, doc: rec.file, message: "local" });
    await this.tombstone(rec);
  }

  /** Marks the file deleted and sends the delete to the server. */
  private async tombstone(rec: FileRec): Promise<void> {
    rec.deleted = true;
    this.clearEditorNewer(rec.file);
    await this.clearConflictsOf(rec.file);
    this.clearDirty(rec.file);
    if (this.byPathKey.get(rec.pathKey) === rec.file) this.byPathKey.delete(rec.pathKey);
    this.setLastHash(rec.file, undefined);
    this.setStat(rec.file, null);
    this.setBlobState(rec.file, null);
    this.markBlobPending(rec.file, false);
    await this.putIndex(rec);
  }

  private async createFoldedName(path: string, type: FileType, format: Format | null): Promise<void> {
    const alt = this.uniquePath(path);
    this.emit("conflict", { path: alt, message: `renamed from ${path}` });
    this.audit("conflict", { path: alt, message: `name differs only in case, renamed from ${path}` });
    await this.renameLocal(path, alt);
    await this.createLocal(alt, type, format);
  }

  private async createLocal(path: string, type: FileType, format: Format | null): Promise<void> {
    const pf = pluginFileOf(path);
    if (pf && (!this.bundleUploading.has(pf.id) || ((await this.o.fs.stat(path))?.size ?? 0) > PLUGIN_FILE_MAX)) return;
    const kept = this.keptAfterDelete.delete(path);
    const old = kept ? null : await this.oldCopy(path, type, format);
    if (old?.kind === "ask") {
      if (!this.pendingOld.has(path)) {
        this.pendingOld.set(path, { file: old.file, type, format });
        this.emit("conflict", { path, message: "may be an old copy of a deleted file", pending: true, oldCopy: true });
      }
      return;
    }
    if (old) {
      await this.removeOldCopy(path, old);
      return;
    }
    const id = newFileId();
    const rec: FileRec = { file: id, type, format, pathKey: this.o.codec.pathKey(path), path, blob: null, deleted: false, rev: 0 };
    this.files.set(id, rec);
    const held = this.byPathKey.get(rec.pathKey);
    if (!held || !this.files.get(held) || this.files.get(held)!.deleted) this.byPathKey.set(rec.pathKey, id);
    await this.persistRec(rec);
    this.setCursor(id, 0);
    let ok = true;
    await this.lock(id, async () => {
      if (isDocType(type)) {
        const raw = await this.o.fs.read(path);
        const st = await this.load(id);
        applyFileAt(st.ydoc, path, format!, raw, LOCAL);
        this.setLastHash(id, fastHash(raw));
        const s = await this.o.fs.stat(path);
        if (s) this.setStat(id, s);
      } else {
        ok = await this.uploadBlob(rec);
      }
    });
    if (ok) {
      this.emit("create", { path, size: (await this.o.fs.stat(path))?.size, message: "local" });
      await this.putIndex(rec);
    }
  }

  private async removeOldCopy(path: string, old: OldCopy): Promise<void> {
    const message = old.kind === "moved" ? `old copy of ${old.to}` : "old copy of a file deleted on the server";
    this.selfOp("del:" + path);
    await this.o.fs.remove(path);
    this.emit("delete", { path, message });
    this.audit("delete", { path, doc: old.file, message });
  }

  /** The local files that match a deleted record and wait for the user. They stay on disk and are not uploaded. */
  pendingOldCopies(): { path: string; file: string }[] {
    return [...this.pendingOld].map(([path, v]) => ({ path, file: v.file }));
  }

  /** "remove" removes the local file. "keep" syncs it as a new file. */
  async resolveOldCopy(path: string, choice: "remove" | "keep"): Promise<void> {
    const p = this.pendingOld.get(path);
    if (!p) return;
    this.pendingOld.delete(path);
    if (!(await this.o.fs.stat(path))) return;
    if (choice === "remove") return this.removeOldCopy(path, { kind: "deleted", file: p.file });
    this.keptAfterDelete.add(path);
    await this.createLocal(path, p.type, p.format);
  }

  /** A local file with no live record that is an old copy of a file deleted or moved on the server. */
  private async oldCopy(path: string, type: FileType, format: Format | null): Promise<OldCopy | null> {
    const s = await this.o.fs.stat(path);
    if (!s || s.size === 0) return null;
    const key = this.o.codec.pathKey(path);
    const doc = isDocType(type);
    const cands: FileRec[] = [];
    for (const r of this.files.values()) {
      if (r.type !== type) continue;
      if (r.deleted) {
        const seenAt = this.seen.get(r.file);
        const since = seenAt !== undefined && seenAt > 0 ? seenAt : this.enrolledAt;
        if (since !== undefined && s.mtime > since) continue;
        if (r.pathKey === key) cands.push(r);
      } else if (r.path !== path && (doc || baseOf(r.path) === baseOf(path)) && !(await this.o.fs.stat(r.path))) {
        cands.push(r);
      }
    }
    if (!cands.length) return null;
    cands.sort((a, b) => Number(a.deleted) - Number(b.deleted));
    const fmt = format ?? "text";
    const disk = doc ? await this.o.fs.read(path) : "";
    const plain = doc ? "" : await sha256Hex(await this.o.fs.readBinary(path));
    for (const r of cands) {
      let same: boolean;
      if (doc) {
        if (!this.cursors.has(r.file)) await this.pull(r.file);
        const st = await this.load(r.file);
        same = this.cursors.has(r.file) && contentEqual(fmt, renderFileAt(st.ydoc, r.path, fmt, disk), disk);
      } else {
        const bytes = await this.downloadBlob(r);
        same = !!bytes && (await sha256Hex(bytes)) === plain;
      }
      if (same) return r.deleted ? { kind: "ask", file: r.file } : { kind: "moved", file: r.file, to: r.path };
    }
    return null;
  }

  private renamedInScan = new Set<string>();

  /** Matches new files to missing records by content hash. A match is a rename done while the plugin was off. Returns the paths it handled. */
  private async matchRenames(fresh: { path: string; type: FileType; format: Format | null }[], missing: FileRec[]): Promise<Set<string>> {
    const handled = new Set<string>();
    if (!fresh.length || !missing.length) return handled;
    const byHash = new Map<string, FileRec[]>();
    for (const rec of missing) {
      const h = isDocType(rec.type) ? this.lastHash.get(rec.file) : this.blobState.get(rec.file)?.plain;
      if (!h) continue;
      const k = rec.type + ":" + h;
      byHash.set(k, [...(byHash.get(k) ?? []), rec]);
    }
    if (!byHash.size) return handled;
    for (const f of fresh) {
      try {
        const h = isDocType(f.type) ? fastHash(await this.o.fs.read(f.path)) : await sha256Hex(await this.o.fs.readBinary(f.path));
        const list = byHash.get(f.type + ":" + h);
        const rec = list?.shift();
        if (!rec) continue;
        await this.lock(rec.file, async () => {
          this.emit("rename", { path: f.path, message: `from ${rec.path}` });
          this.audit("rename", { path: f.path, doc: rec.file, message: `from ${rec.path}` });
          this.byPathKey.delete(rec.pathKey);
          rec.path = f.path;
          rec.pathKey = this.o.codec.pathKey(f.path);
          rec.format = f.format;
          this.byPathKey.set(rec.pathKey, rec.file);
          await this.putIndex(rec);
        });
        handled.add(f.path);
        this.renamedInScan.add(rec.file);
      } catch (e) {
        this.log("rename match failed", f.path, e);
      }
    }
    return handled;
  }

  private scanChain: Promise<void> = Promise.resolve();

  /** Runs one scan at a time, so two scans never both ask about the same deletes. */
  scan(): Promise<void> {
    const run = this.scanChain.then(() => this.scanOnce());
    this.scanChain = run.catch(() => {});
    return run;
  }

  private async scanOnce(): Promise<void> {
    const paths = await this.o.fs.list();
    const seen = new Set<string>();
    const bundles = new Set<string>();
    const fresh: { path: string; type: FileType; format: Format | null }[] = [];
    for (const path of paths) {
      const c = classify(path, this.o.settings());
      if (!c) continue;
      seen.add(path);
      const pf = pluginFileOf(path);
      if (pf) bundles.add(pf.id);
      try {
        const rec = this.recByPath(path);
        if (rec && !rec.deleted && rec.path !== path && paths.includes(rec.path)) {
          await this.createFoldedName(path, c.type, c.format);
        } else if (rec && !rec.deleted) {
          const s = await this.o.fs.stat(path);
          const cached = this.stats.get(rec.file);
          const known = isDocType(rec.type) ? this.lastHash.has(rec.file) : this.blobState.has(rec.file);
          if (s && cached && cached.mtime === s.mtime && cached.size === s.size && known) continue;
          await this.reconcile(rec.file);
        } else {
          fresh.push({ path, type: c.type, format: c.format });
        }
      } catch (e) {
        this.log("scan item failed", path, e);
      }
    }
    const missingAll: FileRec[] = [];
    for (const rec of [...this.files.values()]) {
      const known = isDocType(rec.type) ? this.lastHash.has(rec.file) : this.blobState.has(rec.file);
      if (!rec.deleted && known && !seen.has(rec.path) && !(await this.o.fs.stat(rec.path))) missingAll.push(rec);
    }
    const handled = await this.matchRenames(fresh, missingAll).catch((e) => (this.log("rename match failed", e), new Set<string>()));
    for (const f of fresh) {
      if (handled.has(f.path)) continue;
      try {
        await this.createLocal(f.path, f.type, f.format);
      } catch (e) {
        this.log("scan item failed", f.path, e);
      }
    }
    for (const id of bundles) await this.uploadBundle(id).catch((e) => this.log("plugin upload failed", id, e));
    const missing = missingAll.filter((r) => !this.renamedInScan.has(r.file));
    this.renamedInScan.clear();
    if (!(await this.massGuard(missing.filter((r) => !this.skipExcluded(r)).length, "local deletes"))) return;
    for (const rec of missing) {
      await this.lock(rec.file, async () => void (this.skipExcluded(rec) || (await this.localDeleted(rec))));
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

  private clearEditorNewer(id: string): void {
    this.editorNewer.delete(id);
  }

  private async reconcileInner(id: string): Promise<void> {
    const rec = this.files.get(id);
    if (!rec || rec.deleted || this.stopped) return this.clearEditorNewer(id);
    if (!isDocType(rec.type)) return this.reconcileBlob(rec);
    if (!classify(rec.path, this.o.settings())) return this.clearEditorNewer(id);
    if (this.collisionHold.has(id)) return this.clearEditorNewer(id);
    const st = await this.load(id);
    if (st.bound) return;
    const exists = !!(await this.o.fs.stat(rec.path));
    if (!exists) {
      if (this.lastHash.has(id)) return this.localDeleted(rec);
      if (!this.cursors.has(id)) return this.clearEditorNewer(id);
    }
    if (exists && !this.cursors.has(id)) return this.clearEditorNewer(id);
    const unknownHash = !this.lastHash.has(id);
    if (exists && unknownHash && this.pulling.has(id)) return this.clearEditorNewer(id);
    let disk: string | null = null;
    if (exists) disk = await this.o.fs.read(rec.path);
    const format = rec.format ?? "text";
    const keptNewer = disk !== null && this.editorNewer.get(id) === fastHash(disk);
    if (disk !== null && fastHash(disk) !== this.lastHash.get(id) && !keptNewer) {
      const remote = renderFileAt(st.ydoc, rec.path, format, disk);
      if (unknownHash && remote !== "" && remote !== disk && !contentEqual(format, remote, disk)) {
        const alt = this.uniquePath(rec.path);
        this.emit("conflict", { path: alt, message: `renamed from ${rec.path}` });
        this.audit("conflict", { path: alt, doc: rec.file, message: `disk copy differs from the synced file, renamed from ${rec.path}` });
        await this.renameLocal(rec.path, alt);
        this.debounceLocal(alt);
        disk = null;
      } else {
        this.log("apply disk", rec.path);
        if (!applyFileAt(st.ydoc, rec.path, format, disk, LOCAL)) {
          if (!this.invalid.has(id)) {
            this.invalid.add(id);
            this.emit("error", { path: rec.path, message: "file is not valid, not synced until it is" });
          }
          return this.clearEditorNewer(id);
        }
        this.invalid.delete(id);
      }
    }
    const rendered = renderFileAt(st.ydoc, rec.path, format, disk);
    if (disk !== null && rendered !== disk && contentEqual(format, rendered, disk)) {
      this.setLastHash(id, fastHash(disk));
    } else if (rendered !== disk) {
      if (rendered === "" && disk !== null && disk !== "" && this.lastHash.has(id)) return this.clearEditorNewer(id);
      this.tag(rec.path, rendered);
      if (!(await this.o.fs.write(rec.path, rendered, disk ?? undefined))) {
        if (disk === null || !(await this.writeMerged(rec, st, format, disk, rendered))) this.scheduleReconcile(id);
        return;
      }
      this.setLastHash(id, fastHash(rendered));
      if (rec.type === "config") this.o.plugins?.configWritten(rec.path);
    } else {
      this.setLastHash(id, fastHash(rendered));
    }
    this.clearEditorNewer(id);
    const s = await this.o.fs.stat(rec.path);
    if (s) this.setStat(id, s);
    if (rec.path === SHARED_PLUGINS) void this.sharedWritten().catch((e) => this.log("shared plugin list failed", e));
    await this.pushDiff(st);
  }



  // ---------- blobs ----------

  private async localManifestVersion(id: string): Promise<string | null> {
    try {
      return JSON.parse(await this.o.fs.read(`.obsidian/plugins/${id}/manifest.json`)).version ?? null;
    } catch {
      return null;
    }
  }

  private setBlobState(id: string, v: { blob: string; plain: string } | null): void {
    if (v) {
      this.blobState.set(id, v);
      void this.o.kv.set("bs:" + id, v);
    } else {
      this.blobState.delete(id);
      void this.o.kv.del("bs:" + id);
    }
  }

  private markBlobPending(id: string, on: boolean): void {
    if (on) {
      this.blobPending.add(id);
      void this.o.kv.set("bup:" + id, true);
    } else {
      this.blobPending.delete(id);
      void this.o.kv.del("bup:" + id);
    }
  }

  private async uploadBlob(rec: FileRec): Promise<boolean> {
    const pf = pluginFileOf(rec.path);
    if (pf && (((await this.o.fs.stat(rec.path))?.size ?? 0) > PLUGIN_FILE_MAX || !(await this.localManifestVersion(pf.id)))) return false;
    const bytes = await this.o.fs.readBinary(rec.path);
    const plain = await sha256Hex(bytes);
    const sealed = this.o.codec.seal("blob", rec.file, bytes);
    const hash = await sha256Hex(sealed);
    try {
      await this.api.putBlob(hash, sealed);
    } catch (e) {
      this.log("blob upload deferred", rec.path, e);
      this.markBlobPending(rec.file, true);
      this.setBlobState(rec.file, { blob: "", plain });
      return false;
    }
    rec.blob = hash;
    this.markBlobPending(rec.file, false);
    this.setBlobState(rec.file, { blob: hash, plain });
    const s = await this.o.fs.stat(rec.path);
    if (s) this.setStat(rec.file, s);
    return true;
  }

  private async flushBlobUploads(): Promise<void> {
    for (const id of [...this.blobPending]) {
      const rec = this.files.get(id);
      if (!rec || rec.deleted) {
        this.markBlobPending(id, false);
        continue;
      }
      await this.lock(id, async () => {
        if (!(await this.o.fs.stat(rec.path))) return;
        if (await this.uploadBlob(rec)) await this.putIndex(rec);
      });
    }
  }

  private async downloadBlob(rec: FileRec): Promise<Uint8Array | null> {
    if (!rec.blob) return null;
    try {
      const sealed = await this.api.getBlob(rec.blob);
      if ((await sha256Hex(sealed)) !== rec.blob) throw new Error("blob hash mismatch");
      return this.o.codec.open("blob", rec.file, sealed);
    } catch (e) {
      this.log("blob download failed", rec.path, e);
      return null;
    }
  }

  private async writeBlobLocal(rec: FileRec, bytes: Uint8Array): Promise<void> {
    const plain = await sha256Hex(bytes);
    this.setBlobState(rec.file, { blob: rec.blob!, plain });
    await this.o.fs.writeBinary(rec.path, bytes);
    const s = await this.o.fs.stat(rec.path);
    if (s) this.setStat(rec.file, s);
  }

  private async onRemoteBlob(rec: FileRec): Promise<void> {
    const bs = this.blobState.get(rec.file);
    if (bs && bs.blob === rec.blob) return;
    const pf = pluginFileOf(rec.path);
    if (pf) return this.scheduleBundle(pf.id);
    const exists = !!(await this.o.fs.stat(rec.path));
    await this.lock(rec.file, async () => {
      if (exists !== !!bs) return this.reconcileBlob(rec);
      const bytes = await this.downloadBlob(rec);
      if (bytes) {
        this.dlFails.delete(rec.file);
        if (exists && (await this.blobEditedLocally(rec))) {
          if ((await sha256Hex(await this.o.fs.readBinary(rec.path))) === (await sha256Hex(bytes))) {
            this.markBlobPending(rec.file, false);
            this.setBlobState(rec.file, { blob: rec.blob!, plain: await sha256Hex(bytes) });
            const s = await this.o.fs.stat(rec.path);
            if (s) this.setStat(rec.file, s);
            return;
          }
          await this.keepBlobCopy(rec);
        }
        await this.writeBlobLocal(rec, bytes);
      } else this.scheduleDownloadRetry(rec);
    });
  }

  private scheduleDownloadRetry(rec: FileRec): void {
    if (this.stopped) return;
    const prev = this.dlFails.get(rec.file);
    const f = prev && prev.blob === rec.blob ? prev : { blob: rec.blob!, n: 0 };
    if (f.n === 0) this.emit("error", { path: rec.path, message: "blob download failed, retrying" });
    const delay = BLOB_RETRY_MS[Math.min(f.n, BLOB_RETRY_MS.length - 1)];
    f.n++;
    this.dlFails.set(rec.file, f);
    const k = "d:" + rec.file;
    const t = this.timers.get(k);
    if (t) clearTimeout(t);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        const cur = this.files.get(rec.file);
        if (this.stopped || !cur || cur.deleted || !cur.blob || cur.blob !== f.blob || this.blobState.get(cur.file)?.blob === cur.blob) {
          this.dlFails.delete(rec.file);
          return;
        }
        void this.onRemoteBlob(cur).catch((e) => this.log("blob download failed", cur.path, e));
      }, delay),
    );
  }

  /** Renames the locally edited file to a conflict copy, registers a conflict for it, and clears the sync state of `rec`. */
  private async keepBlobCopy(rec: FileRec): Promise<void> {
    const alt = this.uniquePath(rec.path);
    const c = classify(alt, this.o.settings());
    this.emit("conflict", { path: alt, message: `renamed from ${rec.path}`, pending: true });
    this.audit("conflict", { path: alt, doc: rec.file, message: `attachment changed on both sides, renamed from ${rec.path}` });
    await this.renameLocal(rec.path, alt);
    this.markBlobPending(rec.file, false);
    this.keptAfterDelete.add(alt);
    await this.createLocal(alt, c?.type ?? "blob", c?.format ?? null);
    this.keptAfterDelete.delete(alt);
    const copy = this.recByPath(alt);
    if (copy && !copy.deleted) await this.addConflict({ file: copy.file, other: rec.file, origPath: rec.path, kind: "blob" });
  }

  private async downloadMissingBlobs(alive: () => boolean): Promise<void> {
    const bundles = new Set<string>();
    for (const rec of [...this.files.values()]) {
      if (!alive()) return;
      if (rec.deleted || rec.type !== "blob" || !rec.blob || this.blobPending.has(rec.file)) continue;
      if (this.blobState.get(rec.file)?.blob === rec.blob) continue;
      const pf = pluginFileOf(rec.path);
      if (pf) {
        bundles.add(pf.id);
        continue;
      }
      try {
        await this.onRemoteBlob(rec);
      } catch (e) {
        this.log("blob download failed", rec.path, e);
      }
    }
    for (const id of bundles) if (alive()) await this.lock("bundle:" + id, () => this.applyBundle(id)).catch((e) => this.log("plugin bundle failed", id, e));
  }

  // ---------- plugin bundles ----------

  private scheduleBundle(id: string): void {
    const k = "b:" + id;
    const t = this.timers.get(k);
    if (t) clearTimeout(t);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        void this.lock("bundle:" + id, () => this.applyBundle(id)).catch((e) => this.log("plugin bundle failed", id, e));
      }, 300),
    );
  }

  private scheduleUpload(id: string): void {
    const k = "u:" + id;
    const t = this.timers.get(k);
    if (t) clearTimeout(t);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        void this.uploadBundle(id).catch((e) => this.log("plugin upload failed", id, e));
      }, this.o.pluginQuietMs ?? 3000),
    );
  }

  /** The version in the server `manifest.json` of a plugin, or null when the server has none. Cached per blob in kv. */
  private async serverManifestVersion(id: string): Promise<string | null> {
    const man = [...this.files.values()].find((r) => !r.deleted && r.blob && pluginFileOf(r.path)?.id === id && pluginFileOf(r.path)!.file === "manifest.json");
    if (!man) return null;
    const cached = await this.o.kv.get<string>("mv:" + man.blob);
    if (cached != null) return cached;
    const bytes = await this.downloadBlob(man);
    if (!bytes) throw new Error("cannot read the server manifest of " + id);
    let version = "";
    try {
      version = String(JSON.parse(dec.decode(bytes)).version ?? "");
    } catch {}
    await this.o.kv.set("mv:" + man.blob, version);
    return version;
  }

  /** True when the local plugin is newer than the server copy, or the server has none. */
  private async uploadAllowed(id: string): Promise<boolean> {
    const local = await this.localManifestVersion(id);
    if (!local) return false;
    const server = await this.serverManifestVersion(id);
    return server === null || cmpVersion(local, server) > 0;
  }

  /** Uploads the local files of one plugin, `manifest.json` last, when the local version is newer than the server version. */
  private uploadBundle(id: string): Promise<void> {
    return this.lock("bundle:" + id, async () => {
      if (this.stopped || !this.ready || !this.o.settings().pluginSync(id)) return;
      if (!(await this.uploadAllowed(id))) return;
      const version = (await this.localManifestVersion(id))!;
      const man = `.obsidian/plugins/${id}/manifest.json`;
      const paths = (await this.o.fs.list()).filter((p) => pluginFileOf(p)?.id === id && classify(p, this.o.settings()));
      this.bundleUploading.add(id);
      try {
        for (const path of [...paths.filter((p) => p !== man), ...paths.filter((p) => p === man)]) {
          const rec = this.recByPath(path);
          if (rec && !rec.deleted) await this.reconcile(rec.file);
          else if (await this.o.fs.stat(path)) await this.createLocal(path, "blob", null);
        }
      } finally {
        this.bundleUploading.delete(id);
      }
      const rec = this.recByPath(man);
      if (rec?.blob) await this.o.kv.set("mv:" + rec.blob, version);
    });
  }

  /** Writes all changed files of one plugin after all of them are downloaded, `manifest.json` last.
   *  Refuses an older version unless its index `rev` is newer than the last applied one. */
  private async applyBundle(id: string): Promise<void> {
    if (!this.o.settings().pluginRuns(id) || this.stopped) return;
    const recs = [...this.files.values()].filter((r) => !r.deleted && r.type === "blob" && r.blob && pluginFileOf(r.path)?.id === id);
    const man = recs.find((r) => pluginFileOf(r.path)!.file === "manifest.json");
    const todo = recs.filter((r) => this.blobState.get(r.file)?.blob !== r.blob && !this.blobPending.has(r.file));
    if (!man || !todo.length) return;
    const got = new Map<FileRec, Uint8Array>();
    for (const r of todo) {
      const bytes = await this.downloadBlob(r);
      if (!bytes) return;
      got.set(r, bytes);
    }
    let version: string;
    try {
      version = String(JSON.parse(dec.decode(got.get(man) ?? (await this.o.fs.readBinary(man.path)))).version);
    } catch {
      return;
    }
    const installed = await this.localManifestVersion(id);
    const lastRev = (await this.o.kv.get<number>("prev:" + id)) ?? 0;
    if (installed && cmpVersion(version, installed) < 0 && man.rev <= lastRev) {
      this.emit("error", { path: man.path, message: `refused ${id} ${version}: older than the installed ${installed}` });
      this.audit("error", { path: man.path, message: `refused ${id} ${version}: older than the installed ${installed}` });
      return;
    }
    for (const r of [...got.keys()].sort((a, b) => Number(a === man) - Number(b === man))) {
      await this.lock(r.file, () => this.writeBlobLocal(r, got.get(r)!));
    }
    await this.o.kv.set("prev:" + id, Math.max(lastRev, man.rev));
    const from = this.senders.get(man.file) ?? null;
    this.emit("plugin", { path: man.path, message: `${installed ? "updated" : "installed"} ${id} ${version}${from ? " from " + from : ""}` });
    this.o.plugins?.bundleWritten(id, { version, from, update: !!installed });
  }

  private async reconcileBlob(rec: FileRec): Promise<void> {
    const s = await this.o.fs.stat(rec.path);
    const bs = this.blobState.get(rec.file);
    if (!s) {
      if (bs) await this.localDeleted(rec);
      return;
    }
    const cached = this.stats.get(rec.file);
    if (bs && cached && cached.mtime === s.mtime && cached.size === s.size) return;
    const bytes = await this.o.fs.readBinary(rec.path);
    const plain = await sha256Hex(bytes);
    if (bs && bs.plain === plain) {
      this.setStat(rec.file, s);
      return;
    }
    const pf = pluginFileOf(rec.path);
    if (pf && !this.bundleUploading.has(pf.id)) {
      if (!bs && rec.blob && this.o.settings().pluginRuns(pf.id)) this.scheduleBundle(pf.id);
      return;
    }
    if (!bs && rec.blob && !pf) {
      const remote = await this.downloadBlob(rec);
      if (!remote) return;
      if ((await sha256Hex(remote)) === plain) {
        this.setBlobState(rec.file, { blob: rec.blob, plain });
        this.setStat(rec.file, s);
        return;
      }
      const alt = this.uniquePath(rec.path);
      this.emit("conflict", { path: alt, message: `renamed from ${rec.path}` });
      this.audit("conflict", { path: alt, doc: rec.file, message: `attachment differs from the synced file, renamed from ${rec.path}` });
      await this.renameLocal(rec.path, alt);
      this.debounceLocal(alt);
      await this.writeBlobLocal(rec, remote);
      return;
    }
    if (await this.uploadBlob(rec)) await this.putIndex(rec);
  }

  // ---------- editor ----------

  async attachEditor(path: string, view: EditorView, user: { name: string; color: string }, stillValid: () => boolean = () => true): Promise<(() => void) | null> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted || rec.type !== "note") return null;
    return this.lock(rec.file, async () => {
      if (!stillValid()) return null;
      const st = await this.load(rec.file);
      if (st.bound) st.bound.handle.destroy();
      await this.reconcileInner(rec.file);
      if (!stillValid()) return null;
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
      const handle = createNoteBinding(view, st.ydoc, awareness, () => this.markActivity(st), stillValid);
      st.bound = { handle };
      const origDestroy = handle.destroy;
      handle.destroy = () => {
        if (st.bound?.handle !== handle) return;
        origDestroy();
        st.bound = null;
        awareness.setLocalState(null);
        this.editorNewer.set(rec.file, this.lastHash.get(rec.file) ?? null);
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

  // ---------- compaction and history ----------

  private snapAt = new Map<string, number>();

  private setSnap(id: string, upto: number): void {
    this.snapUpto.set(id, upto);
    this.snapAt.set(id, Date.now());
    void this.o.kv.set("snap:" + id, upto);
  }

  private maybeCompact(st: DocState): void {
    const id = st.id;
    const cur = this.cursors.get(id);
    if (cur === undefined || this.broken.has(id) || !this.tr.connected || this.compacting.has(id) || this.pulling.has(id)) return;
    const since = cur - (this.snapUpto.get(id) ?? 0);
    const threshold = this.o.compactAfter ?? 200;
    const aged = since >= 10 && Date.now() - (this.snapAt.get(id) ?? 0) >= 10 * 60 * 1000;
    if (since < threshold && !aged) return;
    if (this.dirty.has(id)) return;
    this.compacting.add(id);
    void (async () => {
      try {
        const sealed = this.o.codec.seal("snapshot", id, Y.encodeStateAsUpdate(st.ydoc));
        const r = await this.tr.request({ t: "snapshot", doc: id, upto: cur, data: b64enc(sealed) });
        if (r.t === "ack") {
          this.setSnap(id, cur);
          this.emit("snapshot", { path: this.pathOf(id), size: sealed.length, seq: cur });
          this.audit("compact", { path: this.pathOf(id), doc: id, upto: cur });
        }
      } catch (e) {
        this.log("compaction failed", id, e);
        this.emit("error", { path: this.pathOf(id), message: "compaction failed: " + (e as Error).message });
        this.audit("error", { path: this.pathOf(id), doc: id, message: "compaction failed: " + (e as Error).message });
      } finally {
        this.compacting.delete(id);
      }
    })();
  }

  async compactNow(path: string): Promise<boolean> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted || !isDocType(rec.type)) return false;
    const st = await this.load(rec.file);
    const saved = this.o.compactAfter;
    this.o.compactAfter = 1;
    this.snapAt.set(rec.file, 0);
    this.maybeCompact(st);
    this.o.compactAfter = saved;
    while (this.compacting.has(rec.file)) await new Promise((r) => setTimeout(r, 10));
    return true;
  }

  async listVersions(path: string): Promise<VersionInfo[]> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted || !isDocType(rec.type)) return [];
    const r = await this.tr.request({ t: "versions", doc: rec.file });
    if (r.t !== "versions") throw new Error(r.message ?? "versions failed");
    return r.list;
  }

  async versionText(path: string, upto: number): Promise<string> {
    const rec = this.recByPath(path);
    if (!rec || !rec.format) throw new Error("unknown file");
    const r = await this.tr.request({ t: "get_snapshot", doc: rec.file, upto });
    if (r.t !== "snapshot_data") throw new Error(r.message ?? "snapshot fetch failed");
    const tmp = new Y.Doc();
    Y.applyUpdate(tmp, this.o.codec.open("snapshot", rec.file, b64dec(r.data)));
    const text = renderFile(tmp, rec.format, null);
    tmp.destroy();
    return text;
  }

  async restoreVersion(path: string, upto: number): Promise<void> {
    const rec = this.recByPath(path);
    if (!rec || !rec.format) throw new Error("unknown file");
    const text = await this.versionText(path, upto);
    await this.lock(rec.file, async () => {
      const st = await this.load(rec.file);
      applyFile(st.ydoc, rec.format!, text, "restore");
    });
    this.emit("restore", { path: rec.path, size: enc.encode(text).length, seq: upto });
    this.audit("restore", { path: rec.path, doc: rec.file, upto });
    if (!this.docs.get(rec.file)?.bound) await this.reconcile(rec.file);
  }
  /** Files that a device deleted, as the index has them. */
  listDeleted(): { file: string; path: string; type: FileType }[] {
    const out: { file: string; path: string; type: FileType }[] = [];
    for (const r of this.files.values()) if (r.deleted) out.push({ file: r.file, path: r.path, type: r.type });
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  private async blobVersionList(file: string): Promise<{ rev: number; blob: string; created: number; device: string | null; size: number }[]> {
    const r = await this.tr.request({ t: "blob_versions", file });
    if (r.t !== "blob_versions") throw new Error(r.message ?? "blob versions failed");
    return r.list.map((v: any) => {
      let device: string | null = null;
      try {
        const meta = JSON.parse(dec.decode(this.o.codec.open("meta", file, b64dec(v.meta))));
        if (typeof meta.dev === "string") device = meta.dev;
      } catch {
        device = null;
      }
      return { rev: v.rev, blob: v.blob, created: v.created, device, size: v.size };
    });
  }

  async listBlobVersions(path: string): Promise<{ rev: number; created: number; device: string | null; size: number }[]> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted || isDocType(rec.type)) return [];
    return (await this.blobVersionList(rec.file)).map(({ rev, created, device, size }) => ({ rev, created, device, size }));
  }

  private async fetchBlobVersion(file: string, hash: string): Promise<Uint8Array> {
    const sealed = await this.api.getBlob(hash);
    if ((await sha256Hex(sealed)) !== hash) throw new Error("blob hash mismatch");
    return this.o.codec.open("blob", file, sealed);
  }

  /** Brings a deleted file back. Returns the path it has now. */
  async restoreDeleted(file: string): Promise<string> {
    const rec = this.files.get(file);
    if (!rec || !rec.deleted) throw new Error("file is not deleted");
    let bytes: Uint8Array | null = null;
    let blob: string | null = null;
    if (isDocType(rec.type)) {
      this.setCursor(file, 0);
      if (!(await this.pull(file))) throw new Error("cannot load the file from the server");
    } else {
      const newest = (await this.blobVersionList(file))[0];
      if (!newest) throw new Error("the server has no copy of this file any more");
      bytes = await this.fetchBlobVersion(file, newest.blob);
      blob = newest.blob;
    }
    await this.lock(file, async () => {
      const cur = this.files.get(file)!;
      if (!cur.deleted) return;
      if (this.byPathKey.has(this.o.codec.pathKey(cur.path))) {
        cur.path = this.uniquePath(cur.path);
        cur.pathKey = this.o.codec.pathKey(cur.path);
      }
      cur.deleted = false;
      cur.format = classify(cur.path, this.o.settings())?.format ?? null;
      this.byPathKey.set(cur.pathKey, cur.file);
      if (bytes) {
        cur.blob = blob;
        await this.writeBlobLocal(cur, bytes);
      }
      await this.putIndex(cur);
    });
    const cur = this.files.get(file)!;
    this.emit("restore", { path: cur.path, message: "restored deleted file" });
    this.audit("restore", { path: cur.path, doc: file, message: "restored deleted file" });
    if (isDocType(cur.type)) await this.reconcile(file);
    return cur.path;
  }

  async restoreBlobVersion(path: string, rev: number): Promise<void> {
    const rec = this.recByPath(path);
    if (!rec || rec.deleted || isDocType(rec.type)) throw new Error("unknown file");
    const v = (await this.blobVersionList(rec.file)).find((x) => x.rev === rev);
    if (!v) throw new Error("version is gone");
    const bytes = await this.fetchBlobVersion(rec.file, v.blob);
    await this.lock(rec.file, async () => {
      rec.blob = v.blob;
      await this.writeBlobLocal(rec, bytes);
      if (await this.uploadBlob(rec)) await this.putIndex(rec);
    });
    this.emit("restore", { path: rec.path, size: bytes.length });
    this.audit("restore", { path: rec.path, doc: rec.file, message: `restored version ${rev}` });
  }
}

function hexToBytes(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(u: Uint8Array): string {
  return Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares dotted versions part by part, numbers as numbers. */
export function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0";
    const y = pb[i] ?? "0";
    const d = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);
    if (d) return Math.sign(d);
  }
  return 0;
}
