import * as YDoc from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import * as awarenessProtocol from "y-protocols/awareness";
import type { EditorView } from "@codemirror/view";
import { b64dec, b64enc, fastHash, newFileId, sha256Hex, fromHex, toHex } from "./util";
import { dirOf, baseOf, extOf, cleanPath } from "./paths";
import {
  classify,
  enabledPluginsPath,
  formatFor,
  pluginFileOf,
  pluginSettingsOf,
  sharedPluginsPath,
  typeChangeAllowed,
  PLUGIN_FILE_MAX,
  PLUGIN_ID,
  type Classified,
  type ClassifyOptions,
  type PluginOverride,
} from "./classify";
import { isDiskEdit, mergeChangedDuringWrite, mergeData, mergeDiskEdit, mergeIdLists } from "./merge";
import { applyFile, renderFile, contentEqual, LOCAL, REMOTE, LOCAL_ORIGINS, FileType, Format } from "./models";
import { UnknownSeen } from "./unknown";
import { Connection, SyncState, type DocState } from "./state";
import { META, PREFIX, unprefix } from "./keys";
import { expectReply, type ServerMessage, type ServerMsgOf, type WireBlobVersion } from "./messages";
import type { Codec } from "./codec";
import type { VaultFS } from "./fs";
import { Api, type Http } from "./http";
import { KV } from "./store";
import { Transport } from "./transport";
import { isKnownKind, openAudit, sealAudit, type AuditEntry, type AuditFields, type AuditKind } from "./audit";
import {
  AUDIT_QUEUE_LIMIT,
  BLOB_RETRY_MS,
  COLLISION_WAIT_MS,
  COMPACT_AGED_MIN_CHANGES,
  COMPACT_AGED_MS,
  DEFAULT_COMPACT_AFTER,
  ROUTE,
  SELF_WRITE_TTL_MS,
} from "./protocol-constants";
import type { Auth } from "./auth";
import { createNoteBinding, type NoteBindingHandle } from "./editor";
import { remoteDelete, type RemoteDelete } from "./remote-delete";
import { isMassDelete, type MassDeleteRule, type VaultSettingsStore } from "./settings";
import { BlobSync } from "./blobs";
import { renameChange, type RenameChangeInput } from "./attachment";
import { PluginBundles } from "./bundles";
import { Conflicts } from "./conflicts";

export const UNKNOWN_FILE = "unknown file";
const AUTH_FAILED = "authentication failed";

export const MANIFEST_FILE = "manifest.json";
export const BUNDLE_FAILED = "plugin bundle failed";
const EVICT_TICK_MS = 5000;
const EVICT_IDLE_MS = 30_000;
const LOCAL_QUIET_MS = 150;

export const PLUGIN_QUIET_MS = 3000;
const RECONCILE_DEBOUNCE_MS = 60;
const NEW_DOC_RECONCILE_MS = 1500;
/** Live deletes within this time of each other are checked as one batch. */
const LIVE_DELETE_WAIT_MS = 500;
const COMPACT_WAIT_POLL_MS = 10;

export type Status = "connected" | "syncing" | "offline" | "error" | "paused";
export type StatusReason = "login-required" | "auth-failed" | "mass-delete";

export const STATUS_TEXT: Record<StatusReason, string> = {
  "login-required": "log in again",
  "auth-failed": "authentication failed",
  "mass-delete": "stopped: mass delete",
};

export type ActivityKind =
  | "push"
  | "pull"
  | "create"
  | "delete"
  | "rename"
  | "conflict"
  | "snapshot"
  | "restore"
  | "error"
  | "connect"
  | "disconnect"
  | "plugin";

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
  failed: number;
}

/** A note or attachment that this device could not write or upload. */
export interface Failure {
  file: string;
  path: string;
  message: string;
}

export type OldCopy =
  { kind: "deleted"; file: string } | { kind: "moved"; file: string; to: string } | { kind: "ask"; file: string };

const ACTIVITY_LIMIT = 500;
const FILE_EVENTS = 20;
const PULL_BATCH = 24;

export const DEFAULT_LIMITS = { compactAfter: DEFAULT_COMPACT_AFTER, pullBatch: PULL_BATCH };

/** A value below 1, or one that is not a whole number, gives the default. */
export function engineLimits(settings: { compactAfter?: unknown; pullBatch?: unknown }): {
  compactAfter: number;
  pullBatch: number;
} {
  const positiveOr = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;

  return {
    compactAfter: positiveOr(settings.compactAfter, DEFAULT_COMPACT_AFTER),
    pullBatch: positiveOr(settings.pullBatch, PULL_BATCH),
  };
}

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
  vaultSettings: VaultSettingsStore;
  massDelete: () => MassDeleteRule;
  /** The per-device plugin overrides. Null when plugin code sync is off. */
  pluginOverrides?: () => Record<string, PluginOverride> | null;
  plugins?: PluginHooks;
  /** Asked before a scan or an index pull deletes many files. Without it, the deletes go through. */
  confirmMassDelete?: (count: number, total: number, what: "remote deletes" | "local deletes") => Promise<boolean>;
  pluginQuietMs?: number;
  onStatus?: (s: Status, reason?: StatusReason) => void;
  onActivity?: (e: ActivityEvent) => void;
  WebSocketCtor?: typeof WebSocket;
  compactAfter?: number;
  pullBatch?: number;
  quietMs?: number;
  evictMs?: number;
  collisionWaitMs?: number;
  blobRetryMs?: readonly number[];
  log?: (...logArguments: unknown[]) => void;
  /** Shows a message to the user. */
  notice?: (message: string) => void;
}

const EMPTY_SV = YDoc.encodeStateVector(new YDoc.Doc());

export const dec = new TextDecoder();
const enc = new TextEncoder();

export function isDocType(fileType: FileType): boolean {
  return fileType !== FileType.Blob;
}

function svMerge(base: Uint8Array, otherVector: Uint8Array): Uint8Array {
  const merged = YDoc.decodeStateVector(base);

  for (const [client, clock] of YDoc.decodeStateVector(otherVector))
    if ((merged.get(client) ?? 0) < clock) merged.set(client, clock);

  return YDoc.encodeStateVector(merged);
}

type ScanFresh = { path: string; type: FileType; format: Format | null };

const RENAME_FAILED = "rename failed";

class RenameFailed extends Error {}

export class SyncEngine {
  readonly blobs = new BlobSync(this);
  readonly bundles = new PluginBundles(this);
  readonly conflicts = new Conflicts(this);
  // eslint-disable-next-line id-length
  o: EngineOptions;
  api: Api;
  transport: Transport;
  readonly state = new SyncState(() => this.o.kv);
  private enrolledAt: number | undefined;
  private pendingOld = new Map<string, { file: string; type: FileType; format: Format | null }>();
  private locks = new Map<string, Promise<unknown>>();
  private tags = new Map<string, { hash: string; until: number }>();
  private selfOps = new Map<string, number>();
  timers = new Map<string, ReturnType<typeof setTimeout>>();
  keptAfterDelete = new Set<string>();
  private inbox: Promise<void> = Promise.resolve();
  private indexRev = 0;
  /** Live index entries that wait behind a delete. */
  private liveBatch: any[] = [];
  /** Live local deletes that wait, so that the mass delete check sees them together. */
  private localDeletes = new Map<string, FileRec>();
  /** The rev of the first entry that failed to apply on this connection. */
  private failedRev = Infinity;
  /** True when this connection applied an index pull, so a live entry leaves no gap before it. */
  private indexCaughtUp = false;
  /** Revs of own confirmed changes that the saved index rev did not reach yet. */
  private ownRevs = new Set<number>();
  private readyRev: number | null = null;
  private readyEpoch: string | null = null;
  private epoch = 0;
  ready = false;
  /** The running background work, and what each one does. */
  private tasks = new Map<Promise<unknown>, string>();
  private events: ActivityEvent[] = [];
  private auditQueue: { kind: AuditKind; payload: string }[] = [];
  private auditFlushing = false;
  private unknown = new UnknownSeen();
  private lastSync: number | null = null;
  private lastError: { time: number; message: string } | null = null;
  private status: Status = "offline";
  private evictTimer: ReturnType<typeof setInterval> | null = null;
  stopped = true;

  constructor(opts: EngineOptions) {
    // eslint-disable-next-line id-length
    this.o = opts;
    this.api = new Api(opts.http, opts.baseUrl, opts.auth);
    const url = opts.baseUrl.replace(/\/+$/, "").replace(/^http/, "ws") + ROUTE.WS;

    this.transport = new Transport({
      url,
      auth: opts.auth,
      onLoginRequired: () => this.setStatus("error", "login-required"),
      WebSocketCtor: opts.WebSocketCtor,
      onMessage: (serverMessage) => {
        if (serverMessage.t === "ready" && typeof serverMessage.rev === "number") {
          this.readyRev = serverMessage.rev;
          this.readyEpoch = typeof serverMessage.epoch === "string" ? serverMessage.epoch : null;
        }

        if (serverMessage.t === "synced")
          serverMessage.after = this.state.conn.pullsSent.get(serverMessage.doc)?.shift();

        this.enqueue(serverMessage);
      },
      onOpen: () => {
        this.emit("connect");
        this.background("audit flush", this.flushAudit());
        this.background("resync", this.resync());
      },
      onClose: (authFailed) => this.onClose(authFailed),
    });
  }

  get files(): SyncState["files"] {
    return this.state.files;
  }

  get docs(): SyncState["docs"] {
    return this.state.docs;
  }

  get byPathKey(): Map<string, string> {
    return this.state.byPathKey;
  }

  get connected(): boolean {
    return this.transport.connected;
  }

  async classifyPath(path: string): Promise<Classified | null> {
    return classify(path, this.o.settings(), (await this.o.fs.stat(path))?.size);
  }

  log(...logArguments: unknown[]): void {
    this.o.log?.(...logArguments);
  }

  private setStatus(status: Status, reason?: StatusReason): void {
    if (status === this.status && !reason) return;

    this.status = status;
    this.o.onStatus?.(status, reason);
  }

  private begin(id?: string): void {
    const conn = this.state.conn;

    conn.busy++;

    if (id) conn.working.set(id, (conn.working.get(id) ?? 0) + 1);

    this.setStatus("syncing");
  }

  private end(id?: string): void {
    const conn = this.state.conn;

    conn.busy = Math.max(0, conn.busy - 1);

    if (id) {
      const running = (conn.working.get(id) ?? 0) - 1;

      if (running > 0) conn.working.set(id, running);
      else conn.working.delete(id);
    }

    if (conn.busy === 0 && this.transport.connected) {
      this.lastSync = Date.now();
      this.setStatus("connected");
    }
  }

  background(what: string, work: Promise<unknown>): void {
    const done: Promise<unknown> = work
      .catch((error) => this.log(what + " failed", error))
      .finally(() => this.tasks.delete(done));

    this.tasks.set(done, what);
  }

  private pendingPromises(): Promise<unknown>[] {
    return [...this.tasks.keys(), ...this.locks.values(), ...this.state.cursorWrites.values()];
  }

  /** The work that is queued or running. The waits before a download retry ("d:") and a collision retry ("c:") are not work. */
  pendingWork(): string[] {
    const timers = [...this.timers.keys()].filter((key) => !key.startsWith("d:") && !key.startsWith("c:"));
    const locks = [...this.locks.keys()].map((id) => "lock " + this.pathOf(id));
    const cursors = [...this.state.cursorWrites.keys()].map((id) => "cursor " + this.pathOf(id));
    const connecting = this.transport.connecting ? ["connecting"] : [];

    return [...this.tasks.values(), ...timers.map((key) => "timer " + key), ...locks, ...cursors, ...connecting];
  }

  idle(): boolean {
    return this.pendingWork().length === 0;
  }

  emit(
    activityKind: ActivityKind,
    obj: { path?: string; size?: number; seq?: number; message?: string; pending?: boolean; oldCopy?: boolean } = {},
  ): void {
    const activityEvent: ActivityEvent = { time: Date.now(), kind: activityKind, ...obj };

    this.events.push(activityEvent);

    if (this.events.length > ACTIVITY_LIMIT) this.events.splice(0, this.events.length - ACTIVITY_LIMIT);

    if (activityKind === "error") this.lastError = { time: activityEvent.time, message: obj.message ?? "" };

    this.o.onActivity?.(activityEvent);
  }

  /** True for a file type that this version does not know. Reports each one once. */
  private skipUnknownType(file: string, type: string): boolean {
    if ((Object.values(FileType) as string[]).includes(type)) return false;

    this.reportUnknown("file type", file, type, file);

    return true;
  }

  private reportUnknown(what: string, id: string, value: string, doc?: string): void {
    const message = this.unknown.note(what, id, value);

    if (!message) return;

    this.log(message);
    this.audit("error", { doc, message });
    this.o.notice?.(message);
  }

  /** Queues an encrypted event for the shared audit log. A failure never blocks sync. */
  audit(auditKind: AuditKind, auditFields: AuditFields): void {
    this.auditQueue.push({ kind: auditKind, payload: sealAudit(this.o.codec, auditFields, this.o.appVersion) });

    if (this.auditQueue.length > AUDIT_QUEUE_LIMIT)
      this.auditQueue.splice(0, this.auditQueue.length - AUDIT_QUEUE_LIMIT);

    this.background("audit flush", this.flushAudit());
  }

  private async flushAudit(): Promise<void> {
    if (this.auditFlushing) return;

    this.auditFlushing = true;

    try {
      while (this.auditQueue.length && this.transport.connected) {
        const queued = this.auditQueue[0];

        await this.transport.request({ "t": "audit_put", kind: queued.kind, payload: queued.payload });
        this.auditQueue.shift();
      }
    } catch {
    } finally {
      this.auditFlushing = false;
    }
  }

  /** Reads the newest rows of the shared audit log from the server and decrypts them. */
  async auditLog(limit = 500): Promise<AuditEntry[]> {
    const auditReply = expectReply(
      await this.transport.request({ "t": "audit_pull", after: 0, limit }),
      "audit",
      "audit pull failed",
    );
    const rows = auditReply.rows.filter((row) => {
      if (isKnownKind(row.kind)) return true;

      this.reportUnknown("audit kind", String(row.id), row.kind);

      return false;
    });

    return openAudit(this.o.codec, rows, auditReply.devices).reverse();
  }

  private pathOf(id: string): string {
    return this.files.get(id)?.path ?? id;
  }

  activity(): ActivityEvent[] {
    return [...this.events].reverse();
  }

  summary(): EngineSummary {
    const unsynced = [...this.state.unpushedIds()].filter((id) => this.files.has(id)).length;

    let known = 0;

    for (const fileRecord of this.files.values()) if (!fileRecord.deleted) known++;

    return {
      status: this.status,
      working: this.state.conn.working.size,
      unsynced,
      known,
      lastSync: this.lastSync,
      lastError: this.lastError,
      failed: this.pendingFailures().length,
    };
  }

  private fileState(fileRecord: FileRec): FileState {
    const id = fileRecord.file;

    if (this.state.unpushedIds().has(id) || fileRecord.rev === 0) return "unpushed edits";

    if (isDocType(fileRecord.type) && !this.docs.has(id)) return "not loaded";

    return "synced";
  }

  private async versionsOf(
    path: string,
    fileRecord: FileRec,
  ): Promise<{ versions: VersionInfo[]; versionsError: string | null }> {
    if (!isDocType(fileRecord.type)) return { versions: [], versionsError: null };

    try {
      return { versions: await this.listVersions(path), versionsError: null };
    } catch (error) {
      return { versions: [], versionsError: (error as Error).message };
    }
  }

  async fileInfo(path: string): Promise<FileInfo | null> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return null;

    const id = fileRecord.file;
    const fileState = this.fileState(fileRecord);
    const { versions, versionsError } = await this.versionsOf(path, fileRecord);

    const events = this.activity()
      .filter((activityEvent) => activityEvent.path === fileRecord.path)
      .slice(0, FILE_EVENTS);

    return {
      path: fileRecord.path,
      type: fileRecord.type,
      state: fileState,
      cursor: this.state.doc(id).cursor ?? null,
      snapshot: this.state.doc(id).snapUpto ?? null,
      versions,
      versionsError,
      events,
    };
  }

  async currentText(path: string): Promise<string> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || !fileRecord.format || fileRecord.deleted) throw new Error(UNKNOWN_FILE);

    const docState = await this.loadDoc(fileRecord.file);

    return renderFile(docState.ydoc, fileRecord.format, null);
  }

  /** Reads the saved index records. Returns the files whose format changed. */
  private async loadRecords(kvStore: KV): Promise<string[]> {
    const reformatted: string[] = [];

    for (const [, storedRecord] of await kvStore.entries<FileRec>(PREFIX.INDEX)) {
      if (this.skipUnknownType(storedRecord.file, storedRecord.type)) continue;

      const format = formatFor(storedRecord.path, storedRecord.type);

      if (storedRecord.format !== format) reformatted.push(storedRecord.file);

      storedRecord.format = format;
      this.files.set(storedRecord.file, storedRecord);

      if (!storedRecord.deleted) this.byPathKey.set(storedRecord.pathKey, storedRecord.file);
    }

    return reformatted;
  }

  /** Reads the saved state of the engine from the local store. */
  private async loadState(kvStore: KV): Promise<void> {
    const reformatted = await this.loadRecords(kvStore);

    await this.state.load();

    // Without a cached stat, the scan reconciles these files with their new format.
    for (const id of reformatted) this.state.file(id).stat = undefined;

    await this.loadMeta(kvStore);
  }

  private async loadMeta(kvStore: KV): Promise<void> {
    this.indexRev = (await kvStore.get<number>(META.INDEX_REV)) ?? 0;
    this.enrolledAt = await kvStore.get<number>(META.ENROLLED_AT);

    if (this.enrolledAt === undefined && this.indexRev === 0) {
      this.enrolledAt = Date.now();
      await kvStore.set(META.ENROLLED_AT, this.enrolledAt);
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.loadState(this.o.kv);

    this.bundles.shared = (await this.bundles.readIds(this.bundles.sharedPath)) ?? new Set();
    this.bundles.enabled = (await this.bundles.readIds(this.bundles.enabledPath)) ?? new Set();
    await this.reloadSettings();

    if (this.indexRev > 0) this.ready = true;

    this.evictTimer = setInterval(() => this.background("evict", this.evictIdle()), EVICT_TICK_MS);
    this.transport.start();

    if (this.ready) this.background("scan", this.scan());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.epoch++;
    this.transport.stop();

    if (this.evictTimer) clearInterval(this.evictTimer);

    this.clearTimers();

    while (this.pendingPromises().length) await Promise.all(this.pendingPromises());

    this.clearTimers();

    for (const entry of this.state.entries.values()) entry.download = undefined;

    for (const docState of [...this.docs.values()]) {
      docState.bound?.handle.destroy();
      await this.unload(docState);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);

    this.timers.clear();
    this.localDeletes.clear();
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
    this.failIndexWaiters();

    for (const [, waiters] of this.state.conn.pullWaiters) for (const resolve of waiters) resolve(false);

    this.state.conn = new Connection();

    if (authFailed) {
      this.emit("error", { message: AUTH_FAILED });
      this.audit("error", { message: AUTH_FAILED });
    }

    this.emit("disconnect");

    if (!this.stopped) this.setStatus(authFailed ? "error" : "offline", authFailed ? "auth-failed" : undefined);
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

  lock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.catch(() => {});

    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });

    return next;
  }

  setLastHash(id: string, contentHash: string | undefined): void {
    if (contentHash !== undefined) {
      clearTimeout(this.timers.get("s:" + id));
      this.timers.delete("s:" + id);
    }

    this.state.setLastHash(id, contentHash);
  }

  /** Records the text that the file and the doc agree on. */
  private setContent(id: string, content: string): void {
    this.setLastHash(id, fastHash(content));

    if (this.keepsBase(this.files.get(id))) this.state.setBase(id, content);
  }

  /** The disk edit, plus what the doc got since the file was last written or read. */
  private async withRemoteChanges(
    fileRecord: FileRec,
    docState: DocState,
    format: Format,
    disk: string,
  ): Promise<string> {
    const base = this.keepsBase(fileRecord) ? await this.state.base(fileRecord.file) : undefined;
    const remote = renderFile(docState.ydoc, format, base ?? disk);

    return mergeDiskEdit(format, base, this.state.doc(fileRecord.file).lastHash, disk, remote) ?? disk;
  }

  private keepsBase(fileRecord: { type: FileType; format: Format | null } | undefined): boolean {
    return (
      fileRecord?.type === FileType.Note || fileRecord?.format === Format.Json || fileRecord?.format === Format.Yaml
    );
  }

  tag(path: string, content: string): void {
    this.tags.set(path, { hash: fastHash(content), until: Date.now() + SELF_WRITE_TTL_MS });
  }

  private selfOp(opKey: string): void {
    this.selfOps.set(opKey, Date.now() + SELF_WRITE_TTL_MS);
  }

  private consumeSelfOp(opKey: string): boolean {
    const until = this.selfOps.get(opKey);

    if (until === undefined) return false;

    this.selfOps.delete(opKey);

    return until > Date.now();
  }

  // ---------- documents ----------

  loadDoc(id: string): Promise<DocState> {
    const existing = this.docs.get(id);

    if (existing) {
      existing.last = Date.now();

      return existing.ready.then(() => existing);
    }

    const ydoc = new YDoc.Doc();
    const docState: DocState = {
      id,
      ydoc,
      persistence: null,
      ready: Promise.resolve(),
      last: Date.now(),
      bound: null,
      acked: EMPTY_SV,
      awareness: null,
      ver: 0,
      sentVer: 0,
      pushingDiff: false,
    };

    this.docs.set(id, docState);
    docState.ready = (async () => {
      const persistence = new IndexeddbPersistence(`${this.o.vaultId}:doc:${id}`, ydoc);

      await persistence.whenSynced;
      docState.persistence = persistence;
      docState.sentVer = this.state.doc(id).dirty ? -1 : 0;
      docState.acked = (await this.o.kv.get<Uint8Array>(PREFIX.STATE_VECTOR + id)) ?? EMPTY_SV;

      if (ydoc.store.clients.size === 0 && (this.state.doc(id).cursor ?? 0) > 0) {
        this.state.setCursor(id, 0);
        docState.acked = EMPTY_SV;
      }

      ydoc.on("update", (updateBytes: Uint8Array, origin: unknown) => this.onDocUpdate(docState, updateBytes, origin));
    })();

    return docState.ready.then(() => docState);
  }

  unload(docState: DocState): Promise<void> {
    return this.state.closeDoc(docState);
  }

  private async evictIdle(): Promise<void> {
    const limit = this.o.evictMs ?? EVICT_IDLE_MS;

    for (const docState of this.docs.values()) {
      if (
        docState.bound ||
        Date.now() - docState.last < limit ||
        this.locks.has(docState.id) ||
        this.timers.has("r:" + docState.id)
      )
        continue;

      if (this.dirtyUnpushed(docState)) continue;

      await this.unload(docState);
    }
  }

  private dirtyUnpushed(docState: DocState): boolean {
    const fileRecord = this.files.get(docState.id);

    return !!fileRecord && fileRecord.rev === 0;
  }

  private canPush(id: string): boolean {
    const fileRecord = this.files.get(id);

    return (
      this.transport.connected &&
      !!fileRecord &&
      fileRecord.rev > 0 &&
      this.state.file(id).pendingVer === undefined &&
      !this.state.file(id).noPush
    );
  }

  private onDocUpdate(docState: DocState, updateBytes: Uint8Array, origin: unknown): void {
    if (origin === REMOTE) {
      void this.state.setAcked(docState, svMerge(docState.acked, YDoc.encodeStateVectorFromUpdate(updateBytes)));

      return;
    }

    if (!LOCAL_ORIGINS.has(origin)) return;

    docState.ver++;
    void this.state.setDirty(docState.id, true);

    // An update holds only its own edit, so it confirms the doc only when the edits before it are confirmed.
    if (this.canPush(docState.id))
      this.background("push " + this.pathOf(docState.id), this.sendPush(docState, updateBytes, false));
  }

  private async sendPush(docState: DocState, updateBytes: Uint8Array, whole: boolean): Promise<void> {
    const covered = YDoc.encodeStateVectorFromUpdate(updateBytes);
    const ver = docState.ver;

    this.log("push", this.files.get(docState.id)?.path, updateBytes.length);
    const data = b64enc(this.o.codec.seal("update", docState.id, updateBytes));

    this.begin(docState.id);

    try {
      const pushReply = expectReply(
        await this.transport.request({ "t": "push", doc: docState.id, data }),
        "ack",
        "push failed",
      );

      if (whole || docState.sentVer >= ver - 1) this.confirm(docState, ver, covered);

      this.emit("push", { path: this.pathOf(docState.id), size: updateBytes.length, seq: pushReply.seq });
      this.noteSeq(docState.id, pushReply.seq!);
    } catch (error) {
      this.emit("error", { path: this.pathOf(docState.id), message: (error as Error).message });
      this.audit("error", { path: this.pathOf(docState.id), doc: docState.id, message: (error as Error).message });
    } finally {
      this.end(docState.id);
    }
  }

  private confirm(docState: DocState, ver: number, covered: Uint8Array): void {
    void this.state.setAcked(docState, svMerge(docState.acked, covered));
    docState.sentVer = Math.max(docState.sentVer, ver);

    if (docState.ver === docState.sentVer) void this.state.setDirty(docState.id, false);
  }

  private async pushDiff(docState: DocState): Promise<void> {
    if (!this.canPush(docState.id) || !this.state.doc(docState.id).dirty || docState.pushingDiff) return;

    docState.pushingDiff = true;

    try {
      await this.sendPush(docState, YDoc.encodeStateAsUpdate(docState.ydoc, docState.acked), true);
    } finally {
      docState.pushingDiff = false;
    }
  }

  private noteSeq(id: string, seq: number): void {
    if (seq === (this.state.doc(id).cursor ?? 0) + 1) this.state.setCursor(id, seq);

    const docState = this.docs.get(id);

    if (docState) this.maybeCompact(docState);
  }

  // ---------- inbound messages ----------

  private enqueue(serverMessage: ServerMessage): void {
    this.queueInbox("message " + serverMessage.t, () => this.handle(serverMessage));
  }

  private queueInbox(what: string, run: () => Promise<void>): void {
    this.inbox = this.inbox.then(run).catch((error) => this.log("handle error", error));
    this.background(what, this.inbox);
  }

  /** The index revision never passes a live entry that waits or a failed one, so a restart pulls it again.
   *  It moves through an own change only when it reached the rev before it. */
  private async bumpIndexRev(rev: number): Promise<void> {
    let next = Math.max(this.indexRev, rev);

    while (this.ownRevs.has(next + 1)) next++;

    this.indexRev = Math.max(
      this.indexRev,
      Math.min(next, this.failedRev - 1, ...this.liveBatch.map((entry) => entry.rev - 1)),
    );
    await this.o.kv.set(META.INDEX_REV, this.indexRev);
  }

  private async onIndex(indexMessage: ServerMsgOf<"index">): Promise<void> {
    if (!(await this.applyIndex(indexMessage.entries, indexMessage.rev, true))) return;

    this.indexCaughtUp = true;
    this.state.conn.indexWaiters.shift()?.(true);
  }

  /** A live delete waits for the next ones, so that the mass delete check sees them together. */
  private async onIndexEntry(entry: any): Promise<void> {
    if (!this.liveBatch.length && !this.deletesLive(entry))
      return void (await this.applyIndex([entry], entry.rev, this.indexCaughtUp));

    this.liveBatch.push(entry);
    this.startTimer("live-deletes", LIVE_DELETE_WAIT_MS, () =>
      this.queueInbox("live deletes", async () => void (await this.applyIndex([], 0, this.indexCaughtUp))),
    );
  }

  /** Applies the waiting live entries, then `entries`. The saved index rev moves only when `gapless`. Returns false when the user refused the deletes. */
  private async applyIndex(entries: any[], rev: number, gapless: boolean): Promise<boolean> {
    const held = this.liveBatch.length;
    const pulled = new Set(entries.map((entry) => entry.file));
    const all = [...this.liveBatch.filter((entry) => !pulled.has(entry.file)), ...entries];

    if (!(await this.guardRemoteDeletes(all))) return false;

    for (const entry of all) {
      try {
        await this.applyEntry(entry);
      } catch (error) {
        const message = "index entry failed: " + (error as Error).message;

        this.failedRev = Math.min(this.failedRev, entry.rev);
        this.log(message);
        this.emit("error", { path: this.pathOf(entry.file), message });
      }
    }

    this.liveBatch.splice(0, held);

    if (gapless) await this.bumpIndexRev(Math.max(rev, ...all.map((entry) => entry.rev)));

    return true;
  }

  /** Asks for the index. Resolves with false when no answer will come. */
  private requestIndex(after: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.transport.send({ "t": "index_pull", after })) return resolve(false);

      this.state.conn.indexWaiters.push(resolve);
    });
  }

  private failIndexWaiters(): void {
    for (const resolve of this.state.conn.indexWaiters.splice(0)) resolve(false);
  }

  private async handle(serverMessage: ServerMessage): Promise<void> {
    switch (serverMessage.t) {
      case "index":
        await this.onIndex(serverMessage);
        break;
      case "index_entry":
        await this.onIndexEntry(serverMessage.entry);
        break;
      case "update":
      case "snapshot":
        await this.applyRemote(serverMessage);
        break;
      case "synced":
        await this.onSynced(serverMessage.doc, serverMessage.seq, serverMessage.after);
        break;
      case "awareness":
        await this.onAwareness(serverMessage);
        break;
      case "error":
        this.log("server error", serverMessage.message);
        this.emit("error", { message: serverMessage.message });
        break;
    }
  }

  private advanceCursor(match: { t: string; doc: string; seq?: number; upto?: number }): void {
    const cur = this.state.doc(match.doc).cursor ?? 0;

    if (match.t === "snapshot") {
      this.state.setCursor(match.doc, match.upto!);
      this.state.setSnap(match.doc, match.upto!);
    } else if (match.seq === cur + 1) {
      this.state.setCursor(match.doc, match.seq!);
    } else if (match.seq! > cur + 1 && !this.state.conn.pulling.has(match.doc)) {
      this.background("pull " + this.pathOf(match.doc), this.pullDoc(match.doc));
    }
  }

  /** Puts sealed remote bytes into the doc and returns their size. A doc that cannot take them is broken until a snapshot applies. */
  private applyRemoteBytes(docState: DocState, kind: "update" | "snapshot", data: string): number {
    let plain: Uint8Array;

    try {
      plain = this.o.codec.open(kind, docState.id, b64dec(data));
      YDoc.applyUpdate(docState.ydoc, plain, REMOTE);
    } catch (error) {
      this.state.doc(docState.id).broken = true;

      throw error;
    }

    if (kind === "snapshot") this.state.doc(docState.id).broken = false;

    return plain.length;
  }

  private async applyRemote(match: {
    t: string;
    doc: string;
    seq?: number;
    upto?: number;
    data: string;
  }): Promise<void> {
    const fileRecord = this.files.get(match.doc);

    if (!fileRecord) return;

    const docState = await this.loadDoc(match.doc);
    let size: number;

    try {
      size = this.applyRemoteBytes(docState, match.t === "snapshot" ? "snapshot" : "update", match.data);
    } catch (error) {
      this.log("cannot apply", match.doc, error);
      this.emit("error", { path: fileRecord.path, message: `cannot apply ${match.t}: ${(error as Error).message}` });

      return;
    }

    this.log("remote", fileRecord.path, match.t, match.seq ?? match.upto);
    this.emit("pull", {
      path: fileRecord.path,
      size,
      seq: match.seq ?? match.upto,
      message: match.t === "snapshot" ? "snapshot" : undefined,
    });
    this.state.doc(match.doc).changed = true;
    this.advanceCursor(match);

    if (!this.state.conn.pulling.has(match.doc)) this.scheduleReconcile(match.doc);

    this.maybeCompact(docState);

    if (this.state.file(match.doc).loser) this.conflicts.retryCollision(match.doc);
  }

  /** A `seq` below the `after` of the pull means that the server lost updates (restored backup).
   *  A `seq` below the cursor only can also mean that a live update passed the answer of the pull. */
  private async moveCursorToSynced(doc: string, seq: number, after: number | undefined): Promise<void> {
    if (this.state.doc(doc).broken) return;

    const lost = after !== undefined && seq < after;

    this.state.setCursor(doc, lost ? seq : Math.max(seq, this.state.doc(doc).cursor ?? 0));

    if (!lost) return;

    const docState = await this.loadDoc(doc);

    await this.state.setAcked(docState, EMPTY_SV);
    await this.state.setDirty(doc, true);
    docState.sentVer = -1;
    this.background("push " + this.pathOf(doc), this.pushDiff(docState));
  }

  private async reconcileAfterSync(doc: string, seq: number, was: boolean): Promise<void> {
    const fileRecord = this.files.get(doc);

    if (!fileRecord || fileRecord.deleted) return;

    if (seq === 0 && this.state.doc(doc).lastHash === undefined) {
      this.startTimer("s:" + doc, NEW_DOC_RECONCILE_MS, () =>
        this.background("reconcile " + this.pathOf(doc), this.reconcile(doc)),
      );
    } else if (was || this.state.doc(doc).lastHash === undefined) {
      await this.reconcile(doc);
    }
  }

  startTimer(key: string, delayMs: number, run: () => void): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        run();
      }, delayMs),
    );
  }

  private async onSynced(doc: string, seq: number, after: number | undefined): Promise<void> {
    let synced = false;

    try {
      await this.moveCursorToSynced(doc, seq, after);
      this.state.conn.pulling.delete(doc);
      const was = this.state.doc(doc).changed;

      this.state.doc(doc).changed = false;

      await this.reconcileAfterSync(doc, seq, was);
      synced = true;
    } finally {
      const waiters = this.state.conn.pullWaiters.get(doc);

      this.state.conn.pulling.delete(doc);
      this.state.conn.pullWaiters.delete(doc);
      waiters?.forEach((resolve) => resolve(synced));
    }
  }

  pullDoc(id: string): Promise<boolean> {
    return new Promise((resolve) => {
      const list = this.state.conn.pullWaiters.get(id) ?? [];

      list.push(resolve);
      this.state.conn.pullWaiters.set(id, list);
      this.state.conn.pulling.add(id);

      const fail = () => {
        this.state.conn.pulling.delete(id);
        const waiters = this.state.conn.pullWaiters.get(id);

        this.state.conn.pullWaiters.delete(id);
        waiters?.forEach((resolve) => resolve(false));
      };

      this.loadDoc(id).then(() => {
        if (!this.state.conn.pulling.has(id)) return;

        const after = this.state.doc(id).cursor ?? 0;

        if (!this.transport.send({ "t": "pull", doc: id, after })) return fail();

        this.state.conn.pullsSent.set(id, [...(this.state.conn.pullsSent.get(id) ?? []), after]);
      }, fail);
    });
  }

  // ---------- resync ----------

  /** The server index is older than this device (restored backup): pull the whole index again. */
  private async resetIndexRev(): Promise<void> {
    this.log(
      "server index is older than this device or has a new epoch, pulling the whole index again",
      this.readyRev,
      this.indexRev,
    );
    this.indexRev = 0;
    await this.o.kv.set(META.INDEX_REV, 0);

    for (const fileRecord of this.files.values()) {
      fileRecord.rev = 0;
      await this.state.saveRec(fileRecord);

      if (fileRecord.deleted) await this.markIndexPending(fileRecord);
    }
  }

  /** Queues the live files that the server index does not have (rev 0, nothing queued yet), as if they were new. */
  private async queueUnknownFiles(): Promise<void> {
    for (const fileRecord of this.files.values()) {
      const entry = this.state.file(fileRecord.file);

      if (fileRecord.deleted || fileRecord.rev > 0 || entry.pendingVer !== undefined || entry.blobPending) continue;

      if (!(await this.o.fs.stat(fileRecord.path))) continue;

      if (!isDocType(fileRecord.type)) {
        await this.lock(fileRecord.file, async () => {
          if (await this.blobs.uploadBlob(fileRecord)) await this.markIndexPending(fileRecord);
        });
        continue;
      }

      if (this.state.doc(fileRecord.file).lastHash !== undefined) {
        const docState = await this.loadDoc(fileRecord.file);

        await this.state.setAcked(docState, EMPTY_SV);
        await this.state.setDirty(fileRecord.file, true);
        docState.sentVer = -1;
      }

      await this.markIndexPending(fileRecord);
    }
  }

  /** Checks the server epoch and asks for the index. Returns false when the server did not answer. */
  private async pullIndex(): Promise<boolean> {
    let epochChanged = false;

    if (this.readyEpoch !== null) {
      const stored = await this.o.kv.get<string>(META.EPOCH);

      epochChanged = stored !== undefined && stored !== this.readyEpoch;
    }

    if (epochChanged || (this.readyRev !== null && this.readyRev < this.indexRev)) await this.resetIndexRev();

    if (this.readyEpoch !== null) await this.o.kv.set(META.EPOCH, this.readyEpoch);

    return this.requestIndex(this.indexRev);
  }

  private auditUnpushed(): void {
    const unpushed = this.state.unpushedIds().size;

    if (unpushed > 0) this.audit("resync", { message: `${unpushed} unpushed files after reconnect` });
  }

  /** Sends what this device changed while it was offline. Returns false when the connection ended. */
  private async pushLocal(alive: () => boolean): Promise<boolean> {
    await this.sendPendingIndex();

    if (!alive()) return false;

    await this.blobs.flushBlobUploads();
    await this.scan();

    if (!alive()) return false;

    for (const id of this.state.dirtyIds()) {
      const fileRecord = this.files.get(id);

      if (!fileRecord || fileRecord.deleted) continue;

      await this.pushDiff(await this.loadDoc(id));
    }

    return alive();
  }

  private async resync(): Promise<void> {
    const epoch = ++this.epoch;
    const alive = () => epoch === this.epoch && !this.stopped;

    this.failedRev = Infinity;
    this.indexCaughtUp = false;
    this.ownRevs.clear();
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

      await this.blobs.downloadMissingBlobs(alive);
      await this.retryFailedDocs(alive);

      if (alive()) await this.bundles.ensureSharedPlugins();

      if (alive()) this.o.plugins?.caughtUp();
    } catch (error) {
      this.log("resync failed", error);
      this.emit("error", { message: "resync failed: " + (error as Error).message });
      this.audit("error", { message: "resync failed: " + (error as Error).message });
    } finally {
      this.end();
    }
  }

  /** A pull with nothing new does not write the file, so a failed note needs its own try. */
  private async retryFailedDocs(alive: () => boolean): Promise<void> {
    for (const failure of this.pendingFailures()) {
      const fileRecord = this.files.get(failure.file);

      if (alive() && fileRecord && isDocType(fileRecord.type)) await this.retryFailure(failure.file);
    }
  }

  private async pullAll(alive: () => boolean): Promise<void> {
    const recs = this.files.values().filter((fileRecord) => !fileRecord.deleted && isDocType(fileRecord.type));

    recs.sort(
      (fileRecord, otherRecord) => Number(this.docs.has(otherRecord.file)) - Number(this.docs.has(fileRecord.file)),
    );
    const batch = this.o.pullBatch ?? PULL_BATCH;

    for (let i = 0; i < recs.length && alive(); i += batch) {
      await Promise.all(recs.slice(i, i + batch).map((fileRecord) => this.pullDoc(fileRecord.file)));
    }
  }

  // ---------- index ----------

  private metaFor(fileRecord: FileRec): string {
    return b64enc(
      this.o.codec.seal(
        "meta",
        fileRecord.file,
        enc.encode(JSON.stringify({ path: fileRecord.path, dev: this.o.deviceName })),
      ),
    );
  }

  private async markIndexPending(fileRecord: FileRec): Promise<number> {
    await this.state.saveRec(fileRecord);
    const ver = (this.state.file(fileRecord.file).pendingVer ?? 0) + 1;

    await this.state.setPendingIndex(fileRecord.file, ver);

    return ver;
  }

  async putIndex(fileRecord: FileRec): Promise<void> {
    const ver = await this.markIndexPending(fileRecord);

    if (this.transport.connected) this.background("index put " + fileRecord.path, this.sendIndexPut(fileRecord, ver));
  }

  private async sendIndexPut(fileRecord: FileRec, ver: number): Promise<void> {
    this.begin(fileRecord.file);

    try {
      const putReply = await this.transport.request({
        "t": "index_put",
        entry: {
          file: fileRecord.file,
          type: fileRecord.type,
          path_key: fileRecord.pathKey,
          meta: this.metaFor(fileRecord),
          blob: fileRecord.blob,
          deleted: fileRecord.deleted,
        },
      });

      if (putReply.t === "reject") {
        await this.conflicts.onConflict(fileRecord, putReply.file);

        return;
      }

      await this.onIndexAck(fileRecord, ver, expectReply(putReply, "ack", "index put failed").rev!);
    } catch (error) {
      this.log("index put failed", error);
      this.emit("error", { path: fileRecord.path, message: "index put failed: " + (error as Error).message });
      this.audit("error", {
        path: fileRecord.path,
        doc: fileRecord.file,
        message: "index put failed: " + (error as Error).message,
      });
    } finally {
      this.end(fileRecord.file);
    }
  }

  private async onIndexAck(fileRecord: FileRec, ver: number, ackRev: number): Promise<void> {
    const cur = this.files.get(fileRecord.file);

    if (cur) {
      cur.rev = Math.max(cur.rev, ackRev);
      await this.state.saveRec(cur);
    }

    this.ownRevs.add(ackRev);
    await this.bumpIndexRev(this.indexRev);

    const plugin = this.bundles.pluginFile(fileRecord.path);

    if (plugin?.file === MANIFEST_FILE && !fileRecord.deleted) await this.o.kv.set(PREFIX.PREV_REV + plugin.id, ackRev);

    if (this.state.file(fileRecord.file).pendingVer === ver) await this.clearPendingIndex(fileRecord.file, ackRev);

    if (cur && !cur.deleted && isDocType(cur.type)) await this.pushDiff(await this.loadDoc(cur.file));
  }

  private async clearPendingIndex(file: string, ackRev: number): Promise<void> {
    await this.state.setPendingIndex(file, undefined);
    const deferred = this.state.file(file).deferred;

    this.state.file(file).deferred = undefined;

    if (deferred && deferred.rev > ackRev) this.queueInbox("deferred entry", () => this.applyEntry(deferred));
  }

  private async sendPendingIndex(): Promise<void> {
    const jobs: Promise<void>[] = [];

    for (const id of this.state.fileIds((entry) => entry.pendingVer !== undefined)) {
      const fileRecord = this.files.get(id);

      if (fileRecord) jobs.push(this.sendIndexPut(fileRecord, this.state.file(id).pendingVer!));
    }

    await Promise.all(jobs);
  }

  /** Moves a file on disk and in the index to `newPath`. */
  async moveRec(fileRecord: FileRec, newPath: string): Promise<void> {
    await this.renameLocal(fileRecord.path, newPath);
    this.setPath(fileRecord, newPath);
    await this.putIndex(fileRecord);
  }

  /** Changes the path of a record. */
  private setPath(fileRecord: FileRec, path: string): void {
    if (this.byPathKey.get(fileRecord.pathKey) === fileRecord.file) this.byPathKey.delete(fileRecord.pathKey);

    fileRecord.path = path;
    fileRecord.pathKey = this.o.codec.pathKey(path);
    fileRecord.format = formatFor(path, fileRecord.type);
    this.byPathKey.set(fileRecord.pathKey, fileRecord.file);
  }

  /** Makes the index entry of `id` known, from the server if needed. */
  async learnFile(id: string): Promise<void> {
    if (this.files.has(id)) return;

    await this.requestIndex(Math.max(0, this.indexRev - 1));
  }

  async uniquePath(path: string): Promise<string> {
    const folder = dirOf(path);
    const base = baseOf(path);
    const ext = extOf(base);
    const stem = ext ? base.slice(0, -(ext.length + 1)) : base;

    for (let copy = 1; ; copy++) {
      const candidate = `${folder ? folder + "/" : ""}${stem} (conflict ${this.o.deviceName}${copy > 1 ? " " + copy : ""})${ext ? "." + ext : ""}`;

      // A file without a record also takes a name.
      if (!this.byPathKey.has(this.o.codec.pathKey(candidate)) && !(await this.o.fs.stat(candidate))) return candidate;
    }
  }

  /** Moves the file at `path` to a free conflict name and logs why. `record` moves the file in the index too. */
  async moveToConflictCopy(
    path: string,
    why: string,
    to: { doc?: string; other?: string; pending?: boolean; record?: FileRec } = {},
  ): Promise<string> {
    const alt = await this.uniquePath(path);
    const message = `${why}, renamed from ${path}`;

    this.emit("conflict", { path: alt, message: to.other ? message : `renamed from ${path}`, pending: to.pending });
    this.audit("conflict", { path: alt, doc: to.doc, other: to.other, message });

    if (to.record) await this.moveRec(to.record, alt);
    else await this.renameLocal(path, alt);

    return alt;
  }

  /** Puts the keys of the file on disk into the shared document. The next reconcile writes the result to disk,
   *  also when a remote update arrives before it. */
  async mergeIntoDisk(fileRecord: FileRec): Promise<void> {
    if (!fileRecord.format || !(await this.o.fs.stat(fileRecord.path))) return;

    const disk = await this.o.fs.read(fileRecord.path);
    const docState = await this.loadDoc(fileRecord.file);
    const remote = renderFile(docState.ydoc, fileRecord.format, disk);
    const merged =
      fileRecord.path === this.bundles.sharedPath
        ? mergeIdLists(remote, disk)
        : mergeData(fileRecord.format, remote, disk);

    if (merged === null) return;

    if (!contentEqual(fileRecord.format, merged, remote) && !applyFile(docState.ydoc, fileRecord.format, merged, LOCAL))
      return;

    this.setContent(fileRecord.file, disk);
  }

  /** Called when a write was refused because the file changed since we read it. Adds the user's edit to the doc and writes the merge of both edits. */
  private async writeMerged(
    fileRecord: FileRec,
    docState: DocState,
    format: Format,
    disk: string,
    rendered: string,
  ): Promise<boolean> {
    if (!(await this.o.fs.stat(fileRecord.path))) return false;

    const ours = await this.o.fs.read(fileRecord.path);
    const merged = mergeChangedDuringWrite(format, disk, ours, rendered);

    if (!applyFile(docState.ydoc, format, merged, LOCAL)) return false;

    this.tag(fileRecord.path, merged);

    if (merged !== ours && !(await this.o.fs.write(fileRecord.path, merged, ours))) return false;

    this.setContent(fileRecord.file, merged);

    if (fileRecord.type === FileType.Config) this.o.plugins?.configWritten(fileRecord.path);

    this.settingsTouched(fileRecord.path);

    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (fileStat) this.state.setStat(fileRecord.file, fileStat);

    await this.pushDiff(docState);

    return true;
  }

  private liveCount(): number {
    let count = 0;

    for (const fileRecord of this.files.values()) if (!fileRecord.deleted) count++;

    return count;
  }

  /** Asks the user before many files are deleted. When refused, stops the sync and returns false. */
  private async massGuard(count: number, what: "remote deletes" | "local deletes"): Promise<boolean> {
    const total = Math.max(this.liveCount(), 1);

    if (!isMassDelete(this.o.massDelete(), count, total)) return true;

    if (!this.o.confirmMassDelete || (await this.o.confirmMassDelete(count, total, what))) return true;

    const message = `${what}: ${count} of ${total} files would be deleted. Stopped.`;

    this.emit("error", { message });
    this.audit("error", { message });
    this.stopped = true;
    this.epoch++;
    this.transport.stop();
    this.failIndexWaiters();
    this.setStatus("error", "mass-delete");

    return false;
  }

  private async guardRemoteDeletes(entries: any[]): Promise<boolean> {
    let count = 0;

    for (const entry of entries) if (await this.countsAsDelete(entry)) count++;

    return this.massGuard(count, "remote deletes");
  }

  /** True for a delete that waits, so that the mass delete check sees it with the next ones. */
  private deletesLive(entry: any): boolean {
    const old = this.files.get(entry.file);

    return !!entry.deleted && !!old && !old.deleted && this.remoteDeleteOf(old, entry.rev, false) === "remove";
  }

  private async countsAsDelete(entry: any): Promise<boolean> {
    if (!this.deletesLive(entry)) return false;

    const old = this.files.get(entry.file)!;
    // A file that cannot be read is not counted. The delete of it fails and runs again.
    const unsent = await this.unsentEdit(old).catch(() => true);

    return this.remoteDeleteOf(old, entry.rev, unsent) === "remove";
  }

  /** The decision for a delete of `old` at `rev`. The mass delete check counts with it, and the delete follows it. */
  private remoteDeleteOf(old: FileRec, rev: number, unsent: boolean): RemoteDelete {
    return remoteDelete({
      newer: rev > old.rev,
      synced: this.synced(old.path) && !this.bundles.leavesDeleted(old.path),
      pending: this.state.file(old.file).pendingVer !== undefined,
      known: isDocType(old.type)
        ? this.state.doc(old.file).lastHash !== undefined
        : !!this.state.file(old.file).blobState,
      unsent,
    });
  }

  private async unsentEdit(old: FileRec): Promise<boolean> {
    // A file that is gone from the disk has nothing to keep.
    if (!(await this.o.fs.stat(old.path))) return false;

    if (isDocType(old.type)) return this.docEditedLocally(old);

    if (old.type !== FileType.Blob) return false;

    // A file that was never synced here has content that the relay does not have.
    return !this.state.file(old.file).blobState || this.blobs.blobEditedLocally(old);
  }

  /** Decrypts an index entry into a record. Returns null when the entry cannot be read. */
  private parseEntry(entry: any): FileRec | null {
    if (this.skipUnknownType(entry.file, entry.type)) return null;

    let path: string;

    try {
      const meta = JSON.parse(dec.decode(this.o.codec.open("meta", entry.file, b64dec(entry.meta))));

      path = meta.path;

      if (typeof meta.dev === "string") this.state.file(entry.file).sender = meta.dev;
    } catch (error) {
      this.log("cannot decrypt index entry", entry.file, error);

      return null;
    }

    return {
      file: entry.file,
      type: entry.type,
      format: formatFor(path, entry.type),
      pathKey: entry.path_key,
      path,
      blob: entry.blob,
      deleted: entry.deleted,
      rev: entry.rev,
    };
  }

  /** A remote delete of a doc that was edited here: keep the local file with the doc text and upload it again. */
  private async keepEditedDoc(old: FileRec): Promise<void> {
    this.keptAfterDelete.add(old.path);
    this.state.setStat(old.file, null);
    const docState = await this.loadDoc(old.file);

    if (docState.bound) docState.bound.handle.destroy();

    // The disk text lacks the edits that are not sent yet, so the doc text goes to disk first.
    const disk = (await this.o.fs.stat(old.path)) ? await this.o.fs.read(old.path) : null;

    await this.renderToDisk(old, docState, old.format!, disk);
    this.setLastHash(old.file, undefined);

    this.debounceLocal(old.path);
  }

  private async onRemoteDelete(old: FileRec, rev: number): Promise<void> {
    const outcome = this.remoteDeleteOf(old, rev, await this.unsentEdit(old));

    void this.state.setDirty(old.file, false);

    // The CLI also forgets the content of a file that it leaves on the disk.
    if (outcome === "ignore") return this.forgetContent(old.file);

    if (outcome === "keep") return isDocType(old.type) ? this.keepEditedDoc(old) : this.blobs.keepEditedBlob(old);

    const plugin = this.bundles.pluginFile(old.path);

    if (plugin) return this.bundles.deletePluginFile(old, plugin.id);

    this.emit("delete", { path: old.path, message: "remote" });
    await this.removeLocal(old, true);
  }

  private async onRemoteRename(old: FileRec, fileRecord: FileRec): Promise<void> {
    this.emit("rename", { path: fileRecord.path, message: `from ${old.path}` });
    await this.renameOnto(old, fileRecord.path);
    this.selfOp("del:" + old.path);

    try {
      await this.o.fs.pruneEmptyDirs(old.path);
    } catch (error) {
      this.log("prune failed", old.path, error);
    }
  }

  /** Keeps the entry for later when this device has an index change of the file that is not sent yet. */
  private deferEntry(entry: any): boolean {
    const file = this.state.file(entry.file);

    if (file.pendingVer === undefined) return false;

    if (!file.deferred || entry.rev > file.deferred.rev) file.deferred = entry;

    return true;
  }

  /** An unsent rename keeps its path and takes the content that another device gave the attachment. */
  private async takeRemoteBlob(entry: any): Promise<void> {
    const fileRecord = this.files.get(entry.file);

    if (
      !fileRecord ||
      fileRecord.type !== FileType.Blob ||
      fileRecord.deleted ||
      entry.deleted ||
      entry.rev <= fileRecord.rev
    )
      return;

    if (!entry.blob || entry.blob === fileRecord.blob) return;

    fileRecord.blob = entry.blob;
    fileRecord.rev = entry.rev;
    await this.state.saveRec(fileRecord);
    await this.blobs.onRemoteBlob(fileRecord);
  }

  private async applyToPrevious(old: FileRec | undefined, fileRecord: FileRec): Promise<void> {
    if (!old || old.deleted) return;

    if (fileRecord.deleted) await this.onRemoteDelete(old, fileRecord.rev);
    else await this.onRemoteChange(old, fileRecord);

    if (this.byPathKey.get(old.pathKey) === old.file) this.byPathKey.delete(old.pathKey);
  }

  private async onRemoteChange(old: FileRec, fileRecord: FileRec): Promise<void> {
    if (isDocType(old.type) !== isDocType(fileRecord.type))
      await this.lock(old.file, () => this.receiveConversion(old, fileRecord));

    if (old.path !== fileRecord.path) await this.onRemoteRename(old, fileRecord);
  }

  /** Stores the record. Returns the other file that holds the same path, if any. */
  private async installRec(fileRecord: FileRec): Promise<FileRec | undefined> {
    const holderId = fileRecord.deleted ? undefined : this.byPathKey.get(fileRecord.pathKey);
    const holder = holderId && holderId !== fileRecord.file ? this.files.get(holderId) : undefined;

    this.files.set(fileRecord.file, fileRecord);

    if (!fileRecord.deleted) this.byPathKey.set(fileRecord.pathKey, fileRecord.file);

    if (fileRecord.deleted) await this.conflicts.clearConflictsOf(fileRecord.file);

    await this.state.saveRec(fileRecord);

    return holder;
  }

  /** Applies the entry to the record that it replaces. Returns false when a rename failed. */
  private async applyOrKeep(old: FileRec | undefined, fileRecord: FileRec, rev: number): Promise<boolean> {
    try {
      await this.applyToPrevious(old, fileRecord);
    } catch (error) {
      if (!(error instanceof RenameFailed)) throw error;

      // The record keeps its old path, and the index rev stays below the entry, so the next pull retries.
      this.failedRev = Math.min(this.failedRev, rev);
      this.fileFailed(fileRecord.file, error);
      this.audit("error", { path: old!.path, doc: fileRecord.file, message: error.message });

      return false;
    }

    if (this.state.file(fileRecord.file).failure?.startsWith(RENAME_FAILED)) this.clearFailure(fileRecord.file);

    return true;
  }

  private async applyEntry(entry: any): Promise<void> {
    if (this.deferEntry(entry)) return this.takeRemoteBlob(entry);

    const old = this.files.get(entry.file);

    if (old && entry.rev <= old.rev) return;

    const fileRecord = this.parseEntry(entry);

    if (!fileRecord) return;

    if (!(await this.applyOrKeep(old, fileRecord, entry.rev))) return;

    const collided = this.conflicts.startCollision(await this.installRec(fileRecord), fileRecord);

    if (fileRecord.deleted) return;

    if (!old || old.deleted) this.emit("create", { path: fileRecord.path, message: "remote" });

    if (collided) return;

    await this.afterApply(fileRecord, old);
  }

  private async afterApply(fileRecord: FileRec, old: FileRec | undefined): Promise<void> {
    if (!isDocType(fileRecord.type)) return this.blobs.onRemoteBlob(fileRecord);

    if ((!old || old.deleted || !isDocType(old.type)) && this.transport.connected)
      this.background("pull " + fileRecord.path, this.pullDoc(fileRecord.file));
  }

  private async docEditedLocally(fileRecord: FileRec): Promise<boolean> {
    if (this.state.doc(fileRecord.file).dirty) return true;

    if (!(await this.o.fs.stat(fileRecord.path))) return false;

    return fastHash(await this.o.fs.read(fileRecord.path)) !== this.state.doc(fileRecord.file).lastHash;
  }

  /** With `strict`, a file that cannot be removed throws, so that the caller tries again. */
  async removeLocal(fileRecord: FileRec, strict = false): Promise<void> {
    this.selfOp("del:" + fileRecord.path);

    try {
      if (await this.o.fs.stat(fileRecord.path)) await this.o.fs.remove(fileRecord.path);

      await this.o.fs.pruneEmptyDirs(fileRecord.path);
    } catch (error) {
      if (strict && (await this.o.fs.stat(fileRecord.path))) throw error;

      this.log("remove failed", fileRecord.path, error);
    }

    const docState = this.docs.get(fileRecord.file);

    if (docState?.bound) docState.bound.handle.destroy();

    this.forgetContent(fileRecord.file);
  }

  /** Forgets what this device knows of the content of a file. */
  private forgetContent(id: string): void {
    this.setLastHash(id, undefined);
    this.state.setStat(id, null);
    this.state.setBlobState(id, null);
    this.state.markBlobPending(id, false);
  }

  async renameLocal(from: string, to: string): Promise<void> {
    try {
      await this.renameFile(from, to);
    } catch (error) {
      this.log(RENAME_FAILED, from, to, error);
    }
  }

  private async renameFile(from: string, to: string): Promise<void> {
    this.selfOp(`mv:${from}>${to}`);

    try {
      if (await this.o.fs.stat(from)) await this.o.fs.rename(from, to);
    } catch (error) {
      throw new RenameFailed(`${RENAME_FAILED}: ${(error as Error).message}`);
    }
  }

  /** Renames for a remote change. Another file at `to` follows the rules for two files on one path first. */
  private async renameOnto(old: FileRec, to: string): Promise<void> {
    const toKey = this.o.codec.pathKey(to);
    const holder = this.otherAt(toKey, old.file);
    const { input, merged } = await this.renameInput(old, to, holder);

    switch (renameChange(input)) {
      case "replace":
        await this.removeTarget(to, holder);
        break;
      case "stepAside":
        await this.stepAside(holder!);
        break;
      case "merge":
        await this.removeTarget(to, holder);
        await this.renameFile(old.path, to);
        await this.o.fs.write(to, merged!);

        return;
      case "aside":
        await this.moveAside(old, to, holder);
        break;
    }

    await this.renameFile(old.path, to);
  }

  /** What the rename decision needs to know, and the merged text when the two files merge. */
  private async renameInput(
    old: FileRec,
    to: string,
    holder: FileRec | undefined,
  ): Promise<{ input: RenameChangeInput; merged: string | null }> {
    const target =
      this.o.codec.pathKey(to) !== old.pathKey && !!(await this.o.fs.stat(to)) && !!(await this.o.fs.stat(old.path));
    // A synced holder is not a clash: the server has one file per path, so its own entry moves or deletes it.
    const synced = !!holder && holder.rev > 0 && this.state.file(holder.file).pendingVer === undefined;
    const same = target && (await this.sameBytesOrContent(old, to));
    const merged = target && !same ? await this.mergedOnto(old, to) : null;

    return { input: { target, same, synced, merges: merged !== null }, merged };
  }

  private otherAt(pathKey: string, file: string): FileRec | undefined {
    const id = this.byPathKey.get(pathKey);
    const found = id && id !== file ? this.files.get(id) : undefined;

    return found && !found.deleted ? found : undefined;
  }

  private async removeTarget(to: string, holder: FileRec | undefined): Promise<void> {
    this.selfOp("del:" + to);
    await this.o.fs.remove(to);

    if (holder) await this.dropHolder(holder);
  }

  /** Moves a synced file to a free name on this device only. */
  private async stepAside(holder: FileRec): Promise<void> {
    await this.lock(holder.file, async () => {
      const alt = await this.uniquePath(holder.path);

      await this.renameFile(holder.path, alt);
      this.setPath(holder, alt);
      await this.state.saveRec(holder);
    });
  }

  private async sameBytesOrContent(old: FileRec, to: string): Promise<boolean> {
    const theirs = await this.o.fs.readBinary(old.path);
    const mine = await this.o.fs.readBinary(to);

    if (theirs.length === mine.length && theirs.every((byte, at) => byte === mine[at])) return true;

    const format = formatFor(to, old.type);

    if (!format) return false;

    const theirText = await this.comparedText(old.path);
    const myText = await this.comparedText(to);

    return theirText !== null && myText !== null && contentEqual(format, theirText, myText);
  }

  /** The text of a file that can be compared or merged by its values. Null when it is not UTF-8, when it has a byte
   *  order mark, which the parsers of the two clients read differently, or a number of 16 digits or more, which a
   *  JavaScript number cannot hold exactly. */
  private async comparedText(path: string): Promise<string | null> {
    const bytes = await this.o.fs.readBinary(path);

    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

      return /^\uFEFF|\d{16}/.test(text) ? null : text;
    } catch {
      return null;
    }
  }

  /** The keys of both files, for data and config files. Null when the two do not merge. */
  private async mergedOnto(old: FileRec, to: string): Promise<string | null> {
    const format = formatFor(to, old.type);

    if (!format || (old.type !== FileType.Data && old.type !== FileType.Config)) return null;

    const theirs = await this.comparedText(old.path);
    const mine = await this.comparedText(to);

    if (theirs === null || mine === null) return null;

    return to === this.bundles.sharedPath ? mergeIdLists(theirs, mine) : mergeData(format, theirs, mine);
  }

  /** Forgets a local file whose content the renamed file takes over. */
  private async dropHolder(holder: FileRec): Promise<void> {
    await this.lock(holder.file, async () => {
      const docState = this.docs.get(holder.file);

      if (holder.rev > 0) {
        this.background("delete " + holder.path, this.tombstone(holder));
      } else {
        holder.deleted = true;
        await this.state.forget(holder.file);
      }

      if (docState) await this.unload(docState);
    });
  }

  private async moveAside(old: FileRec, to: string, holder: FileRec | undefined): Promise<void> {
    // The path of the record can differ from `to` in case.
    const from = holder?.path ?? to;
    const alt = await this.uniquePath(from);
    const message = `same path as another file, renamed from ${from}`;

    this.emit("conflict", { path: alt, message, pending: !!holder && holder.type !== FileType.Blob });
    this.audit("conflict", { path: alt, doc: holder?.file, other: old.file, message });

    // A file that was never synced uploads as a new file under its new name.
    if (!holder) {
      await this.renameFile(from, alt);
      this.debounceLocal(alt);

      return;
    }

    await this.lock(holder.file, async () => {
      await this.renameFile(from, alt);
      this.setPath(holder, alt);
      this.background("index " + alt, this.putIndex(holder));

      if (holder.type !== FileType.Blob)
        await this.conflicts.addConflict({ file: holder.file, other: old.file, origPath: to, kind: "text" });
    });
  }

  // ---------- local file events ----------

  /** Reads the synced settings again. Returns true when a value changed. */
  private async reloadSettings(): Promise<boolean> {
    const store = this.o.vaultSettings;
    const changed = await store.reload(this.o.fs);

    if (store.problem) this.emit("error", { path: store.path, message: store.problem });

    return changed;
  }

  /** After a write or a delete of a file: a change of the synced settings starts a scan. */
  private settingsTouched(path: string): void {
    if (path !== this.o.vaultSettings.path) return;

    const reloaded = this.reloadSettings().then(async (changed) => {
      if (changed && this.active()) await this.scan();
    });

    this.background("synced settings", reloaded);
  }

  notifyModified(path: string): void {
    this.settingsTouched(path);
    const tag = this.tags.get(path);

    if (tag && tag.until > Date.now()) {
      const compare = this.o.fs.read(path).then(
        (diskText) => {
          if (fastHash(diskText) !== tag.hash) this.debounceLocal(path);
        },
        () => this.debounceLocal(path),
      );

      this.background("compare " + path, compare);

      return;
    }

    this.debounceLocal(path);
  }

  notifyCreated(path: string): void {
    this.notifyModified(path);
  }

  notifyDeleted(path: string): void {
    this.settingsTouched(path);

    if (this.consumeSelfOp("del:" + path)) return;

    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return;

    this.localDeletes.set(fileRecord.file, fileRecord);
    this.startTimer("local-deletes", LIVE_DELETE_WAIT_MS, () => this.background("deletes", this.sendLocalDeletes()));
  }

  private async sendLocalDeletes(): Promise<void> {
    this.timers.delete("local-deletes");
    const waiting = [...this.localDeletes.values()];
    const synced: FileRec[] = [];

    for (const fileRecord of waiting)
      if (!fileRecord.deleted && !(await this.o.fs.stat(fileRecord.path)) && !this.skipExcluded(fileRecord))
        synced.push(fileRecord);

    if (!(await this.massGuard(synced.length, "local deletes"))) return;

    for (const fileRecord of waiting) this.localDeletes.delete(fileRecord.file);

    for (const fileRecord of synced)
      await this.lock(fileRecord.file, async () => {
        if (!(await this.o.fs.stat(fileRecord.path))) await this.localDeleted(fileRecord);
      });
  }

  /** True for a file whose local delete does not reach the other devices: a path that does not sync here, or a
   *  bundle file of a plugin that does not run here. For the bundle file it forgets the local copy, so that the
   *  next `applyBundle` downloads it again. */
  private skipExcluded(fileRecord: FileRec): boolean {
    const plugin = this.bundles.pluginFile(fileRecord.path);

    if (!plugin || this.o.settings().pluginRuns(plugin.id)) return !this.synced(fileRecord.path);

    this.state.setBlobState(fileRecord.file, null);
    this.state.setStat(fileRecord.file, null);

    return true;
  }

  notifyRenamed(from: string, to: string): void {
    if (this.consumeSelfOp(`mv:${from}>${to}`)) return;

    const renamed = (async () => {
      const fileRecord = this.recByPath(from);

      if (!fileRecord || fileRecord.deleted) return this.notifyModified(to);

      const classified = classify(to, this.o.settings());

      await this.lock(fileRecord.file, async () => {
        if (!classified) return void (this.skipExcluded(fileRecord) || (await this.localDeleted(fileRecord)));

        if (!this.keepsType(fileRecord, to)) {
          await this.localDeleted(fileRecord);

          return this.debounceLocal(to);
        }

        await this.renameRec(fileRecord, { path: to });
      });
    })();

    this.background("rename " + to, renamed);
  }

  debounceLocal(path: string): void {
    const pendingKey = "p:" + path;
    const timeout = this.timers.get(pendingKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      pendingKey,
      setTimeout(
        () => {
          this.timers.delete(pendingKey);
          this.background("local change " + path, this.localChanged(path));
        },
        this.bundles.pluginFile(path) ? (this.o.pluginQuietMs ?? PLUGIN_QUIET_MS) : (this.o.quietMs ?? LOCAL_QUIET_MS),
      ),
    );
  }

  /** Two files on disk whose names differ only in case. */
  private async isFoldedClash(fileRecord: FileRec | undefined, path: string): Promise<boolean> {
    if (!fileRecord || fileRecord.deleted || fileRecord.path === path) return false;

    return !!(await this.o.fs.stat(path)) && !!(await this.o.fs.stat(fileRecord.path));
  }

  private active(): boolean {
    return !this.stopped && this.ready;
  }

  private async localChanged(path: string): Promise<void> {
    if (path === this.bundles.enabledPath && !this.stopped) return this.bundles.enabledWritten();

    const classified = await this.classifyPath(path);

    if (!classified || !this.active()) return;

    const plugin = this.bundles.pluginFile(path);

    if (plugin) return this.bundles.scheduleUpload(plugin.id);

    const known = this.recByPath(path);

    if (known && !known.deleted && known.path === path) return this.reconcile(known.file);

    await this.betweenScans(() => this.localFound(path, classified));
  }

  /** A change at a path that no live record names. */
  private async localFound(path: string, classified: { type: FileType; format: Format | null }): Promise<void> {
    if (!this.active()) return;

    // A new file can be the other half of a move, so the waiting deletes go first.
    if (this.localDeletes.size) return this.debounceLocal(path);

    const fileRecord = this.recByPath(path);

    if (await this.isFoldedClash(fileRecord, path))
      return this.createFoldedName(path, classified.type, classified.format);

    if (fileRecord && !fileRecord.deleted) return this.reconcile(fileRecord.file);

    if (!(await this.o.fs.stat(path))) return;

    await this.createLocal(path, classified.type, classified.format);
  }

  async localDeleted(fileRecord: FileRec): Promise<void> {
    this.emit("delete", { path: fileRecord.path, message: "local" });
    this.audit("delete", { path: fileRecord.path, doc: fileRecord.file, message: "local", origin: "local" });
    await this.tombstone(fileRecord);
  }

  /** Marks the file deleted and sends the delete to the server. */
  async tombstone(fileRecord: FileRec): Promise<void> {
    fileRecord.deleted = true;
    this.docs.get(fileRecord.file)?.bound?.handle.destroy();
    await this.conflicts.clearConflictsOf(fileRecord.file);
    void this.state.setDirty(fileRecord.file, false);

    if (this.byPathKey.get(fileRecord.pathKey) === fileRecord.file) this.byPathKey.delete(fileRecord.pathKey);

    this.forgetContent(fileRecord.file);
    await this.putIndex(fileRecord);
  }

  private async createFoldedName(path: string, type: FileType, format: Format | null): Promise<void> {
    const alt = await this.moveToConflictCopy(path, "name differs only in case");

    await this.createLocal(alt, type, format);
  }

  async createLocal(path: string, type: FileType, format: Format | null): Promise<void> {
    if (await this.bundles.isUnsyncedPluginFile(path)) return;

    const kept = this.keptAfterDelete.delete(path);
    const old = kept ? null : await this.oldCopy(path, type, format);

    if (old?.kind === "ask") return this.rememberOldCopy(path, old.file, type, format);

    if (old) return this.removeOldCopy(path, old);

    await this.registerLocal(path, type, format);
  }

  private rememberOldCopy(path: string, file: string, type: FileType, format: Format | null): void {
    if (this.pendingOld.has(path)) return;

    this.pendingOld.set(path, { file, type, format });
    this.emit("conflict", { path, message: "may be an old copy of a deleted file", pending: true, oldCopy: true });
  }

  private async registerLocal(path: string, type: FileType, format: Format | null): Promise<void> {
    const id = newFileId();
    const fileRecord: FileRec = {
      file: id,
      type,
      format,
      pathKey: this.o.codec.pathKey(path),
      path,
      blob: null,
      deleted: false,
      rev: 0,
    };

    this.files.set(id, fileRecord);
    const held = this.byPathKey.get(fileRecord.pathKey);

    if (!held || !this.files.get(held) || this.files.get(held)!.deleted) this.byPathKey.set(fileRecord.pathKey, id);

    let ok = true;

    // Take the lock before the first await: a reconcile of this file must find its content.
    await this.lock(id, async () => {
      await this.state.saveRec(fileRecord);
      this.state.setCursor(id, 0);
      ok = await this.loadNewContent(fileRecord, path, format);
    });

    if (!ok) return;

    this.emit("create", { path, size: (await this.o.fs.stat(path))?.size, message: "local" });
    await this.putIndex(fileRecord);
  }

  /** Puts the content of a new local file into its doc, or uploads the blob. Returns false when the upload failed or the note does not parse. */
  private async loadNewContent(fileRecord: FileRec, path: string, format: Format | null): Promise<boolean> {
    if (!isDocType(fileRecord.type)) return this.blobs.uploadBlob(fileRecord);

    const raw = await this.o.fs.read(path);
    const docState = await this.loadDoc(fileRecord.file);

    if (!applyFile(docState.ydoc, format!, raw, LOCAL)) return false;

    this.setContent(fileRecord.file, raw);
    const fileStat = await this.o.fs.stat(path);

    if (fileStat) this.state.setStat(fileRecord.file, fileStat);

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
    const fileStat = await this.o.fs.stat(path);

    if (!fileStat || fileStat.size === 0) return null;

    const doc = isDocType(type);
    const candidates = await this.oldCopyCandidates(path, type, fileStat.mtime);

    if (!candidates.length) return null;

    const fmt = format ?? Format.Text;
    const disk = doc ? await this.o.fs.read(path) : "";
    const plain = doc ? "" : await sha256Hex(await this.o.fs.readBinary(path));

    for (const fileRecord of candidates) {
      if (!(await this.candidateMatches(fileRecord, fmt, disk, plain))) continue;

      return fileRecord.deleted
        ? { kind: "ask", file: fileRecord.file }
        : { kind: "moved", file: fileRecord.file, to: fileRecord.path };
    }

    return null;
  }

  /** The records a new local file may be an old copy of. Live records come after the deleted ones. */
  private async oldCopyCandidates(path: string, type: FileType, mtime: number): Promise<FileRec[]> {
    const pathKey = this.o.codec.pathKey(path);
    const candidates: FileRec[] = [];

    for (const fileRecord of this.files.values()) {
      if (fileRecord.type !== type) continue;

      const match = fileRecord.deleted
        ? this.deletedMatches(fileRecord, pathKey, mtime)
        : await this.movedMatches(fileRecord, path);

      if (match) candidates.push(fileRecord);
    }

    return candidates.sort((fileRecord, otherRecord) => Number(fileRecord.deleted) - Number(otherRecord.deleted));
  }

  /** A deleted record at the same path, from before this device saw the local file. */
  private deletedMatches(fileRecord: FileRec, pathKey: string, mtime: number): boolean {
    const seenAt = this.state.file(fileRecord.file).seenAt;
    const since = seenAt !== undefined && seenAt > 0 ? seenAt : this.enrolledAt;

    if (since !== undefined && mtime > since) return false;

    return fileRecord.pathKey === pathKey;
  }

  /** A live record at another path whose file is gone here. */
  private async movedMatches(fileRecord: FileRec, path: string): Promise<boolean> {
    if (fileRecord.path === path) return false;

    if (!isDocType(fileRecord.type) && baseOf(fileRecord.path) !== baseOf(path)) return false;

    return !(await this.o.fs.stat(fileRecord.path));
  }

  private async candidateMatches(fileRecord: FileRec, fmt: Format, disk: string, plain: string): Promise<boolean> {
    if (!isDocType(fileRecord.type)) {
      const blobBytes = await this.blobs.tryDownloadAttachment(fileRecord);

      return !!blobBytes && (await sha256Hex(blobBytes)) === plain;
    }

    if (this.state.doc(fileRecord.file).cursor === undefined) await this.pullDoc(fileRecord.file);

    const docState = await this.loadDoc(fileRecord.file);

    return (
      this.state.doc(fileRecord.file).cursor !== undefined &&
      contentEqual(fmt, renderFile(docState.ydoc, fmt, disk), disk)
    );
  }

  private renamedInScan = new Set<string>();

  /** Matches new files to missing records by content hash. A match is a rename done while the plugin was off. Returns the paths it handled. */
  private async matchRenames(
    fresh: { path: string; type: FileType; format: Format | null }[],
    missing: FileRec[],
  ): Promise<Set<string>> {
    const handled = new Set<string>();

    if (!fresh.length || !missing.length) return handled;

    const byHash = this.recordsByHash(missing);

    if (!byHash.size) return handled;

    for (const file of fresh) {
      try {
        const fileRecord = await this.takeRenameMatch(byHash, file);

        if (!fileRecord) continue;

        await this.lock(fileRecord.file, () => this.renameRec(fileRecord, file));
        handled.add(file.path);
        this.renamedInScan.add(fileRecord.file);
      } catch (error) {
        this.log("rename match failed", file.path, error);
      }
    }

    return handled;
  }

  /** The missing record with the content of the fresh file. Looks for the type by size and the type by path. */
  private async takeRenameMatch(
    byHash: Map<string, FileRec[]>,
    file: { path: string; type: FileType },
  ): Promise<FileRec | undefined> {
    const byPath = classify(file.path, this.o.settings())?.type ?? file.type;

    for (const type of new Set([file.type, byPath])) {
      const contentHash = isDocType(type)
        ? fastHash(await this.o.fs.read(file.path))
        : await sha256Hex(await this.o.fs.readBinary(file.path));
      const list = byHash.get(type + ":" + contentHash) ?? [];
      const found = list.findIndex((fileRecord) => this.keepsType(fileRecord, file.path));

      if (found >= 0) return list.splice(found, 1)[0];
    }
  }

  private recordsByHash(missing: FileRec[]): Map<string, FileRec[]> {
    const byHash = new Map<string, FileRec[]>();

    for (const fileRecord of missing) {
      const contentHash = isDocType(fileRecord.type)
        ? this.state.doc(fileRecord.file).lastHash
        : this.state.file(fileRecord.file).blobState?.plain;

      if (!contentHash) continue;

      const cacheKey = fileRecord.type + ":" + contentHash;

      byHash.set(cacheKey, [...(byHash.get(cacheKey) ?? []), fileRecord]);
    }

    return byHash;
  }

  private async renameRec(fileRecord: FileRec, file: { path: string }): Promise<void> {
    this.emit("rename", { path: file.path, message: `from ${fileRecord.path}` });
    this.audit("rename", { path: file.path, doc: fileRecord.file, message: `from ${fileRecord.path}` });
    this.setPath(fileRecord, file.path);
    await this.putIndex(fileRecord);

    // The upload of the old path did not happen, and nothing else starts it before the next connect.
    if (this.state.file(fileRecord.file).blobPending) await this.blobs.sendPending(fileRecord);
  }

  /** Reconciles one file of a scan whose record is live. */
  private async scanKnown(
    fileRecord: FileRec,
    path: string,
    cell: { type: FileType; format: Format | null },
    paths: string[],
  ): Promise<void> {
    if (fileRecord.path !== path && paths.includes(fileRecord.path))
      return this.createFoldedName(path, cell.type, cell.format);

    const fileStat = await this.o.fs.stat(path);
    const cached = this.state.file(fileRecord.file).stat;
    const known = isDocType(fileRecord.type)
      ? this.state.doc(fileRecord.file).lastHash !== undefined
      : !!this.state.file(fileRecord.file).blobState;

    if (fileStat && cached && cached.mtime === fileStat.mtime && cached.size === fileStat.size && known) return;

    await this.reconcile(fileRecord.file);
  }

  /** Reconciles the files that have a record. Returns the new files, the paths seen and the plugin bundles found. */
  private async scanPaths(paths: string[]): Promise<{ seen: Set<string>; bundles: Set<string>; fresh: ScanFresh[] }> {
    const seen = new Set<string>();
    const bundles = new Set<string>();
    const fresh: ScanFresh[] = [];

    for (const path of paths) {
      const classified = await this.classifyPath(path);

      if (!classified) continue;

      seen.add(path);
      const plugin = this.bundles.pluginFile(path);

      if (plugin) bundles.add(plugin.id);

      try {
        const fileRecord = this.recByPath(path);

        if (fileRecord && !fileRecord.deleted) await this.scanKnown(fileRecord, path, classified, paths);
        else fresh.push({ path, type: classified.type, format: classified.format });
      } catch (error) {
        this.log("scan item failed", path, error);
      }
    }

    return { seen, bundles, fresh };
  }

  private async findMissing(seen: Set<string>): Promise<FileRec[]> {
    const missingAll: FileRec[] = [];

    for (const fileRecord of this.files.values()) {
      const known = isDocType(fileRecord.type)
        ? this.state.doc(fileRecord.file).lastHash !== undefined
        : !!this.state.file(fileRecord.file).blobState;

      if (!fileRecord.deleted && known && !seen.has(fileRecord.path) && !(await this.o.fs.stat(fileRecord.path)))
        missingAll.push(fileRecord);
    }

    return missingAll;
  }

  private scanChain: Promise<void> = Promise.resolve();

  /** Runs one scan or one new file at a time, so two scans never both ask about the same deletes,
   *  and a file event never registers a file that a scan registers or matches as a rename. */
  private betweenScans(work: () => Promise<void>): Promise<void> {
    const run = this.scanChain.then(work);

    this.scanChain = run.catch(() => {});

    return run;
  }

  scan(): Promise<void> {
    return this.betweenScans(() => this.scanOnce());
  }

  private async scanOnce(): Promise<void> {
    const { seen, bundles, fresh } = await this.scanPaths(await this.o.fs.list());
    const missingAll = await this.findMissing(seen);
    const handled = await this.matchRenames(fresh, missingAll).catch(
      (error) => (this.log("rename match failed", error), new Set<string>()),
    );

    for (const scanFresh of fresh) {
      if (handled.has(scanFresh.path)) continue;

      try {
        await this.createLocal(scanFresh.path, scanFresh.type, scanFresh.format);
      } catch (error) {
        this.log("scan item failed", scanFresh.path, error);
      }
    }

    for (const id of bundles)
      await this.bundles.uploadBundle(id).catch((error) => this.log("plugin upload failed", id, error));

    const missing = missingAll.filter((fileRecord) => !this.renamedInScan.has(fileRecord.file));

    this.renamedInScan.clear();

    if (!(await this.massGuard(missing.filter((fileRecord) => !this.skipExcluded(fileRecord)).length, "local deletes")))
      return;

    for (const fileRecord of missing) {
      await this.lock(fileRecord.file, async () => {
        if (this.skipExcluded(fileRecord) || (await this.o.fs.stat(fileRecord.path))) return;

        await this.localDeleted(fileRecord);
      });
    }
  }

  // ---------- reconcile disk <-> CRDT ----------

  scheduleReconcile(id: string): void {
    const reconcileKey = "r:" + id;
    const timeout = this.timers.get(reconcileKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      reconcileKey,
      setTimeout(() => {
        this.timers.delete(reconcileKey);
        this.background("reconcile " + this.pathOf(id), this.reconcile(id));
      }, RECONCILE_DEBOUNCE_MS),
    );
  }

  /** A failure of one file is recorded and does not stop the caller. */
  reconcile(id: string): Promise<void> {
    return this.lock(id, async () => {
      try {
        if (!(await this.awaitsDelete(id))) await this.reconcileInner(id);
      } catch (error) {
        this.fileFailed(id, error as Error);
      }
    });
  }

  // ---------- failed files ----------

  fileFailed(id: string, error: Error): void {
    const fileRecord = this.files.get(id);

    this.log("file failed", fileRecord?.path ?? id, error);

    if (!fileRecord || this.state.file(id).reported === error.message) return;

    this.state.setFailure(id, error.message);
    this.emit("error", { path: fileRecord.path, message: error.message });
    this.audit("error", { path: fileRecord.path, doc: id, message: error.message });
  }

  clearFailure(id: string): void {
    this.state.clearFailure(id);
  }

  pendingFailures(): Failure[] {
    return this.files.values().flatMap((fileRecord) => {
      const message = this.state.file(fileRecord.file).failure;

      return message !== undefined && !fileRecord.deleted
        ? [{ file: fileRecord.file, path: fileRecord.path, message }]
        : [];
    });
  }

  /** The record of a failed file. A file that is gone has no failure. */
  private failedRec(id: string): FileRec | undefined {
    const fileRecord = this.files.get(id);

    if (fileRecord && !fileRecord.deleted) return fileRecord;

    this.clearFailure(id);
  }

  async retryFailure(id: string): Promise<void> {
    const fileRecord = this.failedRec(id);

    if (!fileRecord) return;

    if (isDocType(fileRecord.type)) return this.reconcile(id);

    await this.blobs.onRemoteBlob(fileRecord);

    // The download is done, so a failed upload of a local change is what remains.
    if (!fileRecord.blob || this.state.file(id).blobState?.blob === fileRecord.blob) await this.reconcile(id);
  }

  /** A free name for `path` that Obsidian accepts. */
  proposedName(path: string): string {
    const cleaned = cleanPath(path);
    const folder = dirOf(cleaned);
    const base = baseOf(cleaned);
    const ext = extOf(base);
    const stem = (ext ? base.slice(0, -(ext.length + 1)) : base) || "Untitled";

    for (let copy = 0; ; copy++) {
      const candidate = `${folder ? folder + "/" : ""}${stem}${copy ? " " + copy : ""}${ext ? "." + ext : ""}`;

      if (!this.byPathKey.has(this.o.codec.pathKey(candidate))) return candidate;
    }
  }

  /** Renames a failed file on all devices and tries it again. */
  async renameFailure(id: string, to: string): Promise<void> {
    const fileRecord = this.failedRec(id);

    if (!fileRecord) return;

    if (to !== cleanPath(to)) throw new Error("The name has a forbidden character");

    if (!classify(to, this.o.settings()) || !this.keepsType(fileRecord, to))
      throw new Error("The name must keep the file type");

    if (this.byPathKey.has(this.o.codec.pathKey(to))) throw new Error("The name exists");

    await this.lock(id, async () => {
      await this.renameLocal(fileRecord.path, to);
      await this.renameRec(fileRecord, { path: to });
    });
    await this.retryFailure(id);
  }

  /** False for a path that this device leaves alone, on disk and on the server. */
  synced(path: string): boolean {
    return !!classify(path, this.o.settings());
  }

  private async reconcileInner(id: string): Promise<void> {
    const fileRecord = this.files.get(id);

    if (!fileRecord || fileRecord.deleted || this.stopped) return;

    if (!this.synced(fileRecord.path)) return;

    if (!isDocType(fileRecord.type)) return this.blobs.reconcileBlob(fileRecord);

    if (this.state.file(fileRecord.file).held) return;

    const docState = await this.loadDoc(id);

    if (!docState.bound) return this.reconcileDoc(fileRecord, docState);

    await this.editorSaved(fileRecord);
    const target = docState.ver > 0 ? await this.conversion(fileRecord) : null;

    if (target) await this.convertType(fileRecord, target);
  }

  /** True for a deleted file whose delete waits for the mass delete check. A file that came back does not wait. */
  private async awaitsDelete(id: string): Promise<boolean> {
    const fileRecord = this.localDeletes.get(id);

    if (!fileRecord) return false;

    if (!(await this.o.fs.stat(fileRecord.path))) return true;

    this.localDeletes.delete(id);

    return false;
  }

  /** The editor of a bound note writes the disk, and the binding put each of its texts in the doc. So the disk text is known. */
  private async editorSaved(fileRecord: FileRec): Promise<void> {
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (!fileStat) return;

    this.setContent(fileRecord.file, await this.o.fs.read(fileRecord.path));
    this.state.setStat(fileRecord.file, fileStat);
    this.clearFailure(fileRecord.file);
  }

  private async reconcileDoc(fileRecord: FileRec, docState: DocState): Promise<void> {
    const id = fileRecord.file;
    const exists = !!(await this.o.fs.stat(fileRecord.path));
    const gate = this.reconcileGate(id, exists);

    if (gate === "delete") return this.localDeleted(fileRecord);

    if (gate === "skip") return;

    if (!(await this.syncAndConvert(fileRecord, docState, exists ? await this.o.fs.read(fileRecord.path) : null)))
      return;

    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (fileStat) this.state.setStat(id, fileStat);

    if (fileRecord.path === this.bundles.sharedPath)
      this.background("shared plugin list", this.bundles.sharedWritten());

    await this.pushDiff(docState);
    this.clearFailure(id);
  }

  /** Syncs the disk text with the doc and converts an edited file. Returns false when the reconcile must end here. */
  private async syncAndConvert(fileRecord: FileRec, docState: DocState, disk: string | null): Promise<boolean> {
    const id = fileRecord.file;
    const target = disk !== null && this.editedOnDisk(id, disk) ? await this.conversion(fileRecord) : null;

    if (target && !isDocType(target.type)) this.state.file(id).noPush = true;

    try {
      if (!(await this.syncDisk(fileRecord, docState, disk))) return false;

      if (target) await this.convertType(fileRecord, target);

      return !target;
    } finally {
      this.state.file(id).noPush = false;
    }
  }

  /** True when a synced file holds text that the engine did not write or read before. */
  private editedOnDisk(id: string, disk: string): boolean {
    const contentHash = fastHash(disk);

    const last = this.state.doc(id).lastHash;

    return last !== undefined && contentHash !== last;
  }

  /** Merges the disk text and the doc. Returns false when the reconcile must end here. */
  private async syncDisk(fileRecord: FileRec, docState: DocState, disk: string | null): Promise<boolean> {
    const id = fileRecord.file;
    const format = fileRecord.format ?? Format.Text;
    const merged = await this.mergeDisk(fileRecord, docState, format, disk, this.state.doc(id).lastHash === undefined);

    if (merged.stop) return false;

    return this.renderToDisk(fileRecord, docState, format, merged.disk);
  }

  /** Decides whether a doc is reconciled now, skipped, or its missing file is a local delete. */
  private reconcileGate(id: string, exists: boolean): "go" | "skip" | "delete" {
    const doc = this.state.doc(id);

    if (!exists && doc.lastHash !== undefined) return "delete";

    if (doc.cursor === undefined) return "skip";

    if (exists && doc.lastHash === undefined && this.state.conn.pulling.has(id)) return "skip";

    return "go";
  }

  /** Puts the disk text into the doc. A different disk copy of an unknown file moves aside. */
  private async mergeDisk(
    fileRecord: FileRec,
    docState: DocState,
    format: Format,
    disk: string | null,
    unknownHash: boolean,
  ): Promise<{ stop: boolean; disk: string | null }> {
    const id = fileRecord.file;

    if (disk === null || !isDiskEdit(disk, this.state.doc(id).lastHash)) return { stop: false, disk };

    if (unknownHash) {
      const remote = renderFile(docState.ydoc, format, disk);

      if (remote !== "" && remote !== disk && !contentEqual(format, remote, disk)) {
        await this.moveDiskAside(fileRecord);

        return { stop: false, disk: null };
      }
    }

    this.log("apply disk", fileRecord.path);

    if (applyFile(docState.ydoc, format, await this.withRemoteChanges(fileRecord, docState, format, disk), LOCAL)) {
      this.state.doc(id).invalid = false;

      return { stop: false, disk };
    }

    if (!this.state.doc(id).invalid) {
      this.state.doc(id).invalid = true;
      this.emit("error", { path: fileRecord.path, message: "file is not valid, not synced until it is" });
    }

    return { stop: true, disk };
  }

  private async moveDiskAside(fileRecord: FileRec): Promise<void> {
    this.debounceLocal(
      await this.moveToConflictCopy(fileRecord.path, "disk copy differs from the synced file", {
        doc: fileRecord.file,
      }),
    );
  }

  /** Writes the doc text to disk when it differs. Returns false when the reconcile must end here. */
  private async renderToDisk(
    fileRecord: FileRec,
    docState: DocState,
    format: Format,
    disk: string | null,
  ): Promise<boolean> {
    const id = fileRecord.file;
    const rendered = renderFile(docState.ydoc, format, disk);

    if (disk !== null && rendered !== disk && contentEqual(format, rendered, disk)) {
      this.setContent(id, disk);

      return true;
    }

    if (rendered === disk) {
      this.setContent(id, rendered);

      return true;
    }

    if (rendered === "" && disk !== null && disk !== "" && this.state.doc(id).lastHash !== undefined) return false;

    return this.writeRendered(fileRecord, docState, format, disk, rendered);
  }

  private async writeRendered(
    fileRecord: FileRec,
    docState: DocState,
    format: Format,
    disk: string | null,
    rendered: string,
  ): Promise<boolean> {
    this.tag(fileRecord.path, rendered);

    if (!(await this.o.fs.write(fileRecord.path, rendered, disk ?? undefined))) {
      if (disk === null || !(await this.writeMerged(fileRecord, docState, format, disk, rendered)))
        this.scheduleReconcile(fileRecord.file);

      return false;
    }

    this.setContent(fileRecord.file, rendered);

    if (fileRecord.type === FileType.Config) this.o.plugins?.configWritten(fileRecord.path);

    this.settingsTouched(fileRecord.path);

    return true;
  }

  // ---------- type conversion ----------

  /** The type that a local edit gives the file, when it differs from the current one. */
  private async conversion(fileRecord: FileRec): Promise<Classified | null> {
    const classified = await this.classifyPath(fileRecord.path);

    return classified && typeChangeAllowed(fileRecord.type, classified.type) ? classified : null;
  }

  /** True when a rename to `to` keeps the type of the file. A rename is not an edit. */
  private keepsType(fileRecord: FileRec, to: string): boolean {
    const next = classify(to, this.o.settings())?.type;

    return !!next && (next === fileRecord.type || next === classify(fileRecord.path, this.o.settings())?.type);
  }

  /** Forgets the local copy of a doc, so the next load starts from the server. */
  private async dropDoc(id: string): Promise<void> {
    const docState = await this.loadDoc(id);

    docState.bound?.handle.destroy();
    await this.state.dropDoc(id);
  }

  /** Changes the type of a file after a local edit. The file keeps its ID. */
  private async convertType(fileRecord: FileRec, target: Classified): Promise<void> {
    this.log("convert", fileRecord.path, fileRecord.type, target.type);

    if (!isDocType(target.type)) return this.convertToBlob(fileRecord);

    if (!isDocType(fileRecord.type)) return this.convertFromBlob(fileRecord, target);

    Object.assign(fileRecord, target);
    await this.putIndex(fileRecord);
  }

  /** Uploads the blob. The index entry with the new type follows the upload. */
  private async convertToBlob(fileRecord: FileRec): Promise<void> {
    await this.dropDoc(fileRecord.file);
    Object.assign(fileRecord, { type: FileType.Blob, format: null, blob: null });
    this.state.setBlobState(fileRecord.file, { blob: "", plain: "" });
    this.state.markBlobPending(fileRecord.file, true);
    await this.state.saveRec(fileRecord);

    if (await this.blobs.uploadBlob(fileRecord)) await this.putIndex(fileRecord);
  }

  /** Puts the file into the doc that the server has for this ID. Without a connection, the next scan tries again.
   *  Runs in the background: the pull needs the lock of the file. */
  private convertFromBlob(fileRecord: FileRec, target: Classified): void {
    const id = fileRecord.file;

    if (!this.transport.connected || this.state.file(id).converting) return;

    this.state.file(id).converting = true;

    const work = async () => {
      await this.dropDoc(id);

      if (await this.pullDoc(id)) await this.lock(id, () => this.pushAsDoc(fileRecord, target));
    };

    this.background(
      "convert " + fileRecord.path,
      work().finally(() => (this.state.file(id).converting = false)),
    );
  }

  private async pushAsDoc(fileRecord: FileRec, target: Classified): Promise<void> {
    const id = fileRecord.file;
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (this.files.get(id) !== fileRecord || fileRecord.deleted || !fileStat) return;

    const disk = await this.o.fs.read(fileRecord.path);
    const docState = await this.loadDoc(id);
    const isText = enc.encode(disk).length === fileStat.size;

    if (!isText || !applyFile(docState.ydoc, target.format!, disk, LOCAL)) {
      await this.dropDoc(id);

      if (await this.blobs.uploadBlob(fileRecord)) await this.putIndex(fileRecord);

      return;
    }

    this.state.setBlobState(id, null);
    this.state.markBlobPending(id, false);
    Object.assign(fileRecord, target, { blob: null });
    this.setContent(id, disk);
    this.state.setStat(id, fileStat);
    await this.putIndex(fileRecord);
  }

  /** An entry turned a doc into a blob, or back. A local edit stays as a conflict copy. */
  private async receiveConversion(old: FileRec, fileRecord: FileRec): Promise<void> {
    const id = old.file;
    const edited = isDocType(old.type) ? await this.docEditedLocally(old) : await this.blobs.blobEditedLocally(old);

    await this.dropDoc(id);
    this.state.setBlobState(id, null);
    this.state.markBlobPending(id, false);
    this.state.setStat(id, null);

    if (edited) return this.blobs.keepBlobCopy(old);

    if (!(await this.o.fs.stat(old.path))) return;

    if (isDocType(fileRecord.type)) this.setContent(id, await this.o.fs.read(old.path));
    // An empty synced blob differs from the new one, so the download replaces the unchanged file.
    else this.state.setBlobState(id, { blob: "", plain: await sha256Hex(await this.o.fs.readBinary(old.path)) });
  }

  async publishEdit(fileRecord: FileRec, mayConvert: boolean): Promise<void> {
    const target = mayConvert ? await this.conversion(fileRecord) : null;

    if (target) return this.convertType(fileRecord, target);

    if (await this.blobs.uploadBlob(fileRecord)) await this.putIndex(fileRecord);
  }

  // ---------- editor ----------

  async attachEditor(
    path: string,
    view: EditorView,
    user: { name: string; color: string },
    stillValid: () => boolean = () => true,
  ): Promise<(() => void) | null> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted || fileRecord.type !== FileType.Note) return null;

    return this.lock(fileRecord.file, async () => {
      if (!stillValid()) return null;

      const docState = await this.loadDoc(fileRecord.file);

      if (docState.bound) docState.bound.handle.destroy();

      await this.reconcileInner(fileRecord.file);

      if (!stillValid() || fileRecord.type !== FileType.Note) return null;

      const awareness = docState.awareness ?? new awarenessProtocol.Awareness(docState.ydoc);

      if (!docState.awareness) {
        docState.awareness = awareness;
        awareness.on("update", ({ added, updated, removed }: any, origin: unknown) => {
          if (origin === "remote") return;

          const changed = added.concat(updated, removed);
          const update = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
          const payload = new Uint8Array(16 + update.length);

          payload.set(fromHex(docState.id), 0);
          payload.set(update, 16);
          this.transport.send({ "t": "awareness", data: b64enc(this.o.codec.seal("awareness", "", payload)) });
        });
      }

      awareness.setLocalStateField("user", { name: user.name, color: user.color, colorLight: user.color + "33" });
      const handle = createNoteBinding(view, docState.ydoc, awareness, () => this.markActivity(docState), stillValid);

      docState.bound = { handle };
      const origDestroy = handle.destroy;

      handle.destroy = () => {
        if (docState.bound?.handle !== handle) return;

        origDestroy();
        docState.bound = null;
        awareness.setLocalState(null);
        this.scheduleReconcile(fileRecord.file);
      };

      return () => handle.destroy();
    });
  }

  private markActivity(docState: DocState): void {
    docState.last = Date.now();
  }

  private async onAwareness(awarenessMessage: { from: string; data: string }): Promise<void> {
    let payload: Uint8Array;

    try {
      payload = this.o.codec.open("awareness", "", b64dec(awarenessMessage.data));
    } catch {
      return;
    }

    const id = toHex(payload.subarray(0, 16));
    const docState = this.docs.get(id);

    if (!docState?.awareness || !docState.bound) return;

    const before = new Set(docState.awareness.getStates().keys());

    awarenessProtocol.applyAwarenessUpdate(docState.awareness, payload.subarray(16), "remote");

    for (const clientId of docState.awareness.getStates().keys()) {
      if (!before.has(clientId) && clientId !== docState.ydoc.clientID) {
        const localState = docState.awareness.getLocalState();

        if (localState) docState.awareness.setLocalState(localState);

        break;
      }
    }
  }

  // ---------- compaction and history ----------

  private compactBlocked(id: string, cur: number | undefined): boolean {
    const doc = this.state.doc(id);

    if (cur === undefined || doc.broken || !this.transport.connected) return true;

    return doc.compacting || this.state.conn.pulling.has(id) || doc.dirty;
  }

  private compactDue(id: string, cur: number): boolean {
    const doc = this.state.doc(id);
    const since = cur - (doc.snapUpto ?? 0);
    const threshold = this.o.compactAfter ?? DEFAULT_COMPACT_AFTER;
    const aged = since >= COMPACT_AGED_MIN_CHANGES && Date.now() - (doc.snapAt ?? 0) >= COMPACT_AGED_MS;

    return since >= threshold || aged;
  }

  private maybeCompact(docState: DocState): void {
    const id = docState.id;
    const cur = this.state.doc(id).cursor;

    if (cur === undefined || !this.compactDue(id, cur) || this.compactBlocked(id, cur)) return;

    this.state.doc(id).compacting = true;
    this.background("snapshot " + this.pathOf(id), this.sendSnapshot(docState, cur));
  }

  private async sendSnapshot(docState: DocState, cur: number): Promise<void> {
    const id = docState.id;

    try {
      const sealed = this.o.codec.seal("snapshot", id, YDoc.encodeStateAsUpdate(docState.ydoc));
      const snapshotReply = await this.transport.request({ "t": "snapshot", doc: id, upto: cur, data: b64enc(sealed) });

      if (snapshotReply.t === "ack") {
        this.state.setSnap(id, cur);
        this.emit("snapshot", { path: this.pathOf(id), size: sealed.length, seq: cur });
        this.audit("compact", { path: this.pathOf(id), doc: id, upto: cur });
      }
    } catch (error) {
      this.log("compaction failed", id, error);
      this.emit("error", { path: this.pathOf(id), message: "compaction failed: " + (error as Error).message });
      this.audit("error", {
        path: this.pathOf(id),
        doc: id,
        message: "compaction failed: " + (error as Error).message,
      });
    } finally {
      this.state.doc(id).compacting = false;
    }
  }

  async compactNow(path: string): Promise<boolean> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted || !isDocType(fileRecord.type)) return false;

    const docState = await this.loadDoc(fileRecord.file);
    const saved = this.o.compactAfter;

    this.o.compactAfter = 1;
    this.state.doc(fileRecord.file).snapAt = 0;
    this.maybeCompact(docState);
    this.o.compactAfter = saved;

    while (this.state.doc(fileRecord.file).compacting)
      await new Promise((resolve) => setTimeout(resolve, COMPACT_WAIT_POLL_MS));

    return true;
  }

  async listVersions(path: string): Promise<VersionInfo[]> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return [];

    const versionsReply = expectReply(
      await this.transport.request({ "t": "versions", doc: fileRecord.file }),
      "versions",
      "versions failed",
    );

    return versionsReply.list;
  }

  async versionText(path: string, upto: number): Promise<string> {
    const fileRecord = this.recByPath(path);
    const format = fileRecord?.format ?? classify(path, this.o.settings())?.format;

    if (!fileRecord || !format) throw new Error(UNKNOWN_FILE);

    const snapshotReply = expectReply(
      await this.transport.request({ "t": "get_snapshot", doc: fileRecord.file, upto }),
      "snapshot_data",
      "snapshot fetch failed",
    );

    const scratch = new YDoc.Doc();

    YDoc.applyUpdate(scratch, this.o.codec.open("snapshot", fileRecord.file, b64dec(snapshotReply.data)));
    const rendered = renderFile(scratch, format, null);

    scratch.destroy();

    return rendered;
  }

  async restoreVersion(path: string, upto: number): Promise<void> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord) throw new Error(UNKNOWN_FILE);

    const versionText = await this.versionText(path, upto);

    // A snapshot from before the file became a blob goes to disk as a local edit.
    if (!isDocType(fileRecord.type)) await this.o.fs.writeBinary(path, enc.encode(versionText));
    else {
      await this.lock(fileRecord.file, async () => {
        const docState = await this.loadDoc(fileRecord.file);

        applyFile(docState.ydoc, fileRecord.format!, versionText, "restore");
      });
    }

    this.emit("restore", { path: fileRecord.path, size: enc.encode(versionText).length, seq: upto });
    this.audit("restore", { path: fileRecord.path, doc: fileRecord.file, upto });

    if (!this.docs.get(fileRecord.file)?.bound) await this.reconcile(fileRecord.file);
  }
  /** Files that a device deleted, as the index has them. */
  listDeleted(): { file: string; path: string; type: FileType }[] {
    const out: { file: string; path: string; type: FileType }[] = [];

    for (const fileRecord of this.files.values())
      if (fileRecord.deleted) out.push({ file: fileRecord.file, path: fileRecord.path, type: fileRecord.type });

    return out.sort((left, right) => left.path.localeCompare(right.path));
  }

  /** Brings a deleted file back. Returns the path it has now. */
  async restoreDeleted(file: string): Promise<string> {
    const fileRecord = this.files.get(file);

    if (!fileRecord || !fileRecord.deleted) throw new Error("file is not deleted");

    let blobBytes: Uint8Array | null = null;
    let blob: string | null = null;

    if (isDocType(fileRecord.type)) {
      this.state.setCursor(file, 0);

      if (!(await this.pullDoc(file))) throw new Error("cannot load the file from the server");
    } else {
      const newest = (await this.blobs.blobVersions(file))[0];

      if (!newest) throw new Error("the server has no copy of this file any more");

      blobBytes = await this.blobs.downloadAttachment(file, newest.blob);
      blob = newest.blob;
    }

    await this.lock(file, async () => {
      const cur = this.files.get(file)!;

      if (!cur.deleted) return;

      cur.deleted = false;
      this.setPath(
        cur,
        this.byPathKey.has(this.o.codec.pathKey(cur.path)) ? await this.uniquePath(cur.path) : cur.path,
      );

      if (blobBytes) {
        cur.blob = blob;
        await this.blobs.writeBlobLocal(cur, blobBytes);
      }

      await this.putIndex(cur);
    });
    const cur = this.files.get(file)!;

    this.emit("restore", { path: cur.path, message: "restored deleted file" });
    this.audit("restore", { path: cur.path, doc: file, message: "restored deleted file" });

    if (isDocType(cur.type)) await this.reconcile(file);

    return cur.path;
  }
}

/** Compares dotted versions part by part, numbers as numbers. */
export function cmpVersion(leftVersion: string, rightVersion: string): number {
  const leftParts = leftVersion.split(/[.-]/);
  const rightParts = rightVersion.split(/[.-]/);

  for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i++) {
    const leftPart = leftParts[i] ?? "0";
    const rightPart = rightParts[i] ?? "0";
    const order =
      /^\d+$/.test(leftPart) && /^\d+$/.test(rightPart)
        ? Number(leftPart) - Number(rightPart)
        : leftPart.localeCompare(rightPart);

    if (order) return Math.sign(order);
  }

  return 0;
}
