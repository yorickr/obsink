import * as YDoc from "yjs";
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
  log?: (...first: unknown[]) => void;
}

interface DocState {
  id: string;
  ydoc: YDoc.Doc;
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

const EMPTY_SV = YDoc.encodeStateVector(new YDoc.Doc());
const dec = new TextDecoder();
const enc = new TextEncoder();

function isDocType(fileType: FileType): boolean {
  return fileType !== "blob";
}

function svMerge(base: Uint8Array, other: Uint8Array): Uint8Array {
  const merged = YDoc.decodeStateVector(base);

  for (const [client, clock] of YDoc.decodeStateVector(other)) if ((merged.get(client) ?? 0) < clock) merged.set(client, clock);

  return encodeSv(merged);
}

function encodeSv(vector: Map<number, number>): Uint8Array {
  const parts: number[] = [];
  const writeVarUint = (value: number) => {
    while (value > 127) {
      parts.push(128 | (value & 127));
      value = Math.floor(value / 128);
    }

    parts.push(value);
  };

  writeVarUint(vector.size);

  for (const [client, clock] of vector) {
    writeVarUint(client);
    writeVarUint(clock);
  }

  return new Uint8Array(parts);
}

type ScanFresh = { path: string; type: FileType; format: Format | null };

function adoptsWithoutCompare(cur: FileRec): boolean {
  return cur.type === "data" || cur.type === "config" || (cur.type === "blob" && cur.rev === 0);
}

export class SyncEngine {
  // eslint-disable-next-line id-length
  private o: EngineOptions;
  private api: Api;
  private transport: Transport;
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
    // eslint-disable-next-line id-length
    this.o = opts;
    this.api = new Api(opts.http, opts.baseUrl, opts.auth);
    const url = opts.baseUrl.replace(/\/+$/, "").replace(/^http/, "ws") + "/ws";

    this.transport = new Transport({
      url,
      auth: opts.auth,
      onLoginRequired: () => this.setStatus("error", "log in again"),
      WebSocketCtor: opts.WebSocketCtor,
      onMessage: (msg) => {
        if (msg.t === "ready" && typeof msg.rev === "number") {
          this.readyRev = msg.rev;
          this.readyEpoch = typeof msg.epoch === "string" ? msg.epoch : null;
        }

        this.enqueue(msg);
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
    return this.transport.connected;
  }

  private log(...first: unknown[]): void {
    this.o.log?.(...first);
  }

  private setStatus(str: Status, detail?: string): void {
    if (str === this.status && !detail) return;

    this.status = str;
    this.o.onStatus?.(str, detail);
  }

  private begin(id?: string): void {
    this.busy++;

    if (id) this.working.set(id, (this.working.get(id) ?? 0) + 1);

    this.setStatus("syncing");
  }

  private end(id?: string): void {
    this.busy = Math.max(0, this.busy - 1);

    if (id) {
      const num = (this.working.get(id) ?? 0) - 1;

      if (num > 0) this.working.set(id, num);
      else this.working.delete(id);
    }

    if (this.busy === 0 && this.transport.connected) {
      this.lastSync = Date.now();
      this.setStatus("connected");
    }
  }

  private emit(activityKind: ActivityKind, obj: { path?: string; size?: number; seq?: number; message?: string; pending?: boolean; oldCopy?: boolean } = {}): void {
    const err: ActivityEvent = { time: Date.now(), kind: activityKind, ...obj };

    this.events.push(err);

    if (this.events.length > ACTIVITY_LIMIT) this.events.splice(0, this.events.length - ACTIVITY_LIMIT);

    if (activityKind === "error") this.lastError = { time: err.time, message: obj.message ?? "" };

    this.o.onActivity?.(err);
  }

  /** Queues an encrypted event for the shared audit log. A failure never blocks sync. */
  private audit(auditKind: AuditKind, auditFields: AuditFields): void {
    this.auditQueue.push({ kind: auditKind, payload: sealAudit(this.o.codec, auditFields, this.o.appVersion) });

    if (this.auditQueue.length > AUDIT_QUEUE_LIMIT) this.auditQueue.splice(0, this.auditQueue.length - AUDIT_QUEUE_LIMIT);

    void this.flushAudit();
  }

  private async flushAudit(): Promise<void> {
    if (this.auditFlushing) return;

    this.auditFlushing = true;

    try {
      while (this.auditQueue.length && this.transport.connected) {
        const auditQueue = this.auditQueue[0];

        await this.transport.request({ "t": "audit_put", kind: auditQueue.kind, payload: auditQueue.payload });
        this.auditQueue.shift();
      }
    } catch {
    } finally {
      this.auditFlushing = false;
    }
  }

  /** Reads the newest rows of the shared audit log from the server and decrypts them. */
  async auditLog(limit = 500): Promise<AuditEntry[]> {
    const res = await this.transport.request({ "t": "audit_pull", after: 0, limit });

    if (res.t !== "audit") throw new Error(res.message ?? "audit pull failed");

    return openAudit(this.o.codec, res.rows, res.devices).reverse();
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

    for (const rec of this.files.values()) if (!rec.deleted) known++;

    return { status: this.status, working: this.working.size, unsynced: unsynced.size, known, lastSync: this.lastSync, lastError: this.lastError };
  }

  private fileState(rec: FileRec): FileState {
    const id = rec.file;

    if (this.dirty.has(id) || this.pendingIdx.has(id) || this.blobPending.has(id) || rec.rev === 0) return "unpushed edits";

    if (isDocType(rec.type) && !this.docs.has(id)) return "not loaded";

    return "synced";
  }

  private async versionsOf(path: string, rec: FileRec): Promise<{ versions: VersionInfo[]; versionsError: string | null }> {
    if (!isDocType(rec.type)) return { versions: [], versionsError: null };

    try {
      return { versions: await this.listVersions(path), versionsError: null };
    } catch (err) {
      return { versions: [], versionsError: (err as Error).message };
    }
  }

  async fileInfo(path: string): Promise<FileInfo | null> {
    const rec = this.recByPath(path);

    if (!rec || rec.deleted) return null;

    const id = rec.file;
    const fileState = this.fileState(rec);
    const { versions, versionsError } = await this.versionsOf(path, rec);

    const events = this.activity()
      .filter((err) => err.path === rec.path)
      .slice(0, FILE_EVENTS);

    return { path: rec.path, type: rec.type, state: fileState, cursor: this.cursors.get(id) ?? null, snapshot: this.snapUpto.get(id) ?? null, versions, versionsError, events };
  }

  async currentText(path: string): Promise<string> {
    const rec = this.recByPath(path);

    if (!rec || !rec.format || rec.deleted) throw new Error("unknown file");

    const state = await this.load(rec.file);

    return renderFile(state.ydoc, rec.format, null);
  }

  /** Reads the saved state of the engine from the local store. */
  private async loadState(kvStore: KV): Promise<void> {
    for (const [, res] of await kvStore.entries<FileRec>("index:")) {
      this.files.set(res.file, res);

      if (!res.deleted) this.byPathKey.set(res.pathKey, res.file);
    }

    for (const [key, val] of await kvStore.entries<number>("cur:")) this.cursors.set(key.slice(4), val);

    for (const [key, val] of await kvStore.entries<string>("lh:")) this.lastHash.set(key.slice(3), val);

    for (const [key, val] of await kvStore.entries<{ mtime: number; size: number }>("st:")) this.stats.set(key.slice(3), val);

    for (const [key, val] of await kvStore.entries<number>("sn:")) this.seen.set(key.slice(3), val);

    for (const [key, val] of await kvStore.entries<number>("pidx:")) {
      this.pendingIdx.add(key.slice(5));
      this.pendingIdxVer.set(key.slice(5), val);
    }

    await this.loadPending(kvStore);
    await this.loadMeta(kvStore);
  }

  private async loadPending(kvStore: KV): Promise<void> {
    for (const [key] of await kvStore.entries("dirty:")) this.dirty.add(key.slice(6));

    for (const [, conflict] of await kvStore.entries<PendingConflict>("conflict:")) this.conflicts.set(conflict.file, conflict);

    for (const [key, val] of await kvStore.entries<{ blob: string; plain: string }>("bs:")) this.blobState.set(key.slice(3), val);

    for (const [key] of await kvStore.entries("bup:")) this.blobPending.add(key.slice(4));

    for (const [key, upto] of await kvStore.entries<number>("snap:")) this.snapUpto.set(key.slice(5), upto);
  }

  private async loadMeta(kvStore: KV): Promise<void> {
    this.indexRev = (await kvStore.get<number>("meta:indexRev")) ?? 0;
    this.enrolledAt = await kvStore.get<number>("meta:enrolledAt");

    if (this.enrolledAt === undefined && this.indexRev === 0) {
      this.enrolledAt = Date.now();
      await kvStore.set("meta:enrolledAt", this.enrolledAt);
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.loadState(this.o.kv);

    this.shared = (await this.readIds(SHARED_PLUGINS)) ?? new Set();
    this.enabled = (await this.readIds(ENABLED_PLUGINS)) ?? new Set();

    if (this.indexRev > 0) this.ready = true;

    this.evictTimer = setInterval(() => void this.evictIdle(), 5000);
    this.transport.start();

    if (this.ready) void this.scan().catch((err) => this.log("scan failed", err));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.epoch++;
    this.transport.stop();

    if (this.evictTimer) clearInterval(this.evictTimer);

    for (const timeout of this.timers.values()) clearTimeout(timeout);

    this.timers.clear();
    this.dlFails.clear();
    await this.inbox.catch(() => {});

    for (const state of [...this.docs.values()]) {
      state.bound?.handle.destroy();
      await this.unload(state);
    }
  }

  reconnectNow(): void {
    this.transport.reconnectNow();
  }

  pause(): void {
    this.transport.stop();
  }

  resume(): void {
    if (!this.stopped) this.transport.start();
  }

  private onClose(authFailed: boolean): void {
    this.epoch++;
    this.indexWaiter?.(false);
    this.indexWaiter = null;

    for (const [, ws] of this.pullWaiters) for (const resolve of ws) resolve(false);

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

  private lock<T>(id: string, func: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(func, func);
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

  private setCursor(id: string, num: number): void {
    this.cursors.set(id, num);
    const state = this.docs.get(id);
    const prev = this.cursorWrites.get(id) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (state?.persistence) await this.awaitStored(state);

      if (this.cursors.get(id) !== num) return;

      await this.o.kv.set("cur:" + id, num);
    });
    const tail = next.catch(() => {});

    this.cursorWrites.set(id, tail);
    void tail.then(() => {
      if (this.cursorWrites.get(id) === tail) this.cursorWrites.delete(id);
    });
  }

  /** Resolves after every earlier write of the doc to its y-indexeddb database is complete. */
  private awaitStored(state: DocState): Promise<void> {
    return new Promise((resolve) => {
      try {
        const txn = state.persistence!.db!.transaction("updates", "readwrite");

        txn.oncomplete = () => resolve();
        txn.onerror = () => resolve();
        txn.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  private setLastHash(id: string, hash: string | undefined): void {
    if (hash === undefined) {
      this.lastHash.delete(id);
      void this.o.kv.del("lh:" + id);
    } else {
      this.lastHash.set(id, hash);
      void this.o.kv.set("lh:" + id, hash);
    }
  }

  private setStat(id: string, str: { mtime: number; size: number } | null): void {
    if (str) {
      this.stats.set(id, str);
      this.seen.set(id, str.mtime);
      void this.o.kv.set("st:" + id, str);
      void this.o.kv.set("sn:" + id, str.mtime);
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
    const existing = this.docs.get(id);

    if (existing) {
      existing.last = Date.now();

      return existing.ready.then(() => existing);
    }

    const ydoc = new YDoc.Doc();
    const state: DocState = { id, ydoc, persistence: null, ready: Promise.resolve(), last: Date.now(), bound: null, acked: EMPTY_SV, awareness: null, ver: 0, pushingDiff: false };

    this.docs.set(id, state);
    state.ready = (async () => {
      const persistence = new IndexeddbPersistence(`${this.o.vaultId}:doc:${id}`, ydoc);

      await persistence.whenSynced;
      state.persistence = persistence;
      state.acked = (await this.o.kv.get<Uint8Array>("sv:" + id)) ?? EMPTY_SV;

      if (ydoc.store.clients.size === 0 && (this.cursors.get(id) ?? 0) > 0) {
        this.setCursor(id, 0);
        state.acked = EMPTY_SV;
      }

      ydoc.on("update", (bytes: Uint8Array, origin: unknown) => this.onDocUpdate(state, bytes, origin));
    })();

    return state.ready.then(() => state);
  }

  private async unload(state: DocState): Promise<void> {
    this.docs.delete(state.id);
    state.awareness?.destroy();
    await state.persistence?.destroy();
    state.ydoc.destroy();
  }

  private async evictIdle(): Promise<void> {
    const limit = this.o.evictMs ?? 30000;

    for (const state of [...this.docs.values()]) {
      if (state.bound || Date.now() - state.last < limit || this.locks.has(state.id) || this.timers.has("r:" + state.id)) continue;

      if (this.dirtyUnpushed(state)) continue;

      await this.unload(state);
    }
  }

  private dirtyUnpushed(state: DocState): boolean {
    const rec = this.files.get(state.id);

    return !!rec && rec.rev === 0;
  }

  private canPush(id: string): boolean {
    const rec = this.files.get(id);

    return this.transport.connected && !!rec && rec.rev > 0 && !this.pendingIdx.has(id);
  }

  private onDocUpdate(state: DocState, bytes: Uint8Array, origin: unknown): void {
    if (origin === REMOTE) {
      state.acked = svMerge(state.acked, YDoc.encodeStateVectorFromUpdate(bytes));
      void this.o.kv.set("sv:" + state.id, state.acked);

      return;
    }

    if (!LOCAL_ORIGINS.has(origin)) return;

    state.ver++;
    this.dirty.add(state.id);
    void this.o.kv.set("dirty:" + state.id, true);

    if (this.canPush(state.id)) void this.sendPush(state, bytes);
  }

  private async sendPush(state: DocState, bytes: Uint8Array): Promise<void> {
    const covered = YDoc.encodeStateVectorFromUpdate(bytes);
    const ver = state.ver;

    this.log("push", this.files.get(state.id)?.path, bytes.length);
    const data = b64enc(this.o.codec.seal("update", state.id, bytes));

    this.begin(state.id);

    try {
      const res = await this.transport.request({ "t": "push", doc: state.id, data });

      if (res.t !== "ack") throw new Error(res.message ?? "push failed");

      state.acked = svMerge(state.acked, covered);
      void this.o.kv.set("sv:" + state.id, state.acked);

      if (state.ver === ver) {
        this.dirty.delete(state.id);
        void this.o.kv.del("dirty:" + state.id);
      }

      this.emit("push", { path: this.pathOf(state.id), size: bytes.length, seq: res.seq });
      this.noteSeq(state.id, res.seq);
    } catch (err) {
      this.emit("error", { path: this.pathOf(state.id), message: (err as Error).message });
      this.audit("error", { path: this.pathOf(state.id), doc: state.id, message: (err as Error).message });
    } finally {
      this.end(state.id);
    }
  }

  private async pushDiff(state: DocState): Promise<void> {
    if (!this.canPush(state.id) || !this.dirty.has(state.id) || state.pushingDiff) return;

    state.pushingDiff = true;

    try {
      await this.sendPush(state, YDoc.encodeStateAsUpdate(state.ydoc, state.acked));
    } finally {
      state.pushingDiff = false;
    }
  }

  private noteSeq(id: string, seq: number): void {
    if (seq === (this.cursors.get(id) ?? 0) + 1) this.setCursor(id, seq);

    const state = this.docs.get(id);

    if (state) this.maybeCompact(state);
  }

  // ---------- inbound messages ----------

  private enqueue(msg: any): void {
    this.inbox = this.inbox.then(() => this.handle(msg)).catch((err) => this.log("handle error", err));
  }

  private async bumpIndexRev(rev: number): Promise<void> {
    this.indexRev = Math.max(this.indexRev, rev);
    await this.o.kv.set("meta:indexRev", this.indexRev);
  }

  private async onIndex(msg: { entries: any[]; rev: number }): Promise<void> {
    if (!(await this.allowRemoteDeletes(msg.entries))) return;

    for (const entry of msg.entries) await this.applyEntry(entry);

    await this.bumpIndexRev(msg.rev);
    this.indexWaiter?.(true);
    this.indexWaiter = null;
  }

  private async handle(msg: any): Promise<void> {
    switch (msg.t) {
      case "index":
        await this.onIndex(msg);
        break;
      case "index_entry":
        await this.applyEntry(msg.entry);
        await this.bumpIndexRev(msg.entry.rev);
        break;
      case "update":
      case "snapshot":
        await this.applyRemote(msg);
        break;
      case "synced":
        await this.onSynced(msg.doc, msg.seq);
        break;
      case "awareness":
        await this.onAwareness(msg);
        break;
      case "error":
        this.log("server error", msg.message);
        this.emit("error", { message: msg.message });
        break;
    }
  }

  private advanceCursor(match: { t: string; doc: string; seq?: number; upto?: number }): void {
    const cur = this.cursors.get(match.doc) ?? 0;

    if (match.t === "snapshot") {
      this.setCursor(match.doc, match.upto!);
      this.setSnap(match.doc, match.upto!);
    } else if (match.seq === cur + 1) {
      this.setCursor(match.doc, match.seq!);
    } else if (match.seq! > cur + 1 && !this.pulling.has(match.doc)) {
      void this.pull(match.doc).catch(() => {});
    }
  }

  private async applyRemote(match: { t: string; doc: string; seq?: number; upto?: number; data: string }): Promise<void> {
    const rec = this.files.get(match.doc);

    if (!rec) return;

    const state = await this.load(match.doc);
    const kind = match.t === "snapshot" ? "snapshot" : "update";
    let bytes: Uint8Array;

    try {
      bytes = this.o.codec.open(kind, match.doc, b64dec(match.data));
      YDoc.applyUpdate(state.ydoc, bytes, REMOTE);
    } catch (err) {
      this.log("cannot apply", match.doc, err);
      this.broken.add(match.doc);
      this.emit("error", { path: rec.path, message: `cannot apply ${match.t}: ${(err as Error).message}` });

      return;
    }

    if (match.t === "snapshot") this.broken.delete(match.doc);

    this.log("remote", rec.path, match.t, match.seq ?? match.upto);
    this.emit("pull", { path: rec.path, size: bytes.length, seq: match.seq ?? match.upto, message: match.t === "snapshot" ? "snapshot" : undefined });
    this.pullDirty.add(match.doc);
    this.advanceCursor(match);

    if (!this.pulling.has(match.doc)) this.scheduleReconcile(match.doc);

    this.maybeCompact(state);

    if (this.undecided.has(match.doc)) this.retryCollision(match.doc);
  }

  private async moveCursorToSynced(doc: string, seq: number): Promise<void> {
    const cur = this.cursors.get(doc);

    if (this.broken.has(doc)) return;

    this.setCursor(doc, seq);

    if (cur === undefined || seq >= cur) return;

    const state = await this.load(doc);

    state.acked = EMPTY_SV;
    this.dirty.add(doc);
  }

  private async reconcileAfterSync(doc: string, seq: number, was: boolean): Promise<void> {
    const rec = this.files.get(doc);

    if (!rec || rec.deleted) return;

    if (seq === 0 && !this.lastHash.has(doc)) {
      const timeout = setTimeout(() => void this.reconcile(doc).catch(() => {}), 1500);

      (timeout as any).unref?.();
    } else if (was || !this.lastHash.has(doc)) {
      await this.reconcile(doc);
    }
  }

  private async onSynced(doc: string, seq: number): Promise<void> {
    await this.moveCursorToSynced(doc, seq);
    this.pulling.delete(doc);
    const was = this.pullDirty.delete(doc);

    await this.reconcileAfterSync(doc, seq, was);

    const ws = this.pullWaiters.get(doc);

    this.pullWaiters.delete(doc);
    ws?.forEach((resolve) => resolve(true));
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
        ws?.forEach((resolve) => resolve(false));
      };

      this.load(id).then(
        () => {
          if (!this.pulling.has(id)) return;

          if (!this.transport.send({ "t": "pull", doc: id, after: this.cursors.get(id) ?? 0 })) fail();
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
        const state = await this.load(rec.file);

        state.acked = EMPTY_SV;
        await this.o.kv.set("sv:" + rec.file, EMPTY_SV);
        this.dirty.add(rec.file);
        await this.o.kv.set("dirty:" + rec.file, true);
      }
      await this.markIndexPending(rec);
    }
  }

  /** Checks the server epoch and asks for the index. Returns false when the server did not answer. */
  private async pullIndex(): Promise<boolean> {
    let epochChanged = false;

    if (this.readyEpoch !== null) {
      const stored = await this.o.kv.get<string>("meta:epoch");

      epochChanged = stored !== undefined && stored !== this.readyEpoch;
    }

    if (epochChanged || (this.readyRev !== null && this.readyRev < this.indexRev)) await this.resetIndexRev();

    if (this.readyEpoch !== null) await this.o.kv.set("meta:epoch", this.readyEpoch);

    return new Promise<boolean>((resolve) => {
      this.indexWaiter = resolve;

      if (!this.transport.send({ "t": "index_pull", after: this.indexRev })) resolve(false);
    });
  }

  private auditUnpushed(): void {
    const unpushed = new Set([...this.dirty, ...this.pendingIdx, ...this.blobPending]).size;

    if (unpushed > 0) this.audit("resync", { message: `${unpushed} unpushed files after reconnect` });
  }

  /** Sends what this device changed while it was offline. Returns false when the connection ended. */
  private async pushLocal(alive: () => boolean): Promise<boolean> {
    await this.sendPendingIndex();

    if (!alive()) return false;

    await this.flushBlobUploads();
    await this.scan();

    if (!alive()) return false;

    for (const id of [...this.dirty]) {
      const rec = this.files.get(id);

      if (!rec || rec.deleted) continue;

      await this.pushDiff(await this.load(id));
    }

    return alive();
  }

  private async resync(): Promise<void> {
    const epoch = ++this.epoch;
    const alive = () => epoch === this.epoch && !this.stopped;

    this.begin();

    try {
      if (!(await this.pullIndex()) || !alive()) return;

      this.ready = true;

      await this.queueUnknownFiles();

      if (!alive()) return;

      this.auditUnpushed();

      if (!(await this.pushLocal(alive))) return;

      await this.pullAll(alive);

      if (!alive()) return;

      await this.downloadMissingBlobs(alive);

      if (alive()) await this.ensureSharedPlugins();

      if (alive()) this.o.plugins?.caughtUp();
    } catch (err) {
      this.log("resync failed", err);
      this.emit("error", { message: "resync failed: " + (err as Error).message });
      this.audit("error", { message: "resync failed: " + (err as Error).message });
    } finally {
      this.end();
    }
  }

  private async pullAll(alive: () => boolean): Promise<void> {
    const recs = [...this.files.values()].filter((rec) => !rec.deleted && isDocType(rec.type));

    recs.sort((rec, second) => Number(this.docs.has(second.file)) - Number(this.docs.has(rec.file)));
    const batch = 24;

    for (let i = 0; i < recs.length && alive(); i += batch) {
      await Promise.all(recs.slice(i, i + batch).map((rec) => this.pull(rec.file)));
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

    if (this.transport.connected) void this.sendIndexPut(rec, ver);
  }

  private async sendIndexPut(rec: FileRec, ver: number): Promise<void> {
    this.begin(rec.file);

    try {
      const res = await this.transport.request({
        "t": "index_put",
        entry: { file: rec.file, type: rec.type, path_key: rec.pathKey, meta: this.metaFor(rec), blob: rec.blob, deleted: rec.deleted },
      });

      if (res.t === "reject") {
        await this.onConflict(rec, res.file);

        return;
      }

      if (res.t !== "ack") throw new Error(res.message ?? "index put failed");

      await this.onIndexAck(rec, ver, res.rev);
    } catch (err) {
      this.log("index put failed", err);
      this.emit("error", { path: rec.path, message: "index put failed: " + (err as Error).message });
      this.audit("error", { path: rec.path, doc: rec.file, message: "index put failed: " + (err as Error).message });
    } finally {
      this.end(rec.file);
    }
  }

  private async onIndexAck(rec: FileRec, ver: number, ackRev: number): Promise<void> {
    const cur = this.files.get(rec.file);

    if (cur) {
      cur.rev = Math.max(cur.rev, ackRev);
      await this.persistRec(cur);
    }

    this.indexRev = Math.max(this.indexRev, ackRev);
    await this.o.kv.set("meta:indexRev", this.indexRev);
    const prefix = pluginFileOf(rec.path);

    if (prefix?.file === "manifest.json" && !rec.deleted) await this.o.kv.set("prev:" + prefix.id, ackRev);

    if (this.pendingIdxVer.get(rec.file) === ver) await this.clearPendingIndex(rec.file, ackRev);

    if (cur && !cur.deleted && isDocType(cur.type)) await this.pushDiff(await this.load(cur.file));
  }

  private async clearPendingIndex(file: string, ackRev: number): Promise<void> {
    this.pendingIdx.delete(file);
    this.pendingIdxVer.delete(file);
    await this.o.kv.del("pidx:" + file);
    const deferred = this.deferredEntries.get(file);

    this.deferredEntries.delete(file);

    if (deferred && deferred.rev > ackRev) this.inbox = this.inbox.then(() => this.applyEntry(deferred)).catch((err) => this.log("handle error", err));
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

  private collisionSettled(cur: FileRec, otherId: string): boolean {
    return cur.deleted || this.files.get(cur.file) !== cur || this.conflicts.get(cur.file)?.other === otherId;
  }

  private async loseCollision(cur: FileRec, otherId: string): Promise<void> {
    if (this.collisionSettled(cur, otherId)) return;

    if (adoptsWithoutCompare(cur)) {
      this.collisionHold.delete(otherId);
      await this.adopt(cur, otherId);

      return;
    }

    this.collisionHold.add(otherId);
    let held = false;

    try {
      const verdict = await this.collisionVerdict(cur, otherId);

      if (verdict === "adopt") {
        this.collisionHold.delete(otherId);
        await this.adopt(cur, otherId);

        return;
      }

      if (verdict === "hold") {
        held = true;

        return;
      }

      await this.keepBoth(cur, otherId);
    } finally {
      if (!held) {
        this.collisionHold.delete(otherId);
        this.collisionSince.delete(cur.file);
        this.undecided.delete(otherId);
      }
    }

    await this.pullOther(otherId);
  }

  private async collisionVerdict(cur: FileRec, otherId: string): Promise<"adopt" | "hold" | "split"> {
    if (cur.type !== "note" && cur.type !== "canvas") return "split";

    const same = await this.sameContent(cur, otherId);

    if (same === "equal") return "adopt";

    if (same !== "undecided") return "split";

    return this.waitForDecision(cur, otherId);
  }

  /** Waits for the other file to finish loading. After the wait, both files stay. */
  private waitForDecision(cur: FileRec, otherId: string): "hold" | "split" {
    const wait = this.o.collisionWaitMs ?? 30000;
    let since = this.collisionSince.get(cur.file);

    if (since === undefined) {
      since = Date.now();
      this.collisionSince.set(cur.file, since);
      const timeout = setTimeout(() => this.retryCollision(otherId), wait + 50);

      (timeout as any).unref?.();
    }

    if (Date.now() - since >= wait) return "split";

    this.undecided.set(otherId, cur.file);

    return "hold";
  }

  private async keepBoth(cur: FileRec, otherId: string): Promise<void> {
    const origPath = cur.path;
    const newPath = this.uniquePath(cur.path);
    const message = `same path as another file, renamed from ${cur.path}`;

    this.emit("conflict", { path: newPath, message, pending: cur.type !== "blob" });
    this.audit("conflict", { path: newPath, doc: cur.file, other: otherId, message });
    await this.moveRec(cur, newPath);

    if (cur.type !== "blob") await this.addConflict({ file: cur.file, other: otherId, origPath, kind: "text" });
  }

  private async pullOther(otherId: string): Promise<void> {
    const rec = this.files.get(otherId);

    if (!rec || rec.deleted) return;

    if (!isDocType(rec.type)) return this.onRemoteBlob(rec);

    void this.pull(otherId);
    this.scheduleReconcile(otherId);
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

    void this.lock(mineId, () => this.loseCollision(mine, otherId)).catch((err) => this.log("collision failed", err));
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
    const rec = this.files.get(otherId);

    if (!rec || rec.deleted || rec.type !== cur.type || !this.transport.connected) return "different";

    const disk = (await this.o.fs.stat(cur.path)) ? await this.o.fs.read(cur.path) : null;

    if (disk === null) return "different";

    return this.compareRemote(rec, disk);
  }

  private async compareRemote(rec: FileRec, disk: string): Promise<"equal" | "different" | "undecided"> {
    const fmt = rec.format ?? "text";

    await this.pull(rec.file);
    const state = await this.load(rec.file);
    const rendered = renderFile(state.ydoc, fmt, null);

    if ((this.cursors.get(rec.file) ?? 0) === 0 && rendered.trim() === "" && disk.trim() !== "") return "undecided";

    return contentEqual(fmt, rendered, disk) ? "equal" : "different";
  }

  /** Makes the index entry of `id` known, from the server if needed. */
  private async learn(id: string): Promise<void> {
    if (this.files.has(id)) return;

    await new Promise<void>((resolve) => {
      this.indexWaiter = () => resolve();

      if (!this.transport.send({ "t": "index_pull", after: Math.max(0, this.indexRev - 1) })) resolve();
    });
  }

  private async addConflict(conflict: PendingConflict): Promise<void> {
    this.conflicts.set(conflict.file, conflict);
    await this.o.kv.set("conflict:" + conflict.file, conflict);
  }

  private async clearConflictsOf(id: string): Promise<void> {
    for (const conflict of [...this.conflicts.values()]) {
      if (conflict.file !== id && conflict.other !== id) continue;

      this.conflicts.delete(conflict.file);
      await this.o.kv.del("conflict:" + conflict.file);
    }
  }

  /** The unresolved path conflicts whose conflict copy still exists. */
  pendingConflicts(): (PendingConflict & { path: string })[] {
    const out: (PendingConflict & { path: string })[] = [];

    for (const conflict of this.conflicts.values()) {
      const mine = this.files.get(conflict.file);

      if (mine && !mine.deleted) out.push({ ...conflict, path: mine.path });
    }

    return out;
  }

  /** The text of the conflict copy and of the file at the original path. */
  async conflictTexts(file: string): Promise<{ mine: string; theirs: string }> {
    const conflict = this.conflicts.get(file);
    const mine = this.files.get(file);
    const theirs = conflict && this.files.get(conflict.other);

    if (!conflict || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error("conflict is gone");

    if (conflict.kind === "blob") throw new Error("not a text conflict");

    return { mine: await this.currentText(mine.path), theirs: await this.currentText(theirs.path) };
  }

  private liveSides(file: string): { mine: FileRec; theirs: FileRec } {
    const conflict = this.conflicts.get(file);
    const mine = this.files.get(file);
    const theirs = conflict && this.files.get(conflict.other);

    if (!conflict || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error("conflict is gone");

    return { mine, theirs };
  }

  /** Device, time and size of the two sides of a conflict. The device of the remote side is not known. */
  async conflictInfo(file: string): Promise<{ mine: { device: string; mtime: number; size: number }; theirs: { device: string | null; size: number } }> {
    const { mine, theirs } = this.liveSides(file);
    const stat = await this.o.fs.stat(mine.path);
    const stamp = await this.o.fs.stat(theirs.path);

    return {
      mine: { device: this.o.deviceName, mtime: stat?.mtime ?? 0, size: stat?.size ?? 0 },
      theirs: { device: null, size: stamp?.size ?? 0 },
    };
  }

  private async dropLocal(rec: FileRec): Promise<void> {
    await this.lock(rec.file, async () => {
      await this.removeLocal(rec);
      await this.localDeleted(rec);
    });
  }

  /** Keeps my copy of a blob conflict: its bytes replace the other file. */
  private async keepMineBlob(mine: FileRec | undefined, theirs: FileRec | undefined): Promise<void> {
    if (!theirs || theirs.deleted || !mine || mine.deleted || !(await this.o.fs.stat(mine.path))) return;

    const bytes = await this.o.fs.readBinary(mine.path);

    await this.dropLocal(mine);
    await this.lock(theirs.file, async () => {
      await this.o.fs.writeBinary(theirs.path, bytes);

      if (await this.uploadBlob(theirs)) await this.putIndex(theirs);
    });
  }

  private async keepMineText(mine: FileRec | undefined, theirs: FileRec | undefined, origPath: string): Promise<void> {
    if (theirs && !theirs.deleted) await this.dropLocal(theirs);

    if (mine && !mine.deleted) await this.lock(mine.file, () => this.moveRec(mine, origPath));
  }

  async resolveConflict(file: string, choice: ConflictChoice): Promise<void> {
    const conflict = this.conflicts.get(file);

    if (!conflict) throw new Error("conflict is gone");

    const mine = this.files.get(file);
    const theirs = this.files.get(conflict.other);

    if (choice === "theirs" && mine && !mine.deleted) await this.dropLocal(mine);

    if (choice === "mine" && conflict.kind === "blob") await this.keepMineBlob(mine, theirs);
    else if (choice === "mine") await this.keepMineText(mine, theirs, conflict.origPath);

    this.conflicts.delete(file);
    await this.o.kv.del("conflict:" + file);
  }

  private uniquePath(path: string): string {
    const dir = dirOf(path);
    const base = baseOf(path);
    const ext = extOf(base);
    const stem = ext ? base.slice(0, -(ext.length + 1)) : base;

    for (let num = 1; ; num++) {
      const cand = `${dir ? dir + "/" : ""}${stem} (conflict ${this.o.deviceName}${num > 1 ? " " + num : ""})${ext ? "." + ext : ""}`;

      if (!this.byPathKey.has(this.o.codec.pathKey(cand))) return cand;
    }
  }

  /** Removes a file that never reached the server from every local table. */
  private async forgetUnsynced(mine: FileRec): Promise<void> {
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

  private async adopt(mine: FileRec, otherId: string): Promise<void> {
    this.emit("conflict", { path: mine.path, message: "adopted the remote file" });
    this.audit("conflict", { path: mine.path, doc: mine.file, other: otherId, message: "adopted the remote file" });

    if (mine.rev > 0) {
      await this.tombstone(mine);
    } else {
      await this.forgetUnsynced(mine);
    }

    const state = this.docs.get(mine.file);

    if (state) await this.unload(state);

    await this.learn(otherId);
    const rec = this.files.get(otherId);

    if (!rec) return;

    const merge = mine.type === "data" || mine.type === "config";

    if (merge && !this.lastHash.has(otherId)) this.setLastHash(otherId, "adopted");

    if (merge) this.collisionHold.add(otherId);

    try {
      await this.pull(otherId);

      if (merge) await this.mergeIntoDisk(rec);
    } finally {
      this.collisionHold.delete(otherId);
    }

    await this.reconcile(otherId);
  }

  /** Writes the keys of the shared document that the file on disk lacks into the file on disk. */
  private async mergeIntoDisk(rec: FileRec): Promise<void> {
    if (!rec.format || !(await this.o.fs.stat(rec.path))) return;

    const disk = await this.o.fs.read(rec.path);
    const state = await this.load(rec.file);
    const merged = mergeData(rec.format, renderFile(state.ydoc, rec.format, disk), disk);

    if (merged === null || merged === disk || contentEqual(rec.format, merged, disk)) return;

    this.tag(rec.path, merged);

    if (!(await this.o.fs.write(rec.path, merged, disk)) && !(await this.writeMerged(rec, state, rec.format, disk, merged))) this.scheduleReconcile(rec.file);
  }

  /** Called when a write was refused because the file changed since we read it. Adds the user's edit to the doc and writes the merge of both edits. */
  private async writeMerged(rec: FileRec, state: DocState, format: Format, disk: string, rendered: string): Promise<boolean> {
    if (!(await this.o.fs.stat(rec.path))) return false;

    const ours = await this.o.fs.read(rec.path);
    const merged = merge3(disk, ours, rendered);

    if (merged === null) return false;

    if (!applyFileAt(state.ydoc, rec.path, format, merged, LOCAL)) return false;

    this.tag(rec.path, merged);

    if (!(await this.o.fs.write(rec.path, merged, ours))) return false;

    this.setLastHash(rec.file, fastHash(merged));
    const stat = await this.o.fs.stat(rec.path);

    if (stat) this.setStat(rec.file, stat);

    await this.pushDiff(state);

    return true;
  }

  private liveCount(): number {
    let num = 0;

    for (const rec of this.files.values()) if (!rec.deleted) num++;

    return num;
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
    this.transport.stop();
    this.indexWaiter?.(false);
    this.indexWaiter = null;
    this.setStatus("error", "stopped: mass delete");

    return false;
  }

  private async allowRemoteDeletes(entries: any[]): Promise<boolean> {
    let count = 0;

    for (const entry of entries) {
      const old = this.files.get(entry.file);

      if (entry.deleted && old && !old.deleted && entry.rev > old.rev) count++;
    }

    return this.massGuard(count, "remote deletes");
  }

  /** Decrypts an index entry into a record. Returns null when the entry cannot be read. */
  private parseEntry(entry: any): FileRec | null {
    let path: string;

    try {
      const meta = JSON.parse(dec.decode(this.o.codec.open("meta", entry.file, b64dec(entry.meta))));

      path = meta.path;

      if (typeof meta.dev === "string") this.senders.set(entry.file, meta.dev);
    } catch (err) {
      this.log("cannot decrypt index entry", entry.file, err);

      return null;
    }

    return {
      file: entry.file,
      type: entry.type,
      format: classify(path, this.o.settings())?.format ?? null,
      pathKey: entry.path_key,
      path,
      blob: entry.blob,
      deleted: entry.deleted,
      rev: entry.rev,
    };
  }

  /** A remote delete of a doc that was edited here: keep the local file and upload it again. */
  private async keepEditedDoc(old: FileRec): Promise<void> {
    this.keptAfterDelete.add(old.path);
    this.setLastHash(old.file, undefined);
    this.setStat(old.file, null);
    const state = this.docs.get(old.file);

    if (state?.bound) state.bound.handle.destroy();

    this.debounceLocal(old.path);
  }

  private async keepEditedBlob(old: FileRec): Promise<void> {
    this.setBlobState(old.file, null);
    this.markBlobPending(old.file, false);
    this.setStat(old.file, null);
    this.debounceLocal(old.path);
  }

  private async deletePluginFile(old: FileRec, id: string): Promise<void> {
    const over = this.o.pluginOverrides?.();

    if (!over || over[id] === "off") return;

    this.emit("delete", { path: old.path, message: "remote" });
    await this.o.plugins?.removing(id);
    await this.removeLocal(old);
    this.o.plugins?.bundleWritten(id, null);
  }

  private async onRemoteDelete(old: FileRec): Promise<void> {
    const keepDoc = isDocType(old.type) && (await this.docEditedLocally(old));

    this.clearDirty(old.file);

    if (keepDoc) return this.keepEditedDoc(old);

    if (old.type === "blob" && (await this.blobEditedLocally(old))) return this.keepEditedBlob(old);

    const plugin = pluginFileOf(old.path);

    if (plugin) return this.deletePluginFile(old, plugin.id);

    this.emit("delete", { path: old.path, message: "remote" });
    await this.removeLocal(old);
  }

  private async onRemoteRename(old: FileRec, rec: FileRec): Promise<void> {
    this.emit("rename", { path: rec.path, message: `from ${old.path}` });
    await this.renameLocal(old.path, rec.path);
    this.selfOp("del:" + old.path);

    try {
      await this.o.fs.pruneEmptyDirs(old.path);
    } catch (err) {
      this.log("prune failed", old.path, err);
    }
  }

  /** Starts the collision handling when another live file of this device holds the path. Returns true for a doc. */
  private startCollision(holder: FileRec | undefined, rec: FileRec): boolean {
    if (!holder || holder.deleted || !this.pendingIdx.has(holder.file)) return false;

    const collided = isDocType(rec.type);

    if (collided) this.collisionHold.add(rec.file);

    void this.lock(holder.file, () => this.loseCollision(holder, rec.file)).catch((err) => this.log("collision failed", err));

    return collided;
  }

  /** Keeps the entry for later when this device has an index change of the file that is not sent yet. */
  private deferEntry(entry: any): boolean {
    if (!this.pendingIdx.has(entry.file)) return false;

    const deferred = this.deferredEntries.get(entry.file);

    if (!deferred || entry.rev > deferred.rev) this.deferredEntries.set(entry.file, entry);

    return true;
  }

  private async applyOld(old: FileRec | undefined, rec: FileRec): Promise<void> {
    if (!old || old.deleted) return;

    if (rec.deleted) await this.onRemoteDelete(old);
    else if (old.path !== rec.path) await this.onRemoteRename(old, rec);

    if (this.byPathKey.get(old.pathKey) === old.file) this.byPathKey.delete(old.pathKey);
  }

  /** Stores the record. Returns the other file that holds the same path, if any. */
  private async installRec(rec: FileRec): Promise<FileRec | undefined> {
    const holderId = rec.deleted ? undefined : this.byPathKey.get(rec.pathKey);
    const holder = holderId && holderId !== rec.file ? this.files.get(holderId) : undefined;

    this.files.set(rec.file, rec);

    if (!rec.deleted) this.byPathKey.set(rec.pathKey, rec.file);

    if (rec.deleted) await this.clearConflictsOf(rec.file);

    await this.persistRec(rec);

    return holder;
  }

  private async applyEntry(entry: any): Promise<void> {
    if (this.deferEntry(entry)) return;

    const old = this.files.get(entry.file);

    if (old && entry.rev <= old.rev) return;

    const rec = this.parseEntry(entry);

    if (!rec) return;

    await this.applyOld(old, rec);
    const collided = this.startCollision(await this.installRec(rec), rec);

    if (rec.deleted) return;

    if (!old || old.deleted) this.emit("create", { path: rec.path, message: "remote" });

    if (collided) return;

    await this.afterApply(rec, old);
  }

  private async afterApply(rec: FileRec, old: FileRec | undefined): Promise<void> {
    if (!isDocType(rec.type)) return this.onRemoteBlob(rec);

    if ((!old || old.deleted) && this.transport.connected) void this.pull(rec.file);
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

    const synced = this.blobState.get(rec.file);

    if (!synced) return false;

    return (await sha256Hex(await this.o.fs.readBinary(rec.path))) !== synced.plain;
  }

  private async removeLocal(rec: FileRec): Promise<void> {
    this.selfOp("del:" + rec.path);

    try {
      if (await this.o.fs.stat(rec.path)) await this.o.fs.remove(rec.path);

      await this.o.fs.pruneEmptyDirs(rec.path);
    } catch (err) {
      this.log("remove failed", rec.path, err);
    }

    const state = this.docs.get(rec.file);

    if (state?.bound) state.bound.handle.destroy();

    this.setLastHash(rec.file, undefined);
    this.setStat(rec.file, null);
    this.setBlobState(rec.file, null);
    this.markBlobPending(rec.file, false);
  }

  private async renameLocal(from: string, to: string): Promise<void> {
    this.selfOp(`mv:${from}>${to}`);

    try {
      if (await this.o.fs.stat(from)) await this.o.fs.rename(from, to);
    } catch (err) {
      this.log("rename failed", from, to, err);
    }
  }

  // ---------- local file events ----------

  notifyModified(path: string): void {
    const tag = this.tags.get(path);

    if (tag && tag.until > Date.now()) {
      void this.o.fs.read(path).then(
        (text) => {
          if (fastHash(text) !== tag.hash) this.debounceLocal(path);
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
    const prefix = pluginFileOf(rec.path);

    if (!prefix || this.o.settings().pluginRuns(prefix.id)) return false;

    this.setBlobState(rec.file, null);
    this.setStat(rec.file, null);

    return true;
  }

  /** The IDs of the plugins with a `manifest.json` on the server. */
  remotePlugins(): string[] {
    const ids = new Set<string>();

    for (const rec of this.files.values()) {
      const prefix = pluginFileOf(rec.path);

      if (!rec.deleted && prefix?.file === "manifest.json") ids.add(prefix.id);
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

    if (this.shared.has(id)) await this.setSharedPlugins([...this.shared].filter((item) => item !== id));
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
      const val = JSON.parse(await this.o.fs.read(path));

      return Array.isArray(val) ? new Set(val.filter((item): item is string => typeof item === "string")) : null;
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

    const next = this.sharedAfterToggle(prev, now, over);

    if (next.size !== this.shared.size || [...next].some((id) => !this.shared.has(id))) await this.setSharedPlugins(next);
  }

  private sharedAfterToggle(prev: Set<string>, now: Set<string>, over: Record<string, string>): Set<string> {
    const next = new Set(this.shared);

    for (const id of now) if (!prev.has(id) && !over[id] && id !== PLUGIN_ID) next.add(id);

    for (const id of prev) if (!now.has(id) && !over[id]) next.delete(id);

    return next;
  }

  /** Call after the user turns plugin sync on or off. For each plugin that now syncs: uploads the local files and installs the server bundle. */
  async pluginToggled(ids: string[]): Promise<void> {
    const on = ids.filter((id) => this.o.settings().pluginRuns(id));

    if (!on.length) return;

    await this.scan();

    for (const id of on) await this.lock("bundle:" + id, () => this.applyBundle(id)).catch((err) => this.log("plugin bundle failed", id, err));
  }

  notifyRenamed(from: string, to: string): void {
    if (this.consumeSelfOp(`mv:${from}>${to}`)) return;

    void (async () => {
      const rec = this.recByPath(from);

      if (!rec || rec.deleted) return this.notifyModified(to);

      const classified = classify(to, this.o.settings());

      await this.lock(rec.file, async () => {
        if (!classified) return void (this.skipExcluded(rec) || (await this.localDeleted(rec)));

        if (classified.type !== rec.type) {
          await this.localDeleted(rec);

          return this.debounceLocal(to);
        }

        this.emit("rename", { path: to, message: `from ${rec.path}` });
        this.audit("rename", { path: to, doc: rec.file, message: `from ${rec.path}` });
        this.byPathKey.delete(rec.pathKey);
        rec.path = to;
        rec.pathKey = this.o.codec.pathKey(to);
        rec.format = classified.format;
        this.byPathKey.set(rec.pathKey, rec.file);
        await this.putIndex(rec);
      });
    })();
  }

  private debounceLocal(path: string): void {
    const key = "p:" + path;
    const timeout = this.timers.get(key);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.localChanged(path).catch((err) => this.log("local change failed", path, err));
      }, pluginFileOf(path) ? (this.o.pluginQuietMs ?? 3000) : (this.o.quietMs ?? 150)),
    );
  }

  /** Two files on disk whose names differ only in case. */
  private async isFoldedClash(rec: FileRec | undefined, path: string): Promise<boolean> {
    if (!rec || rec.deleted || rec.path === path) return false;

    return !!(await this.o.fs.stat(path)) && !!(await this.o.fs.stat(rec.path));
  }

  private active(): boolean {
    return !this.stopped && this.ready;
  }

  private async localChanged(path: string): Promise<void> {
    if (path === ENABLED_PLUGINS && !this.stopped) return this.enabledWritten();

    const classified = classify(path, this.o.settings());

    if (!classified || !this.active()) return;

    const prefix = pluginFileOf(path);

    if (prefix) return this.scheduleUpload(prefix.id);

    const rec = this.recByPath(path);

    if (await this.isFoldedClash(rec, path)) return this.createFoldedName(path, classified.type, classified.format);

    if (rec && !rec.deleted) return this.reconcile(rec.file);

    if (!(await this.o.fs.stat(path))) return;

    await this.createLocal(path, classified.type, classified.format);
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

  /** A plugin file outside of an upload of its bundle, or a too large one, is not a new file. */
  private async isUnsyncedPluginFile(path: string): Promise<boolean> {
    const prefix = pluginFileOf(path);

    if (!prefix) return false;

    return !this.bundleUploading.has(prefix.id) || ((await this.o.fs.stat(path))?.size ?? 0) > PLUGIN_FILE_MAX;
  }

  private async createLocal(path: string, type: FileType, format: Format | null): Promise<void> {
    if (await this.isUnsyncedPluginFile(path)) return;

    const kept = this.keptAfterDelete.delete(path);
    const old = kept ? null : await this.oldCopy(path, type, format);

    if (old?.kind === "ask") return this.rememberOldCopy(path, old.file, type, format);

    if (old) return this.removeOldCopy(path, old);

    await this.registerNew(path, type, format);
  }

  private rememberOldCopy(path: string, file: string, type: FileType, format: Format | null): void {
    if (this.pendingOld.has(path)) return;

    this.pendingOld.set(path, { file, type, format });
    this.emit("conflict", { path, message: "may be an old copy of a deleted file", pending: true, oldCopy: true });
  }

  private async registerNew(path: string, type: FileType, format: Format | null): Promise<void> {
    const id = newFileId();
    const rec: FileRec = { file: id, type, format, pathKey: this.o.codec.pathKey(path), path, blob: null, deleted: false, rev: 0 };

    this.files.set(id, rec);
    const held = this.byPathKey.get(rec.pathKey);

    if (!held || !this.files.get(held) || this.files.get(held)!.deleted) this.byPathKey.set(rec.pathKey, id);

    await this.persistRec(rec);
    this.setCursor(id, 0);
    let ok = true;

    await this.lock(id, async () => {
      ok = await this.loadNewContent(rec, path, format);
    });

    if (!ok) return;

    this.emit("create", { path, size: (await this.o.fs.stat(path))?.size, message: "local" });
    await this.putIndex(rec);
  }

  /** Puts the content of a new local file into its doc, or uploads the blob. Returns false when the upload failed. */
  private async loadNewContent(rec: FileRec, path: string, format: Format | null): Promise<boolean> {
    if (!isDocType(rec.type)) return this.uploadBlob(rec);

    const raw = await this.o.fs.read(path);
    const state = await this.load(rec.file);

    applyFileAt(state.ydoc, path, format!, raw, LOCAL);
    this.setLastHash(rec.file, fastHash(raw));
    const stat = await this.o.fs.stat(path);

    if (stat) this.setStat(rec.file, stat);

    return true;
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
    return [...this.pendingOld].map(([path, old]) => ({ path, file: old.file }));
  }

  /** "remove" removes the local file. "keep" syncs it as a new file. */
  async resolveOldCopy(path: string, choice: "remove" | "keep"): Promise<void> {
    const pendingOld = this.pendingOld.get(path);

    if (!pendingOld) return;

    this.pendingOld.delete(path);

    if (!(await this.o.fs.stat(path))) return;

    if (choice === "remove") return this.removeOldCopy(path, { kind: "deleted", file: pendingOld.file });

    this.keptAfterDelete.add(path);
    await this.createLocal(path, pendingOld.type, pendingOld.format);
  }

  /** A local file with no live record that is an old copy of a file deleted or moved on the server. */
  private async oldCopy(path: string, type: FileType, format: Format | null): Promise<OldCopy | null> {
    const stat = await this.o.fs.stat(path);

    if (!stat || stat.size === 0) return null;

    const doc = isDocType(type);
    const cands = await this.oldCopyCandidates(path, type, stat.mtime);

    if (!cands.length) return null;

    const fmt = format ?? "text";
    const disk = doc ? await this.o.fs.read(path) : "";
    const plain = doc ? "" : await sha256Hex(await this.o.fs.readBinary(path));

    for (const rec of cands) {
      if (!(await this.sameAsRecord(rec, fmt, disk, plain))) continue;

      return rec.deleted ? { kind: "ask", file: rec.file } : { kind: "moved", file: rec.file, to: rec.path };
    }

    return null;
  }

  /** The records a new local file may be an old copy of. Live records come after the deleted ones. */
  private async oldCopyCandidates(path: string, type: FileType, mtime: number): Promise<FileRec[]> {
    const key = this.o.codec.pathKey(path);
    const cands: FileRec[] = [];

    for (const rec of this.files.values()) {
      if (rec.type !== type) continue;

      const match = rec.deleted ? this.deletedMatches(rec, key, mtime) : await this.movedMatches(rec, path);

      if (match) cands.push(rec);
    }

    return cands.sort((rec, second) => Number(rec.deleted) - Number(second.deleted));
  }

  /** A deleted record at the same path, from before this device saw the local file. */
  private deletedMatches(rec: FileRec, key: string, mtime: number): boolean {
    const seenAt = this.seen.get(rec.file);
    const since = seenAt !== undefined && seenAt > 0 ? seenAt : this.enrolledAt;

    if (since !== undefined && mtime > since) return false;

    return rec.pathKey === key;
  }

  /** A live record at another path whose file is gone here. */
  private async movedMatches(rec: FileRec, path: string): Promise<boolean> {
    if (rec.path === path) return false;

    if (!isDocType(rec.type) && baseOf(rec.path) !== baseOf(path)) return false;

    return !(await this.o.fs.stat(rec.path));
  }

  private async sameAsRecord(rec: FileRec, fmt: Format, disk: string, plain: string): Promise<boolean> {
    if (!isDocType(rec.type)) {
      const bytes = await this.downloadBlob(rec);

      return !!bytes && (await sha256Hex(bytes)) === plain;
    }

    if (!this.cursors.has(rec.file)) await this.pull(rec.file);

    const state = await this.load(rec.file);

    return this.cursors.has(rec.file) && contentEqual(fmt, renderFileAt(state.ydoc, rec.path, fmt, disk), disk);
  }

  private renamedInScan = new Set<string>();

  /** Matches new files to missing records by content hash. A match is a rename done while the plugin was off. Returns the paths it handled. */
  private async matchRenames(fresh: { path: string; type: FileType; format: Format | null }[], missing: FileRec[]): Promise<Set<string>> {
    const handled = new Set<string>();

    if (!fresh.length || !missing.length) return handled;

    const byHash = this.recordsByHash(missing);

    if (!byHash.size) return handled;

    for (const file of fresh) {
      try {
        const hash = isDocType(file.type) ? fastHash(await this.o.fs.read(file.path)) : await sha256Hex(await this.o.fs.readBinary(file.path));
        const rec = byHash.get(file.type + ":" + hash)?.shift();

        if (!rec) continue;

        await this.lock(rec.file, () => this.renameRec(rec, file));
        handled.add(file.path);
        this.renamedInScan.add(rec.file);
      } catch (err) {
        this.log("rename match failed", file.path, err);
      }
    }

    return handled;
  }

  private recordsByHash(missing: FileRec[]): Map<string, FileRec[]> {
    const byHash = new Map<string, FileRec[]>();

    for (const rec of missing) {
      const hash = isDocType(rec.type) ? this.lastHash.get(rec.file) : this.blobState.get(rec.file)?.plain;

      if (!hash) continue;

      const key = rec.type + ":" + hash;

      byHash.set(key, [...(byHash.get(key) ?? []), rec]);
    }

    return byHash;
  }

  private async renameRec(rec: FileRec, file: { path: string; format: Format | null }): Promise<void> {
    this.emit("rename", { path: file.path, message: `from ${rec.path}` });
    this.audit("rename", { path: file.path, doc: rec.file, message: `from ${rec.path}` });
    this.byPathKey.delete(rec.pathKey);
    rec.path = file.path;
    rec.pathKey = this.o.codec.pathKey(file.path);
    rec.format = file.format;
    this.byPathKey.set(rec.pathKey, rec.file);
    await this.putIndex(rec);
  }

  /** Reconciles one file of a scan whose record is live. */
  private async scanKnown(rec: FileRec, path: string, cell: { type: FileType; format: Format | null }, paths: string[]): Promise<void> {
    if (rec.path !== path && paths.includes(rec.path)) return this.createFoldedName(path, cell.type, cell.format);

    const stat = await this.o.fs.stat(path);
    const cached = this.stats.get(rec.file);
    const known = isDocType(rec.type) ? this.lastHash.has(rec.file) : this.blobState.has(rec.file);

    if (stat && cached && cached.mtime === stat.mtime && cached.size === stat.size && known) return;

    await this.reconcile(rec.file);
  }

  /** Reconciles the files that have a record. Returns the new files, the paths seen and the plugin bundles found. */
  private async scanPaths(paths: string[]): Promise<{ seen: Set<string>; bundles: Set<string>; fresh: ScanFresh[] }> {
    const seen = new Set<string>();
    const bundles = new Set<string>();
    const fresh: ScanFresh[] = [];

    for (const path of paths) {
      const classified = classify(path, this.o.settings());

      if (!classified) continue;

      seen.add(path);
      const prefix = pluginFileOf(path);

      if (prefix) bundles.add(prefix.id);

      try {
        const rec = this.recByPath(path);

        if (rec && !rec.deleted) await this.scanKnown(rec, path, classified, paths);
        else fresh.push({ path, type: classified.type, format: classified.format });
      } catch (err) {
        this.log("scan item failed", path, err);
      }
    }

    return { seen, bundles, fresh };
  }

  private async findMissing(seen: Set<string>): Promise<FileRec[]> {
    const missingAll: FileRec[] = [];

    for (const rec of [...this.files.values()]) {
      const known = isDocType(rec.type) ? this.lastHash.has(rec.file) : this.blobState.has(rec.file);

      if (!rec.deleted && known && !seen.has(rec.path) && !(await this.o.fs.stat(rec.path))) missingAll.push(rec);
    }

    return missingAll;
  }

  private scanChain: Promise<void> = Promise.resolve();

  /** Runs one scan at a time, so two scans never both ask about the same deletes. */
  scan(): Promise<void> {
    const run = this.scanChain.then(() => this.scanOnce());

    this.scanChain = run.catch(() => {});

    return run;
  }

  private async scanOnce(): Promise<void> {
    const { seen, bundles, fresh } = await this.scanPaths(await this.o.fs.list());
    const missingAll = await this.findMissing(seen);
    const handled = await this.matchRenames(fresh, missingAll).catch((err) => (this.log("rename match failed", err), new Set<string>()));

    for (const scanFresh of fresh) {
      if (handled.has(scanFresh.path)) continue;

      try {
        await this.createLocal(scanFresh.path, scanFresh.type, scanFresh.format);
      } catch (err) {
        this.log("scan item failed", scanFresh.path, err);
      }
    }

    for (const id of bundles) await this.uploadBundle(id).catch((err) => this.log("plugin upload failed", id, err));

    const missing = missingAll.filter((rec) => !this.renamedInScan.has(rec.file));

    this.renamedInScan.clear();

    if (!(await this.massGuard(missing.filter((rec) => !this.skipExcluded(rec)).length, "local deletes"))) return;

    for (const rec of missing) {
      await this.lock(rec.file, async () => void (this.skipExcluded(rec) || (await this.localDeleted(rec))));
    }
  }

  // ---------- reconcile disk <-> CRDT ----------

  private scheduleReconcile(id: string): void {
    const key = "r:" + id;
    const timeout = this.timers.get(key);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.reconcile(id).catch((err) => this.log("reconcile failed", err));
      }, 60),
    );
  }

  reconcile(id: string): Promise<void> {
    return this.lock(id, () => this.reconcileInner(id));
  }

  private clearEditorNewer(id: string): void {
    this.editorNewer.delete(id);
  }

  private docBlocked(rec: FileRec): boolean {
    return !classify(rec.path, this.o.settings()) || this.collisionHold.has(rec.file);
  }

  private async reconcileInner(id: string): Promise<void> {
    const rec = this.files.get(id);

    if (!rec || rec.deleted || this.stopped) return this.clearEditorNewer(id);

    if (!isDocType(rec.type)) return this.reconcileBlob(rec);

    if (this.docBlocked(rec)) return this.clearEditorNewer(id);

    const state = await this.load(id);

    if (!state.bound) await this.reconcileDoc(rec, state);
  }

  private async reconcileDoc(rec: FileRec, state: DocState): Promise<void> {
    const id = rec.file;
    const exists = !!(await this.o.fs.stat(rec.path));
    const gate = this.reconcileGate(id, exists);

    if (gate === "delete") return this.localDeleted(rec);

    if (gate === "skip") return this.clearEditorNewer(id);

    const unknownHash = !this.lastHash.has(id);
    const format = rec.format ?? "text";
    const merged = await this.mergeDisk(rec, state, format, exists ? await this.o.fs.read(rec.path) : null, unknownHash);

    if (merged.stop) return this.clearEditorNewer(id);

    if (!(await this.writeRendered(rec, state, format, merged.disk))) return;

    this.clearEditorNewer(id);

    const stat = await this.o.fs.stat(rec.path);

    if (stat) this.setStat(id, stat);

    if (rec.path === SHARED_PLUGINS) void this.sharedWritten().catch((err) => this.log("shared plugin list failed", err));

    await this.pushDiff(state);
  }

  /** Decides whether a doc is reconciled now, skipped, or its missing file is a local delete. */
  private reconcileGate(id: string, exists: boolean): "go" | "skip" | "delete" {
    if (!exists && this.lastHash.has(id)) return "delete";

    if (!this.cursors.has(id)) return "skip";

    if (exists && !this.lastHash.has(id) && this.pulling.has(id)) return "skip";

    return "go";
  }

  /** Puts the disk text into the doc. A different disk copy of an unknown file moves aside. */
  private async mergeDisk(rec: FileRec, state: DocState, format: Format, disk: string | null, unknownHash: boolean): Promise<{ stop: boolean; disk: string | null }> {
    const id = rec.file;

    if (disk === null || fastHash(disk) === this.lastHash.get(id) || this.editorNewer.get(id) === fastHash(disk)) return { stop: false, disk };

    const remote = renderFileAt(state.ydoc, rec.path, format, disk);

    if (unknownHash && remote !== "" && remote !== disk && !contentEqual(format, remote, disk)) {
      await this.moveDiskAside(rec);

      return { stop: false, disk: null };
    }

    this.log("apply disk", rec.path);

    if (applyFileAt(state.ydoc, rec.path, format, disk, LOCAL)) {
      this.invalid.delete(id);

      return { stop: false, disk };
    }

    if (!this.invalid.has(id)) {
      this.invalid.add(id);
      this.emit("error", { path: rec.path, message: "file is not valid, not synced until it is" });
    }

    return { stop: true, disk };
  }

  private async moveDiskAside(rec: FileRec): Promise<void> {
    const alt = this.uniquePath(rec.path);

    this.emit("conflict", { path: alt, message: `renamed from ${rec.path}` });
    this.audit("conflict", { path: alt, doc: rec.file, message: `disk copy differs from the synced file, renamed from ${rec.path}` });
    await this.renameLocal(rec.path, alt);
    this.debounceLocal(alt);
  }

  /** Writes the doc text to disk when it differs. Returns false when the reconcile must end here. */
  private async writeRendered(rec: FileRec, state: DocState, format: Format, disk: string | null): Promise<boolean> {
    const id = rec.file;
    const rendered = renderFileAt(state.ydoc, rec.path, format, disk);

    if (disk !== null && rendered !== disk && contentEqual(format, rendered, disk)) {
      this.setLastHash(id, fastHash(disk));

      return true;
    }

    if (rendered === disk) {
      this.setLastHash(id, fastHash(rendered));

      return true;
    }

    if (rendered === "" && disk !== null && disk !== "" && this.lastHash.has(id)) {
      this.clearEditorNewer(id);

      return false;
    }

    return this.writeDisk(rec, state, format, disk, rendered);
  }

  private async writeDisk(rec: FileRec, state: DocState, format: Format, disk: string | null, rendered: string): Promise<boolean> {
    this.tag(rec.path, rendered);

    if (!(await this.o.fs.write(rec.path, rendered, disk ?? undefined))) {
      if (disk === null || !(await this.writeMerged(rec, state, format, disk, rendered))) this.scheduleReconcile(rec.file);

      return false;
    }

    this.setLastHash(rec.file, fastHash(rendered));

    if (rec.type === "config") this.o.plugins?.configWritten(rec.path);

    return true;
  }

  // ---------- blobs ----------

  private async localManifestVersion(id: string): Promise<string | null> {
    try {
      return JSON.parse(await this.o.fs.read(`.obsidian/plugins/${id}/manifest.json`)).version ?? null;
    } catch {
      return null;
    }
  }

  private setBlobState(id: string, val: { blob: string; plain: string } | null): void {
    if (val) {
      this.blobState.set(id, val);
      void this.o.kv.set("bs:" + id, val);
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
    const prefix = pluginFileOf(rec.path);

    if (prefix && (((await this.o.fs.stat(rec.path))?.size ?? 0) > PLUGIN_FILE_MAX || !(await this.localManifestVersion(prefix.id)))) return false;

    const bytes = await this.o.fs.readBinary(rec.path);
    const plain = await sha256Hex(bytes);
    const sealed = this.o.codec.seal("blob", rec.file, bytes);
    const hash = await sha256Hex(sealed);

    try {
      await this.api.putBlob(hash, sealed);
    } catch (err) {
      this.log("blob upload deferred", rec.path, err);
      this.markBlobPending(rec.file, true);
      this.setBlobState(rec.file, { blob: "", plain });

      return false;
    }

    rec.blob = hash;
    this.markBlobPending(rec.file, false);
    this.setBlobState(rec.file, { blob: hash, plain });
    const stat = await this.o.fs.stat(rec.path);

    if (stat) this.setStat(rec.file, stat);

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
    } catch (err) {
      this.log("blob download failed", rec.path, err);

      return null;
    }
  }

  private async writeBlobLocal(rec: FileRec, bytes: Uint8Array): Promise<void> {
    const plain = await sha256Hex(bytes);

    this.setBlobState(rec.file, { blob: rec.blob!, plain });
    await this.o.fs.writeBinary(rec.path, bytes);
    const stat = await this.o.fs.stat(rec.path);

    if (stat) this.setStat(rec.file, stat);
  }

  private async onRemoteBlob(rec: FileRec): Promise<void> {
    const synced = this.blobState.get(rec.file);

    if (synced && synced.blob === rec.blob) return;

    const prefix = pluginFileOf(rec.path);

    if (prefix) return this.scheduleBundle(prefix.id);

    const exists = !!(await this.o.fs.stat(rec.path));

    await this.lock(rec.file, async () => {
      if (exists !== !!synced) return this.reconcileBlob(rec);

      const bytes = await this.downloadBlob(rec);

      if (!bytes) return this.scheduleDownloadRetry(rec);

      this.dlFails.delete(rec.file);
      await this.installBlob(rec, bytes, exists);
    });
  }

  /** Writes a downloaded blob. A local edit of the file stays as a copy, unless it is the same content. */
  private async installBlob(rec: FileRec, bytes: Uint8Array, exists: boolean): Promise<void> {
    if (exists && (await this.blobEditedLocally(rec))) {
      const plain = await sha256Hex(bytes);

      if ((await sha256Hex(await this.o.fs.readBinary(rec.path))) === plain) {
        this.markBlobPending(rec.file, false);
        this.setBlobState(rec.file, { blob: rec.blob!, plain });
        const stat = await this.o.fs.stat(rec.path);

        if (stat) this.setStat(rec.file, stat);

        return;
      }

      await this.keepBlobCopy(rec);
    }

    await this.writeBlobLocal(rec, bytes);
  }

  private scheduleDownloadRetry(rec: FileRec): void {
    if (this.stopped) return;

    const prev = this.dlFails.get(rec.file);
    const func = prev && prev.blob === rec.blob ? prev : { blob: rec.blob!, "n": 0 };

    if (func.n === 0) this.emit("error", { path: rec.path, message: "blob download failed, retrying" });

    const delay = BLOB_RETRY_MS[Math.min(func.n, BLOB_RETRY_MS.length - 1)];

    func.n++;
    this.dlFails.set(rec.file, func);
    const key = "d:" + rec.file;
    const timeout = this.timers.get(key);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        const cur = this.files.get(rec.file);

        if (this.stopped || !cur || cur.deleted || !cur.blob || cur.blob !== func.blob || this.blobState.get(cur.file)?.blob === cur.blob) {
          this.dlFails.delete(rec.file);

          return;
        }

        void this.onRemoteBlob(cur).catch((err) => this.log("blob download failed", cur.path, err));
      }, delay),
    );
  }

  /** Renames the locally edited file to a conflict copy, registers a conflict for it, and clears the sync state of `rec`. */
  private async keepBlobCopy(rec: FileRec): Promise<void> {
    const alt = this.uniquePath(rec.path);
    const classified = classify(alt, this.o.settings());

    this.emit("conflict", { path: alt, message: `renamed from ${rec.path}`, pending: true });
    this.audit("conflict", { path: alt, doc: rec.file, message: `attachment changed on both sides, renamed from ${rec.path}` });
    await this.renameLocal(rec.path, alt);
    this.markBlobPending(rec.file, false);
    this.keptAfterDelete.add(alt);
    await this.createLocal(alt, classified?.type ?? "blob", classified?.format ?? null);
    this.keptAfterDelete.delete(alt);
    const copy = this.recByPath(alt);

    if (copy && !copy.deleted) await this.addConflict({ file: copy.file, other: rec.file, origPath: rec.path, kind: "blob" });
  }

  private missingBlob(rec: FileRec): boolean {
    if (rec.deleted || rec.type !== "blob" || !rec.blob || this.blobPending.has(rec.file)) return false;

    return this.blobState.get(rec.file)?.blob !== rec.blob;
  }

  private async downloadMissingBlobs(alive: () => boolean): Promise<void> {
    const bundles = new Set<string>();

    for (const rec of [...this.files.values()]) {
      if (!alive()) return;

      if (!this.missingBlob(rec)) continue;

      const prefix = pluginFileOf(rec.path);

      if (prefix) bundles.add(prefix.id);
      else await this.onRemoteBlob(rec).catch((err) => this.log("blob download failed", rec.path, err));
    }

    for (const id of bundles) if (alive()) await this.lock("bundle:" + id, () => this.applyBundle(id)).catch((err) => this.log("plugin bundle failed", id, err));
  }

  // ---------- plugin bundles ----------

  private scheduleBundle(id: string): void {
    const key = "b:" + id;
    const timeout = this.timers.get(key);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.lock("bundle:" + id, () => this.applyBundle(id)).catch((err) => this.log("plugin bundle failed", id, err));
      }, 300),
    );
  }

  private scheduleUpload(id: string): void {
    const key = "u:" + id;
    const timeout = this.timers.get(key);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.uploadBundle(id).catch((err) => this.log("plugin upload failed", id, err));
      }, this.o.pluginQuietMs ?? 3000),
    );
  }

  /** The version in the server `manifest.json` of a plugin, or null when the server has none. Cached per blob in kv. */
  private async serverManifestVersion(id: string): Promise<string | null> {
    const man = [...this.files.values()].find((rec) => !rec.deleted && rec.blob && pluginFileOf(rec.path)?.id === id && pluginFileOf(rec.path)!.file === "manifest.json");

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

  private async uploadBundleFiles(id: string, paths: string[], man: string): Promise<void> {
    this.bundleUploading.add(id);

    try {
      for (const path of [...paths.filter((candidate) => candidate !== man), ...paths.filter((candidate) => candidate === man)]) {
        const rec = this.recByPath(path);

        if (rec && !rec.deleted) await this.reconcile(rec.file);
        else if (await this.o.fs.stat(path)) await this.createLocal(path, "blob", null);
      }
    } finally {
      this.bundleUploading.delete(id);
    }
  }

  /** Uploads the local files of one plugin, `manifest.json` last, when the local version is newer than the server version. */
  private uploadBundle(id: string): Promise<void> {
    return this.lock("bundle:" + id, async () => {
      if (this.stopped || !this.ready || !this.o.settings().pluginSync(id)) return;

      if (!(await this.uploadAllowed(id))) return;

      const version = (await this.localManifestVersion(id))!;
      const man = `.obsidian/plugins/${id}/manifest.json`;
      const paths = (await this.o.fs.list()).filter((path) => pluginFileOf(path)?.id === id && classify(path, this.o.settings()));

      await this.uploadBundleFiles(id, paths, man);

      const rec = this.recByPath(man);

      if (rec?.blob) await this.o.kv.set("mv:" + rec.blob, version);
    });
  }

  /** Writes all changed files of one plugin after all of them are downloaded, `manifest.json` last.
   *  Refuses an older version unless its index `rev` is newer than the last applied one. */
  private async applyBundle(id: string): Promise<void> {
    if (!this.o.settings().pluginRuns(id) || this.stopped) return;

    const recs = [...this.files.values()].filter((rec) => !rec.deleted && rec.type === "blob" && rec.blob && pluginFileOf(rec.path)?.id === id);
    const man = recs.find((rec) => pluginFileOf(rec.path)!.file === "manifest.json");
    const todo = recs.filter((rec) => this.blobState.get(rec.file)?.blob !== rec.blob && !this.blobPending.has(rec.file));

    if (!man || !todo.length) return;

    const got = new Map<FileRec, Uint8Array>();

    for (const rec of todo) {
      const bytes = await this.downloadBlob(rec);

      if (!bytes) return;

      got.set(rec, bytes);
    }

    await this.installBundle(id, man, got);
  }

  private refuseOlder(man: FileRec, id: string, version: string, installed: string): void {
    this.emit("error", { path: man.path, message: `refused ${id} ${version}: older than the installed ${installed}` });
    this.audit("error", { path: man.path, message: `refused ${id} ${version}: older than the installed ${installed}` });
  }

  private async bundleVersion(man: FileRec, got: Map<FileRec, Uint8Array>): Promise<string | null> {
    try {
      return String(JSON.parse(dec.decode(got.get(man) ?? (await this.o.fs.readBinary(man.path)))).version);
    } catch {
      return null;
    }
  }

  /** Checks the version of a downloaded bundle and writes its files. */
  private async installBundle(id: string, man: FileRec, got: Map<FileRec, Uint8Array>): Promise<void> {
    const version = await this.bundleVersion(man, got);

    if (version === null) return;

    const installed = await this.localManifestVersion(id);
    const lastRev = (await this.o.kv.get<number>("prev:" + id)) ?? 0;

    if (installed && cmpVersion(version, installed) < 0 && man.rev <= lastRev) return this.refuseOlder(man, id, version, installed);

    for (const rec of [...got.keys()].sort((first, second) => Number(first === man) - Number(second === man))) {
      await this.lock(rec.file, () => this.writeBlobLocal(rec, got.get(rec)!));
    }

    await this.o.kv.set("prev:" + id, Math.max(lastRev, man.rev));
    this.announceBundle(man, id, version, installed);
  }

  private announceBundle(man: FileRec, id: string, version: string, installed: string | null): void {
    const from = this.senders.get(man.file) ?? null;

    this.emit("plugin", { path: man.path, message: `${installed ? "updated" : "installed"} ${id} ${version}${from ? " from " + from : ""}` });
    this.o.plugins?.bundleWritten(id, { version, from, update: !!installed });
  }

  /** A new local file at the path of a synced blob: the same content is adopted, other content moves aside. */
  private async adoptRemoteBlob(rec: FileRec, plain: string, str: { mtime: number; size: number }): Promise<void> {
    const remote = await this.downloadBlob(rec);

    if (!remote) return;

    if ((await sha256Hex(remote)) === plain) {
      this.setBlobState(rec.file, { blob: rec.blob!, plain });
      this.setStat(rec.file, str);

      return;
    }

    const alt = this.uniquePath(rec.path);

    this.emit("conflict", { path: alt, message: `renamed from ${rec.path}` });
    this.audit("conflict", { path: alt, doc: rec.file, message: `attachment differs from the synced file, renamed from ${rec.path}` });
    await this.renameLocal(rec.path, alt);
    this.debounceLocal(alt);
    await this.writeBlobLocal(rec, remote);
  }

  private async reconcileBlob(rec: FileRec): Promise<void> {
    const stat = await this.o.fs.stat(rec.path);
    const synced = this.blobState.get(rec.file);

    if (!stat) {
      if (synced) await this.localDeleted(rec);

      return;
    }

    const cached = this.stats.get(rec.file);

    if (synced && cached && cached.mtime === stat.mtime && cached.size === stat.size) return;

    const plain = await sha256Hex(await this.o.fs.readBinary(rec.path));

    if (synced && synced.plain === plain) {
      this.setStat(rec.file, stat);

      return;
    }

    await this.publishBlob(rec, plain, stat, !!synced);
  }

  /** A changed local blob: plugin files wait for their bundle, a new file at a synced path adopts or moves aside, any other is uploaded. */
  private async publishBlob(rec: FileRec, plain: string, str: { mtime: number; size: number }, known: boolean): Promise<void> {
    const prefix = pluginFileOf(rec.path);

    if (prefix && !this.bundleUploading.has(prefix.id)) {
      if (!known && rec.blob && this.o.settings().pluginRuns(prefix.id)) this.scheduleBundle(prefix.id);

      return;
    }

    if (!known && rec.blob && !prefix) return this.adoptRemoteBlob(rec, plain, str);

    if (await this.uploadBlob(rec)) await this.putIndex(rec);
  }

  // ---------- editor ----------

  async attachEditor(path: string, view: EditorView, user: { name: string; color: string }, stillValid: () => boolean = () => true): Promise<(() => void) | null> {
    const rec = this.recByPath(path);

    if (!rec || rec.deleted || rec.type !== "note") return null;

    return this.lock(rec.file, async () => {
      if (!stillValid()) return null;

      const state = await this.load(rec.file);

      if (state.bound) state.bound.handle.destroy();

      await this.reconcileInner(rec.file);

      if (!stillValid()) return null;

      const awareness = state.awareness ?? new awarenessProtocol.Awareness(state.ydoc);

      if (!state.awareness) {
        state.awareness = awareness;
        awareness.on("update", ({ added, updated, removed }: any, origin: unknown) => {
          if (origin === "remote") return;

          const changed = added.concat(updated, removed);
          const upd = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
          const payload = new Uint8Array(16 + upd.length);

          payload.set(hexToBytes(state.id), 0);
          payload.set(upd, 16);
          this.transport.send({ "t": "awareness", data: b64enc(this.o.codec.seal("awareness", "", payload)) });
        });
      }

      awareness.setLocalStateField("user", { name: user.name, color: user.color, colorLight: user.color + "33" });
      const handle = createNoteBinding(view, state.ydoc, awareness, () => this.markActivity(state), stillValid);

      state.bound = { handle };
      const origDestroy = handle.destroy;

      handle.destroy = () => {
        if (state.bound?.handle !== handle) return;

        origDestroy();
        state.bound = null;
        awareness.setLocalState(null);
        this.editorNewer.set(rec.file, this.lastHash.get(rec.file) ?? null);
        this.setLastHash(rec.file, fastHash(renderFile(state.ydoc, "md", null)));
        this.scheduleReconcile(rec.file);
      };

      return () => handle.destroy();
    });
  }

  private markActivity(state: DocState): void {
    state.last = Date.now();
  }

  private async onAwareness(msg: { from: string; data: string }): Promise<void> {
    let payload: Uint8Array;

    try {
      payload = this.o.codec.open("awareness", "", b64dec(msg.data));
    } catch {
      return;
    }

    const id = bytesToHex(payload.subarray(0, 16));
    const state = this.docs.get(id);

    if (!state?.awareness || !state.bound) return;

    const before = new Set(state.awareness.getStates().keys());

    awarenessProtocol.applyAwarenessUpdate(state.awareness, payload.subarray(16), "remote");

    for (const clientId of state.awareness.getStates().keys()) {
      if (!before.has(clientId) && clientId !== state.ydoc.clientID) {
        const localState = state.awareness.getLocalState();

        if (localState) state.awareness.setLocalState(localState);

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

  private compactBlocked(id: string, cur: number | undefined): boolean {
    if (cur === undefined || this.broken.has(id) || !this.transport.connected) return true;

    return this.compacting.has(id) || this.pulling.has(id) || this.dirty.has(id);
  }

  private compactDue(id: string, cur: number): boolean {
    const since = cur - (this.snapUpto.get(id) ?? 0);
    const threshold = this.o.compactAfter ?? 200;
    const aged = since >= 10 && Date.now() - (this.snapAt.get(id) ?? 0) >= 10 * 60 * 1000;

    return since >= threshold || aged;
  }

  private maybeCompact(state: DocState): void {
    const id = state.id;
    const cur = this.cursors.get(id);

    if (cur === undefined || !this.compactDue(id, cur) || this.compactBlocked(id, cur)) return;

    this.compacting.add(id);
    void this.sendSnapshot(state, cur);
  }

  private async sendSnapshot(state: DocState, cur: number): Promise<void> {
    const id = state.id;

    try {
      const sealed = this.o.codec.seal("snapshot", id, YDoc.encodeStateAsUpdate(state.ydoc));
      const res = await this.transport.request({ "t": "snapshot", doc: id, upto: cur, data: b64enc(sealed) });

      if (res.t === "ack") {
        this.setSnap(id, cur);
        this.emit("snapshot", { path: this.pathOf(id), size: sealed.length, seq: cur });
        this.audit("compact", { path: this.pathOf(id), doc: id, upto: cur });
      }
    } catch (err) {
      this.log("compaction failed", id, err);
      this.emit("error", { path: this.pathOf(id), message: "compaction failed: " + (err as Error).message });
      this.audit("error", { path: this.pathOf(id), doc: id, message: "compaction failed: " + (err as Error).message });
    } finally {
      this.compacting.delete(id);
    }
  }

  async compactNow(path: string): Promise<boolean> {
    const rec = this.recByPath(path);

    if (!rec || rec.deleted || !isDocType(rec.type)) return false;

    const state = await this.load(rec.file);
    const saved = this.o.compactAfter;

    this.o.compactAfter = 1;
    this.snapAt.set(rec.file, 0);
    this.maybeCompact(state);
    this.o.compactAfter = saved;

    while (this.compacting.has(rec.file)) await new Promise((res) => setTimeout(res, 10));

    return true;
  }

  async listVersions(path: string): Promise<VersionInfo[]> {
    const rec = this.recByPath(path);

    if (!rec || rec.deleted || !isDocType(rec.type)) return [];

    const res = await this.transport.request({ "t": "versions", doc: rec.file });

    if (res.t !== "versions") throw new Error(res.message ?? "versions failed");

    return res.list;
  }

  async versionText(path: string, upto: number): Promise<string> {
    const rec = this.recByPath(path);

    if (!rec || !rec.format) throw new Error("unknown file");

    const res = await this.transport.request({ "t": "get_snapshot", doc: rec.file, upto });

    if (res.t !== "snapshot_data") throw new Error(res.message ?? "snapshot fetch failed");

    const tmp = new YDoc.Doc();

    YDoc.applyUpdate(tmp, this.o.codec.open("snapshot", rec.file, b64dec(res.data)));
    const text = renderFile(tmp, rec.format, null);

    tmp.destroy();

    return text;
  }

  async restoreVersion(path: string, upto: number): Promise<void> {
    const rec = this.recByPath(path);

    if (!rec || !rec.format) throw new Error("unknown file");

    const text = await this.versionText(path, upto);

    await this.lock(rec.file, async () => {
      const state = await this.load(rec.file);

      applyFile(state.ydoc, rec.format!, text, "restore");
    });
    this.emit("restore", { path: rec.path, size: enc.encode(text).length, seq: upto });
    this.audit("restore", { path: rec.path, doc: rec.file, upto });

    if (!this.docs.get(rec.file)?.bound) await this.reconcile(rec.file);
  }
  /** Files that a device deleted, as the index has them. */
  listDeleted(): { file: string; path: string; type: FileType }[] {
    const out: { file: string; path: string; type: FileType }[] = [];

    for (const rec of this.files.values()) if (rec.deleted) out.push({ file: rec.file, path: rec.path, type: rec.type });

    return out.sort((left, second) => left.path.localeCompare(second.path));
  }

  private async blobVersionList(file: string): Promise<{ rev: number; blob: string; created: number; device: string | null; size: number }[]> {
    const res = await this.transport.request({ "t": "blob_versions", file });

    if (res.t !== "blob_versions") throw new Error(res.message ?? "blob versions failed");

    return res.list.map((value: any) => {
      let device: string | null = null;

      try {
        const meta = JSON.parse(dec.decode(this.o.codec.open("meta", file, b64dec(value.meta))));

        if (typeof meta.dev === "string") device = meta.dev;
      } catch {
        device = null;
      }

      return { rev: value.rev, blob: value.blob, created: value.created, device, size: value.size };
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

    const val = (await this.blobVersionList(rec.file)).find((elem) => elem.rev === rev);

    if (!val) throw new Error("version is gone");

    const bytes = await this.fetchBlobVersion(rec.file, val.blob);

    await this.lock(rec.file, async () => {
      rec.blob = val.blob;
      await this.writeBlobLocal(rec, bytes);

      if (await this.uploadBlob(rec)) await this.putIndex(rec);
    });
    this.emit("restore", { path: rec.path, size: bytes.length });
    this.audit("restore", { path: rec.path, doc: rec.file, message: `restored version ${rev}` });
  }
}

function hexToBytes(hash: string): Uint8Array {
  const out = new Uint8Array(hash.length / 2);

  for (let i = 0; i < out.length; i++) out[i] = parseInt(hash.slice(i * 2, i * 2 + 2), 16);

  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (right) => right.toString(16).padStart(2, "0")).join("");
}

/** Compares dotted versions part by part, numbers as numbers. */
export function cmpVersion(first: string, second: string): number {
  const pathA = first.split(/[.-]/);
  const pathB = second.split(/[.-]/);

  for (let i = 0; i < Math.max(pathA.length, pathB.length); i++) {
    const item = pathA[i] ?? "0";
    const year = pathB[i] ?? "0";
    const dir = /^\d+$/.test(item) && /^\d+$/.test(year) ? Number(item) - Number(year) : item.localeCompare(year);

    if (dir) return Math.sign(dir);
  }

  return 0;
}
