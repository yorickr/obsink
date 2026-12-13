import * as YDoc from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import * as awarenessProtocol from "y-protocols/awareness";
import type { EditorView } from "@codemirror/view";
import { b64dec, b64enc, fastHash, newFileId, sha256Hex } from "./util";
import { dirOf, baseOf, extOf } from "./paths";
import { classify, enabledPluginsPath, formatFor, pluginFileOf, pluginSettingsOf, sharedPluginsPath, typeChangeAllowed, PLUGIN_FILE_MAX, PLUGIN_ID, type Classified, type ClassifyOptions, type PluginOverride } from "./classify";
import { merge3 } from "./linediff";
import { applyFile, renderFile, contentEqual, mergeData, LOCAL, REMOTE, LOCAL_ORIGINS, FileType, Format } from "./models";
import { UnknownSeen } from "./unknown";
import { META, PREFIX, unprefix } from "./keys";
import { expectReply, type ServerMessage, type ServerMsgOf, type WireBlobVersion } from "./messages";
import type { Codec } from "./codec";
import type { VaultFS } from "./fs";
import { Api, type Http } from "./http";
import { KV } from "./store";
import { Transport } from "./transport";
import { isKnownKind, openAudit, sealAudit, type AuditEntry, type AuditFields, type AuditKind } from "./audit";
import { AUDIT_QUEUE_LIMIT, BLOB_RETRY_MS, COLLISION_WAIT_MS, COMPACT_AGED_MIN_CHANGES, COMPACT_AGED_MS, DEFAULT_COMPACT_AFTER, ROUTE, SELF_WRITE_TTL_MS } from "./protocol-constants";
import type { Auth } from "./auth";
import { createNoteBinding, type NoteBindingHandle } from "./editor";
import { isMassDelete, type MassDeleteRule, type VaultSettingsStore } from "./settings";

const UNKNOWN_FILE = "unknown file";
const AUTH_FAILED = "authentication failed";
const MANIFEST_FILE = "manifest.json";
const CONFLICT_GONE = "conflict is gone";
const BUNDLE_FAILED = "plugin bundle failed";
const DOWNLOAD_FAILED = "blob download failed";

const EVICT_TICK_MS = 5000;
const EVICT_IDLE_MS = 30_000;
const LOCAL_QUIET_MS = 150;
const PLUGIN_QUIET_MS = 3000;
const RECONCILE_DEBOUNCE_MS = 60;
const NEW_DOC_RECONCILE_MS = 1500;
const COLLISION_RETRY_SLACK_MS = 50;
const BUNDLE_DEBOUNCE_MS = 300;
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

const ACTIVITY_LIMIT = 500;
const FILE_EVENTS = 20;
const PULL_BATCH = 24;

export const DEFAULT_LIMITS = { compactAfter: DEFAULT_COMPACT_AFTER, pullBatch: PULL_BATCH };

/** A value below 1, or one that is not a whole number, gives the default. */
export function engineLimits(settings: { compactAfter?: unknown; pullBatch?: unknown }): { compactAfter: number; pullBatch: number } {
  const positiveOr = (value: unknown, fallback: number) => (typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback);

  return { compactAfter: positiveOr(settings.compactAfter, DEFAULT_COMPACT_AFTER), pullBatch: positiveOr(settings.pullBatch, PULL_BATCH) };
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
  log?: (...logArguments: unknown[]) => void;
  /** Shows a message to the user. */
  notice?: (message: string) => void;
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
  return fileType !== FileType.Blob;
}

function svMerge(base: Uint8Array, otherVector: Uint8Array): Uint8Array {
  const merged = YDoc.decodeStateVector(base);

  for (const [client, clock] of YDoc.decodeStateVector(otherVector)) if ((merged.get(client) ?? 0) < clock) merged.set(client, clock);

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
  return cur.type === FileType.Data || cur.type === FileType.Config || (cur.type === FileType.Blob && cur.rev === 0);
}

/** The union of two JSON arrays of plugin IDs, or null when one side is not an array. */
function mergeIdLists(remote: string, local: string): string | null {
  try {
    const lists: unknown[] = [JSON.parse(remote), JSON.parse(local)];

    return lists.every(Array.isArray) ? JSON.stringify([...new Set(lists.flat())].sort(), null, 2) : null;
  } catch {
    return null;
  }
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
  private dlFails = new Map<string, { blob: string; n: number }>();
  private pullWaiters = new Map<string, ((ok: boolean) => void)[]>();
  private pullDirty = new Set<string>();
  private pulling = new Set<string>();
  /** The `after` of each sent `pull` without an answer, oldest first. */
  private pullsSent = new Map<string, number[]>();
  private broken = new Set<string>();
  /** One entry for each `index_pull` without an answer, oldest first. */
  private indexWaiters: ((ok: boolean) => void)[] = [];
  private conflicts = new Map<string, PendingConflict>();
  private collisionHold = new Set<string>();
  private invalid = new Set<string>();
  /** Docs whose edit turns them into a blob. Their edit is not pushed. */
  private noPush = new Set<string>();
  /** Blobs on their way to a doc. */
  private converting = new Set<string>();
  private collisionSince = new Map<string, number>();
  private undecided = new Map<string, string>();
  private inbox: Promise<void> = Promise.resolve();
  private indexRev = 0;
  /** Live index entries that wait behind a delete. */
  private liveBatch: any[] = [];
  private readyRev: number | null = null;
  private readyEpoch: string | null = null;
  private epoch = 0;
  private ready = false;
  private busy = 0;
  /** The running background work, and what each one does. */
  private tasks = new Map<Promise<unknown>, string>();
  private working = new Map<string, number>();
  private events: ActivityEvent[] = [];
  private auditQueue: { kind: AuditKind; payload: string }[] = [];
  private auditFlushing = false;
  private unknown = new UnknownSeen();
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

        if (serverMessage.t === "synced") serverMessage.after = this.pullsSent.get(serverMessage.doc)?.shift();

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

  get apiClient(): Api {
    return this.api;
  }

  get connected(): boolean {
    return this.transport.connected;
  }

  private get sharedPath(): string {
    return sharedPluginsPath(this.o.settings().configDir);
  }

  private get enabledPath(): string {
    return enabledPluginsPath(this.o.settings().configDir);
  }

  private pluginFile(path: string): { id: string; file: string } | null {
    return pluginFileOf(path, this.o.settings().configDir);
  }

  /** Classifies a file on disk by its path and size. */
  private manifestPath(id: string): string {
    return `${this.o.settings().configDir}/plugins/${id}/manifest.json`;
  }

  private async classifyPath(path: string): Promise<Classified | null> {
    return classify(path, this.o.settings(), (await this.o.fs.stat(path))?.size);
  }

  private log(...logArguments: unknown[]): void {
    this.o.log?.(...logArguments);
  }

  private setStatus(str: Status, reason?: StatusReason): void {
    if (str === this.status && !reason) return;

    this.status = str;
    this.o.onStatus?.(str, reason);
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

  private background(what: string, work: Promise<unknown>): void {
    const done: Promise<unknown> = work.catch((error) => this.log(what + " failed", error)).finally(() => this.tasks.delete(done));

    this.tasks.set(done, what);
  }

  private pendingPromises(): Promise<unknown>[] {
    return [...this.tasks.keys(), ...this.locks.values(), ...this.cursorWrites.values()];
  }

  /** The work that is queued or running. The waits before a download retry ("d:") and a collision retry ("c:") are not work. */
  pendingWork(): string[] {
    const timers = [...this.timers.keys()].filter((key) => !key.startsWith("d:") && !key.startsWith("c:"));
    const locks = [...this.locks.keys()].map((id) => "lock " + this.pathOf(id));
    const cursors = [...this.cursorWrites.keys()].map((id) => "cursor " + this.pathOf(id));
    const connecting = this.transport.connecting ? ["connecting"] : [];

    return [...this.tasks.values(), ...timers.map((key) => "timer " + key), ...locks, ...cursors, ...connecting];
  }

  idle(): boolean {
    return this.pendingWork().length === 0;
  }

  private emit(activityKind: ActivityKind, obj: { path?: string; size?: number; seq?: number; message?: string; pending?: boolean; oldCopy?: boolean } = {}): void {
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
  private audit(auditKind: AuditKind, auditFields: AuditFields): void {
    this.auditQueue.push({ kind: auditKind, payload: sealAudit(this.o.codec, auditFields, this.o.appVersion) });

    if (this.auditQueue.length > AUDIT_QUEUE_LIMIT) this.auditQueue.splice(0, this.auditQueue.length - AUDIT_QUEUE_LIMIT);

    this.background("audit flush", this.flushAudit());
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
    const auditReply = expectReply(await this.transport.request({ "t": "audit_pull", after: 0, limit }), "audit", "audit pull failed");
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
    const unsynced = new Set<string>();

    for (const set of [this.dirty, this.pendingIdx, this.blobPending]) for (const id of set) if (this.files.has(id)) unsynced.add(id);

    let known = 0;

    for (const fileRecord of this.files.values()) if (!fileRecord.deleted) known++;

    return { status: this.status, working: this.working.size, unsynced: unsynced.size, known, lastSync: this.lastSync, lastError: this.lastError };
  }

  private fileState(fileRecord: FileRec): FileState {
    const id = fileRecord.file;

    if (this.dirty.has(id) || this.pendingIdx.has(id) || this.blobPending.has(id) || fileRecord.rev === 0) return "unpushed edits";

    if (isDocType(fileRecord.type) && !this.docs.has(id)) return "not loaded";

    return "synced";
  }

  private async versionsOf(path: string, fileRecord: FileRec): Promise<{ versions: VersionInfo[]; versionsError: string | null }> {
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

    return { path: fileRecord.path, type: fileRecord.type, state: fileState, cursor: this.cursors.get(id) ?? null, snapshot: this.snapUpto.get(id) ?? null, versions, versionsError, events };
  }

  async currentText(path: string): Promise<string> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || !fileRecord.format || fileRecord.deleted) throw new Error(UNKNOWN_FILE);

    const docState = await this.load(fileRecord.file);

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

    for (const [storeKey, cursor] of await kvStore.entries<number>(PREFIX.CURSOR)) this.cursors.set(unprefix(storeKey, PREFIX.CURSOR), cursor);

    for (const [storeKey, storedHash] of await kvStore.entries<string>(PREFIX.LAST_HASH)) this.lastHash.set(unprefix(storeKey, PREFIX.LAST_HASH), storedHash);

    for (const [storeKey, storedStat] of await kvStore.entries<{ mtime: number; size: number }>(PREFIX.STAT)) this.stats.set(unprefix(storeKey, PREFIX.STAT), storedStat);

    // Without a cached stat, the scan reconciles these files with their new format.
    for (const id of reformatted) this.stats.delete(id);

    for (const [storeKey, seenAt] of await kvStore.entries<number>(PREFIX.SEEN)) this.seen.set(unprefix(storeKey, PREFIX.SEEN), seenAt);

    for (const [storeKey, version] of await kvStore.entries<number>(PREFIX.PENDING_INDEX)) {
      this.pendingIdx.add(unprefix(storeKey, PREFIX.PENDING_INDEX));
      this.pendingIdxVer.set(unprefix(storeKey, PREFIX.PENDING_INDEX), version);
    }

    await this.loadPending(kvStore);
    await this.loadMeta(kvStore);
  }

  private async loadPending(kvStore: KV): Promise<void> {
    for (const [storeKey] of await kvStore.entries(PREFIX.DIRTY)) this.dirty.add(unprefix(storeKey, PREFIX.DIRTY));

    for (const [, conflict] of await kvStore.entries<PendingConflict>(PREFIX.CONFLICT)) this.conflicts.set(conflict.file, conflict);

    for (const [storeKey, storedBlobState] of await kvStore.entries<{ blob: string; plain: string }>(PREFIX.BLOB_STATE)) this.blobState.set(unprefix(storeKey, PREFIX.BLOB_STATE), storedBlobState);

    for (const [storeKey] of await kvStore.entries(PREFIX.BLOB_PENDING)) this.blobPending.add(unprefix(storeKey, PREFIX.BLOB_PENDING));

    for (const [storeKey, upto] of await kvStore.entries<number>(PREFIX.SNAPSHOT)) this.snapUpto.set(unprefix(storeKey, PREFIX.SNAPSHOT), upto);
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

    this.shared = (await this.readIds(this.sharedPath)) ?? new Set();
    this.enabled = (await this.readIds(this.enabledPath)) ?? new Set();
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
    this.dlFails.clear();

    for (const docState of [...this.docs.values()]) {
      docState.bound?.handle.destroy();
      await this.unload(docState);
    }
  }

  private clearTimers(): void {
    for (const timeout of this.timers.values()) clearTimeout(timeout);

    this.timers.clear();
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

    for (const [, ws] of this.pullWaiters) for (const resolve of ws) resolve(false);

    this.pullWaiters.clear();
    this.pulling.clear();
    this.pullsSent.clear();
    this.busy = 0;
    this.working.clear();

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

  private async persistRec(fileRecord: FileRec): Promise<void> {
    await this.o.kv.set(PREFIX.INDEX + fileRecord.file, fileRecord);
  }

  private cursorWrites = new Map<string, Promise<void>>();

  private setCursor(id: string, num: number): void {
    this.cursors.set(id, num);
    const docState = this.docs.get(id);
    const prev = this.cursorWrites.get(id) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (docState?.persistence) await this.awaitStored(docState);

      if (this.cursors.get(id) !== num) return;

      await this.o.kv.set(PREFIX.CURSOR + id, num);
    });
    const tail = next.catch(() => {});

    this.cursorWrites.set(id, tail);
    void tail.then(() => {
      if (this.cursorWrites.get(id) === tail) this.cursorWrites.delete(id);
    });
  }

  /** Resolves after every earlier write of the doc to its y-indexeddb database is complete. */
  private awaitStored(docState: DocState): Promise<void> {
    return new Promise((resolve) => {
      try {
        const transaction = docState.persistence!.db!.transaction("updates", "readwrite");

        transaction.oncomplete = () => resolve();
        transaction.onerror = () => resolve();
        transaction.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  private setLastHash(id: string, contentHash: string | undefined): void {
    if (contentHash === undefined) {
      this.lastHash.delete(id);
      void this.o.kv.del(PREFIX.LAST_HASH + id);
    } else {
      clearTimeout(this.timers.get("s:" + id));
      this.timers.delete("s:" + id);
      this.lastHash.set(id, contentHash);
      void this.o.kv.set(PREFIX.LAST_HASH + id, contentHash);
    }
  }

  private setStat(id: string, str: { mtime: number; size: number } | null): void {
    if (str) {
      this.stats.set(id, str);
      this.seen.set(id, str.mtime);
      void this.o.kv.set(PREFIX.STAT + id, str);
      void this.o.kv.set(PREFIX.SEEN + id, str.mtime);
    } else {
      this.stats.delete(id);
      void this.o.kv.del(PREFIX.STAT + id);
    }
  }

  private tag(path: string, content: string): void {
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

  private load(id: string): Promise<DocState> {
    const existing = this.docs.get(id);

    if (existing) {
      existing.last = Date.now();

      return existing.ready.then(() => existing);
    }

    const ydoc = new YDoc.Doc();
    const docState: DocState = { id, ydoc, persistence: null, ready: Promise.resolve(), last: Date.now(), bound: null, acked: EMPTY_SV, awareness: null, ver: 0, pushingDiff: false };

    this.docs.set(id, docState);
    docState.ready = (async () => {
      const persistence = new IndexeddbPersistence(`${this.o.vaultId}:doc:${id}`, ydoc);

      await persistence.whenSynced;
      docState.persistence = persistence;
      docState.acked = (await this.o.kv.get<Uint8Array>(PREFIX.STATE_VECTOR + id)) ?? EMPTY_SV;

      if (ydoc.store.clients.size === 0 && (this.cursors.get(id) ?? 0) > 0) {
        this.setCursor(id, 0);
        docState.acked = EMPTY_SV;
      }

      ydoc.on("update", (updateBytes: Uint8Array, origin: unknown) => this.onDocUpdate(docState, updateBytes, origin));
    })();

    return docState.ready.then(() => docState);
  }

  private async unload(docState: DocState): Promise<void> {
    this.docs.delete(docState.id);
    docState.awareness?.destroy();
    await docState.persistence?.destroy();
    docState.ydoc.destroy();
  }

  private async evictIdle(): Promise<void> {
    const limit = this.o.evictMs ?? EVICT_IDLE_MS;

    for (const docState of [...this.docs.values()]) {
      if (docState.bound || Date.now() - docState.last < limit || this.locks.has(docState.id) || this.timers.has("r:" + docState.id)) continue;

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

    return this.transport.connected && !!fileRecord && fileRecord.rev > 0 && !this.pendingIdx.has(id) && !this.noPush.has(id);
  }

  private onDocUpdate(docState: DocState, updateBytes: Uint8Array, origin: unknown): void {
    if (origin === REMOTE) {
      docState.acked = svMerge(docState.acked, YDoc.encodeStateVectorFromUpdate(updateBytes));
      void this.o.kv.set(PREFIX.STATE_VECTOR + docState.id, docState.acked);

      return;
    }

    if (!LOCAL_ORIGINS.has(origin)) return;

    docState.ver++;
    this.dirty.add(docState.id);
    void this.o.kv.set(PREFIX.DIRTY + docState.id, true);

    if (this.canPush(docState.id)) this.background("push " + this.pathOf(docState.id), this.sendPush(docState, updateBytes));
  }

  private async sendPush(docState: DocState, updateBytes: Uint8Array): Promise<void> {
    const covered = YDoc.encodeStateVectorFromUpdate(updateBytes);
    const ver = docState.ver;

    this.log("push", this.files.get(docState.id)?.path, updateBytes.length);
    const data = b64enc(this.o.codec.seal("update", docState.id, updateBytes));

    this.begin(docState.id);

    try {
      const pushReply = expectReply(await this.transport.request({ "t": "push", doc: docState.id, data }), "ack", "push failed");

      docState.acked = svMerge(docState.acked, covered);
      void this.o.kv.set(PREFIX.STATE_VECTOR + docState.id, docState.acked);

      if (docState.ver === ver) {
        this.dirty.delete(docState.id);
        void this.o.kv.del(PREFIX.DIRTY + docState.id);
      }

      this.emit("push", { path: this.pathOf(docState.id), size: updateBytes.length, seq: pushReply.seq });
      this.noteSeq(docState.id, pushReply.seq!);
    } catch (error) {
      this.emit("error", { path: this.pathOf(docState.id), message: (error as Error).message });
      this.audit("error", { path: this.pathOf(docState.id), doc: docState.id, message: (error as Error).message });
    } finally {
      this.end(docState.id);
    }
  }

  private async pushDiff(docState: DocState): Promise<void> {
    if (!this.canPush(docState.id) || !this.dirty.has(docState.id) || docState.pushingDiff) return;

    docState.pushingDiff = true;

    try {
      await this.sendPush(docState, YDoc.encodeStateAsUpdate(docState.ydoc, docState.acked));
    } finally {
      docState.pushingDiff = false;
    }
  }

  private noteSeq(id: string, seq: number): void {
    if (seq === (this.cursors.get(id) ?? 0) + 1) this.setCursor(id, seq);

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

  /** The index revision never passes a live entry that waits, so a restart pulls it again. */
  private async bumpIndexRev(rev: number): Promise<void> {
    this.indexRev = Math.max(this.indexRev, Math.min(rev, ...this.liveBatch.map((entry) => entry.rev - 1)));
    await this.o.kv.set(META.INDEX_REV, this.indexRev);
  }

  private async onIndex(indexMessage: ServerMsgOf<"index">): Promise<void> {
    if (await this.applyIndex(indexMessage.entries, indexMessage.rev)) this.indexWaiters.shift()?.(true);
  }

  /** A live delete waits for the next ones, so that the mass delete check sees them together. */
  private async onIndexEntry(entry: any): Promise<void> {
    if (!this.liveBatch.length && !this.deletesLive(entry)) return void (await this.applyIndex([entry], entry.rev));

    this.liveBatch.push(entry);
    this.startTimer("live-deletes", LIVE_DELETE_WAIT_MS, () => this.queueInbox("live deletes", async () => void (await this.applyIndex([], 0))));
  }

  /** Applies the waiting live entries, then `entries`. Returns false when the user refused the deletes. */
  private async applyIndex(entries: any[], rev: number): Promise<boolean> {
    const held = this.liveBatch.length;
    const pulled = new Set(entries.map((entry) => entry.file));
    const all = [...this.liveBatch.filter((entry) => !pulled.has(entry.file)), ...entries];

    if (!(await this.allowRemoteDeletes(all))) return false;

    for (const entry of all) {
      try {
        await this.applyEntry(entry);
      } catch (error) {
        const message = "index entry failed: " + (error as Error).message;

        this.log(message);
        this.emit("error", { path: this.pathOf(entry.file), message });
      }
    }

    this.liveBatch.splice(0, held);
    await this.bumpIndexRev(Math.max(rev, ...all.map((entry) => entry.rev)));

    return true;
  }

  /** Asks for the index. Resolves with false when no answer will come. */
  private requestIndex(after: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.transport.send({ "t": "index_pull", after })) return resolve(false);

      this.indexWaiters.push(resolve);
    });
  }

  private failIndexWaiters(): void {
    for (const resolve of this.indexWaiters.splice(0)) resolve(false);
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
    const cur = this.cursors.get(match.doc) ?? 0;

    if (match.t === "snapshot") {
      this.setCursor(match.doc, match.upto!);
      this.setSnap(match.doc, match.upto!);
    } else if (match.seq === cur + 1) {
      this.setCursor(match.doc, match.seq!);
    } else if (match.seq! > cur + 1 && !this.pulling.has(match.doc)) {
      this.background("pull " + this.pathOf(match.doc), this.pull(match.doc));
    }
  }

  private async applyRemote(match: { t: string; doc: string; seq?: number; upto?: number; data: string }): Promise<void> {
    const fileRecord = this.files.get(match.doc);

    if (!fileRecord) return;

    const docState = await this.load(match.doc);
    const kind = match.t === "snapshot" ? "snapshot" : "update";
    let diskBytes: Uint8Array;

    try {
      diskBytes = this.o.codec.open(kind, match.doc, b64dec(match.data));
      YDoc.applyUpdate(docState.ydoc, diskBytes, REMOTE);
    } catch (error) {
      this.log("cannot apply", match.doc, error);
      this.broken.add(match.doc);
      this.emit("error", { path: fileRecord.path, message: `cannot apply ${match.t}: ${(error as Error).message}` });

      return;
    }

    if (match.t === "snapshot") this.broken.delete(match.doc);

    this.log("remote", fileRecord.path, match.t, match.seq ?? match.upto);
    this.emit("pull", { path: fileRecord.path, size: diskBytes.length, seq: match.seq ?? match.upto, message: match.t === "snapshot" ? "snapshot" : undefined });
    this.pullDirty.add(match.doc);
    this.advanceCursor(match);

    if (!this.pulling.has(match.doc)) this.scheduleReconcile(match.doc);

    this.maybeCompact(docState);

    if (this.undecided.has(match.doc)) this.retryCollision(match.doc);
  }

  /** A `seq` below the `after` of the pull means that the server lost updates (restored backup).
   *  A `seq` below the cursor only can also mean that a live update passed the answer of the pull. */
  private async moveCursorToSynced(doc: string, seq: number, after: number | undefined): Promise<void> {
    if (this.broken.has(doc)) return;

    const lost = after !== undefined && seq < after;

    this.setCursor(doc, lost ? seq : Math.max(seq, this.cursors.get(doc) ?? 0));

    if (!lost) return;

    const docState = await this.load(doc);

    docState.acked = EMPTY_SV;
    this.dirty.add(doc);
  }

  private async reconcileAfterSync(doc: string, seq: number, was: boolean): Promise<void> {
    const fileRecord = this.files.get(doc);

    if (!fileRecord || fileRecord.deleted) return;

    if (seq === 0 && !this.lastHash.has(doc)) {
      this.startTimer("s:" + doc, NEW_DOC_RECONCILE_MS, () => this.background("reconcile " + this.pathOf(doc), this.reconcile(doc)));
    } else if (was || !this.lastHash.has(doc)) {
      await this.reconcile(doc);
    }
  }

  private startTimer(key: string, delayMs: number, run: () => void): void {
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
    await this.moveCursorToSynced(doc, seq, after);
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

          const after = this.cursors.get(id) ?? 0;

          if (!this.transport.send({ "t": "pull", doc: id, after })) return fail();

          this.pullsSent.set(id, [...(this.pullsSent.get(id) ?? []), after]);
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
    await this.o.kv.set(META.INDEX_REV, 0);

    for (const fileRecord of this.files.values()) {
      fileRecord.rev = 0;
      await this.persistRec(fileRecord);

      if (fileRecord.deleted) await this.markIndexPending(fileRecord);
    }
  }

  /** Queues the live files that the server index does not have (rev 0, nothing queued yet), as if they were new. */
  private async queueUnknownFiles(): Promise<void> {
    for (const fileRecord of [...this.files.values()]) {
      if (fileRecord.deleted || fileRecord.rev > 0 || this.pendingIdx.has(fileRecord.file) || this.blobPending.has(fileRecord.file)) continue;

      if (!(await this.o.fs.stat(fileRecord.path))) continue;

      if (!isDocType(fileRecord.type)) {
        await this.lock(fileRecord.file, async () => {
          if (await this.uploadBlob(fileRecord)) await this.markIndexPending(fileRecord);
        });
        continue;
      }

      if (this.lastHash.has(fileRecord.file)) {
        const docState = await this.load(fileRecord.file);

        docState.acked = EMPTY_SV;
        await this.o.kv.set(PREFIX.STATE_VECTOR + fileRecord.file, EMPTY_SV);
        this.dirty.add(fileRecord.file);
        await this.o.kv.set(PREFIX.DIRTY + fileRecord.file, true);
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
      const fileRecord = this.files.get(id);

      if (!fileRecord || fileRecord.deleted) continue;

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
    } catch (error) {
      this.log("resync failed", error);
      this.emit("error", { message: "resync failed: " + (error as Error).message });
      this.audit("error", { message: "resync failed: " + (error as Error).message });
    } finally {
      this.end();
    }
  }

  private async pullAll(alive: () => boolean): Promise<void> {
    const recs = [...this.files.values()].filter((fileRecord) => !fileRecord.deleted && isDocType(fileRecord.type));

    recs.sort((fileRecord, otherRecord) => Number(this.docs.has(otherRecord.file)) - Number(this.docs.has(fileRecord.file)));
    const batch = this.o.pullBatch ?? PULL_BATCH;

    for (let i = 0; i < recs.length && alive(); i += batch) {
      await Promise.all(recs.slice(i, i + batch).map((fileRecord) => this.pull(fileRecord.file)));
    }
  }

  // ---------- index ----------

  private metaFor(fileRecord: FileRec): string {
    return b64enc(this.o.codec.seal("meta", fileRecord.file, enc.encode(JSON.stringify({ path: fileRecord.path, dev: this.o.deviceName }))));
  }

  private async markIndexPending(fileRecord: FileRec): Promise<number> {
    await this.persistRec(fileRecord);
    const ver = (this.pendingIdxVer.get(fileRecord.file) ?? 0) + 1;

    this.pendingIdxVer.set(fileRecord.file, ver);
    this.pendingIdx.add(fileRecord.file);
    await this.o.kv.set(PREFIX.PENDING_INDEX + fileRecord.file, ver);

    return ver;
  }

  private async putIndex(fileRecord: FileRec): Promise<void> {
    const ver = await this.markIndexPending(fileRecord);

    if (this.transport.connected) this.background("index put " + fileRecord.path, this.sendIndexPut(fileRecord, ver));
  }

  private async sendIndexPut(fileRecord: FileRec, ver: number): Promise<void> {
    this.begin(fileRecord.file);

    try {
      const putReply = await this.transport.request({
        "t": "index_put",
        entry: { file: fileRecord.file, type: fileRecord.type, path_key: fileRecord.pathKey, meta: this.metaFor(fileRecord), blob: fileRecord.blob, deleted: fileRecord.deleted },
      });

      if (putReply.t === "reject") {
        await this.onConflict(fileRecord, putReply.file);

        return;
      }

      await this.onIndexAck(fileRecord, ver, expectReply(putReply, "ack", "index put failed").rev!);
    } catch (error) {
      this.log("index put failed", error);
      this.emit("error", { path: fileRecord.path, message: "index put failed: " + (error as Error).message });
      this.audit("error", { path: fileRecord.path, doc: fileRecord.file, message: "index put failed: " + (error as Error).message });
    } finally {
      this.end(fileRecord.file);
    }
  }

  private async onIndexAck(fileRecord: FileRec, ver: number, ackRev: number): Promise<void> {
    const cur = this.files.get(fileRecord.file);

    if (cur) {
      cur.rev = Math.max(cur.rev, ackRev);
      await this.persistRec(cur);
    }

    await this.bumpIndexRev(ackRev);
    const prefix = this.pluginFile(fileRecord.path);

    if (prefix?.file === MANIFEST_FILE && !fileRecord.deleted) await this.o.kv.set(PREFIX.PREV_REV + prefix.id, ackRev);

    if (this.pendingIdxVer.get(fileRecord.file) === ver) await this.clearPendingIndex(fileRecord.file, ackRev);

    if (cur && !cur.deleted && isDocType(cur.type)) await this.pushDiff(await this.load(cur.file));
  }

  private async clearPendingIndex(file: string, ackRev: number): Promise<void> {
    this.pendingIdx.delete(file);
    this.pendingIdxVer.delete(file);
    await this.o.kv.del(PREFIX.PENDING_INDEX + file);
    const deferred = this.deferredEntries.get(file);

    this.deferredEntries.delete(file);

    if (deferred && deferred.rev > ackRev) this.queueInbox("deferred entry", () => this.applyEntry(deferred));
  }

  private async sendPendingIndex(): Promise<void> {
    const jobs: Promise<void>[] = [];

    for (const id of [...this.pendingIdx]) {
      const fileRecord = this.files.get(id);

      if (fileRecord) jobs.push(this.sendIndexPut(fileRecord, this.pendingIdxVer.get(id) ?? 1));
    }

    await Promise.all(jobs);
  }

  private async onConflict(fileRecord: FileRec, otherId: string): Promise<void> {
    const cur = this.files.get(fileRecord.file);

    if (!cur) return;

    await this.lock(cur.file, () => this.loseCollision(cur, otherId));
  }

  private collisionSettled(cur: FileRec, otherId: string): boolean {
    return cur.deleted || this.files.get(cur.file) !== cur || this.conflicts.get(cur.file)?.other === otherId;
  }

  private async loseCollision(cur: FileRec, otherId: string): Promise<void> {
    if (this.collisionSettled(cur, otherId)) return;

    if (adoptsWithoutCompare(cur)) {
      await this.adopt(cur, otherId);

      return;
    }

    this.collisionHold.add(otherId);
    let held = false;

    try {
      const verdict = await this.collisionVerdict(cur, otherId);

      if (verdict === "adopt") {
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
    if (cur.type !== FileType.Note && cur.type !== FileType.Canvas) return "split";

    const same = await this.sameContent(cur, otherId);

    if (same === "equal") return "adopt";

    if (same !== "undecided") return "split";

    return this.waitForDecision(cur, otherId);
  }

  /** Waits for the other file to finish loading. After the wait, both files stay. */
  private waitForDecision(cur: FileRec, otherId: string): "hold" | "split" {
    const wait = this.o.collisionWaitMs ?? COLLISION_WAIT_MS;
    let since = this.collisionSince.get(cur.file);

    if (since === undefined) {
      since = Date.now();
      this.collisionSince.set(cur.file, since);
      this.startTimer("c:" + cur.file, wait + COLLISION_RETRY_SLACK_MS, () => this.retryCollision(otherId));
    }

    if (Date.now() - since >= wait) return "split";

    this.undecided.set(otherId, cur.file);

    return "hold";
  }

  private async keepBoth(cur: FileRec, otherId: string): Promise<void> {
    const origPath = cur.path;
    const newPath = this.uniquePath(cur.path);
    const message = `same path as another file, renamed from ${cur.path}`;

    this.emit("conflict", { path: newPath, message, pending: cur.type !== FileType.Blob });
    this.audit("conflict", { path: newPath, doc: cur.file, other: otherId, message });
    await this.moveRec(cur, newPath);

    if (cur.type !== FileType.Blob) await this.addConflict({ file: cur.file, other: otherId, origPath, kind: "text" });
  }

  private async pullOther(otherId: string): Promise<void> {
    const fileRecord = this.files.get(otherId);

    if (!fileRecord || fileRecord.deleted) return;

    if (!isDocType(fileRecord.type)) return this.onRemoteBlob(fileRecord);

    this.background("pull " + fileRecord.path, this.pull(otherId));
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

    this.background("collision " + mine.path, this.lock(mineId, () => this.loseCollision(mine, otherId)));
  }

  /** Moves a file on disk and in the index to `newPath`. */
  private async moveRec(fileRecord: FileRec, newPath: string): Promise<void> {
    await this.renameLocal(fileRecord.path, newPath);

    if (this.byPathKey.get(fileRecord.pathKey) === fileRecord.file) this.byPathKey.delete(fileRecord.pathKey);

    fileRecord.path = newPath;
    fileRecord.pathKey = this.o.codec.pathKey(newPath);
    fileRecord.format = formatFor(newPath, fileRecord.type);
    this.byPathKey.set(fileRecord.pathKey, fileRecord.file);
    await this.putIndex(fileRecord);
  }

  /** Compares the local file `cur` with the live file `otherId`. Pulls the other file. */
  private async sameContent(cur: FileRec, otherId: string): Promise<"equal" | "different" | "undecided"> {
    await this.learn(otherId);
    const fileRecord = this.files.get(otherId);

    if (!fileRecord || fileRecord.deleted || fileRecord.type !== cur.type || !this.transport.connected) return "different";

    const disk = (await this.o.fs.stat(cur.path)) ? await this.o.fs.read(cur.path) : null;

    if (disk === null) return "different";

    return this.compareRemote(fileRecord, disk);
  }

  private async compareRemote(fileRecord: FileRec, disk: string): Promise<"equal" | "different" | "undecided"> {
    const fmt = fileRecord.format ?? Format.Text;

    await this.pull(fileRecord.file);
    const docState = await this.load(fileRecord.file);
    const rendered = renderFile(docState.ydoc, fmt, null);

    if ((this.cursors.get(fileRecord.file) ?? 0) === 0 && rendered.trim() === "" && disk.trim() !== "") return "undecided";

    return contentEqual(fmt, rendered, disk) ? "equal" : "different";
  }

  /** Makes the index entry of `id` known, from the server if needed. */
  private async learn(id: string): Promise<void> {
    if (this.files.has(id)) return;

    await this.requestIndex(Math.max(0, this.indexRev - 1));
  }

  private async addConflict(conflict: PendingConflict): Promise<void> {
    this.conflicts.set(conflict.file, conflict);
    await this.o.kv.set(PREFIX.CONFLICT + conflict.file, conflict);
  }

  private async clearConflictsOf(id: string): Promise<void> {
    for (const conflict of [...this.conflicts.values()]) {
      if (conflict.file !== id && conflict.other !== id) continue;

      this.conflicts.delete(conflict.file);
      await this.o.kv.del(PREFIX.CONFLICT + conflict.file);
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

    if (!conflict || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error(CONFLICT_GONE);

    if (conflict.kind === "blob") throw new Error("not a text conflict");

    return { mine: await this.currentText(mine.path), theirs: await this.currentText(theirs.path) };
  }

  private liveSides(file: string): { mine: FileRec; theirs: FileRec } {
    const conflict = this.conflicts.get(file);
    const mine = this.files.get(file);
    const theirs = conflict && this.files.get(conflict.other);

    if (!conflict || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error(CONFLICT_GONE);

    return { mine, theirs };
  }

  /** Device, time and size of the two sides of a conflict. The device of the remote side is not known. */
  async conflictInfo(file: string): Promise<{ mine: { device: string; mtime: number; size: number }; theirs: { device: string | null; size: number } }> {
    const { mine, theirs } = this.liveSides(file);
    const fileStat = await this.o.fs.stat(mine.path);
    const stamp = await this.o.fs.stat(theirs.path);

    return {
      mine: { device: this.o.deviceName, mtime: fileStat?.mtime ?? 0, size: fileStat?.size ?? 0 },
      theirs: { device: null, size: stamp?.size ?? 0 },
    };
  }

  private async dropLocal(fileRecord: FileRec): Promise<void> {
    await this.lock(fileRecord.file, async () => {
      await this.removeLocal(fileRecord);
      await this.localDeleted(fileRecord);
    });
  }

  /** Keeps my copy of a blob conflict: its bytes replace the other file. */
  private async keepMineBlob(mine: FileRec | undefined, theirs: FileRec | undefined): Promise<void> {
    if (!theirs || theirs.deleted || !mine || mine.deleted || !(await this.o.fs.stat(mine.path))) return;

    const diskBytes = await this.o.fs.readBinary(mine.path);

    await this.dropLocal(mine);
    await this.lock(theirs.file, async () => {
      await this.o.fs.writeBinary(theirs.path, diskBytes);

      if (await this.uploadBlob(theirs)) await this.putIndex(theirs);
    });
  }

  private async keepMineText(mine: FileRec | undefined, theirs: FileRec | undefined, origPath: string): Promise<void> {
    if (theirs && !theirs.deleted) await this.dropLocal(theirs);

    if (mine && !mine.deleted) await this.lock(mine.file, () => this.moveRec(mine, origPath));
  }

  async resolveConflict(file: string, choice: ConflictChoice): Promise<void> {
    const conflict = this.conflicts.get(file);

    if (!conflict) throw new Error(CONFLICT_GONE);

    const mine = this.files.get(file);
    const theirs = this.files.get(conflict.other);

    if (choice === "theirs" && mine && !mine.deleted) await this.dropLocal(mine);

    if (choice === "mine" && conflict.kind === "blob") await this.keepMineBlob(mine, theirs);
    else if (choice === "mine") await this.keepMineText(mine, theirs, conflict.origPath);

    this.conflicts.delete(file);
    await this.o.kv.del(PREFIX.CONFLICT + file);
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
    await this.o.kv.del(PREFIX.PENDING_INDEX + mine.file);
    this.files.delete(mine.file);

    if (this.byPathKey.get(mine.pathKey) === mine.file) this.byPathKey.delete(mine.pathKey);

    await this.o.kv.del(PREFIX.INDEX + mine.file);
    this.cursors.delete(mine.file);
    await this.o.kv.del(PREFIX.CURSOR + mine.file);
    this.dirty.delete(mine.file);
    await this.o.kv.del(PREFIX.DIRTY + mine.file);
    await this.o.kv.del(PREFIX.STATE_VECTOR + mine.file);
    this.setLastHash(mine.file, undefined);
    this.setBlobState(mine.file, null);
    this.markBlobPending(mine.file, false);
  }

  private async adopt(mine: FileRec, otherId: string): Promise<void> {
    // A reconcile of the other file before the merge would move the local file aside.
    this.collisionHold.add(otherId);

    try {
      await this.replaceByOther(mine, otherId);
    } finally {
      this.collisionHold.delete(otherId);
    }

    if (this.files.has(otherId)) await this.reconcile(otherId);
  }

  /** Removes the local file record and takes the other file in its place. */
  private async replaceByOther(mine: FileRec, otherId: string): Promise<void> {
    this.emit("conflict", { path: mine.path, message: "adopted the remote file" });
    this.audit("conflict", { path: mine.path, doc: mine.file, other: otherId, message: "adopted the remote file" });

    if (mine.rev > 0) {
      await this.tombstone(mine);
    } else {
      await this.forgetUnsynced(mine);
    }

    const docState = this.docs.get(mine.file);

    if (docState) await this.unload(docState);

    await this.learn(otherId);
    const fileRecord = this.files.get(otherId);

    if (!fileRecord) return;

    const merge = mine.type === FileType.Data || mine.type === FileType.Config;

    if (merge && !this.lastHash.has(otherId)) this.setLastHash(otherId, "adopted");

    await this.pull(otherId);

    if (merge) await this.mergeIntoDisk(fileRecord);
  }

  /** Puts the keys of the file on disk into the shared document. The next reconcile writes the result to disk,
   *  also when a remote update arrives before it. */
  private async mergeIntoDisk(fileRecord: FileRec): Promise<void> {
    if (!fileRecord.format || !(await this.o.fs.stat(fileRecord.path))) return;

    const disk = await this.o.fs.read(fileRecord.path);
    const docState = await this.load(fileRecord.file);
    const remote = renderFile(docState.ydoc, fileRecord.format, disk);
    const merged = fileRecord.path === this.sharedPath ? mergeIdLists(remote, disk) : mergeData(fileRecord.format, remote, disk);

    if (merged === null) return;

    if (!contentEqual(fileRecord.format, merged, remote) && !applyFile(docState.ydoc, fileRecord.format, merged, LOCAL)) return;

    this.setLastHash(fileRecord.file, fastHash(disk));
  }

  /** Called when a write was refused because the file changed since we read it. Adds the user's edit to the doc and writes the merge of both edits. */
  private async writeMerged(fileRecord: FileRec, docState: DocState, format: Format, disk: string, rendered: string): Promise<boolean> {
    if (!(await this.o.fs.stat(fileRecord.path))) return false;

    const ours = await this.o.fs.read(fileRecord.path);
    const merged = merge3(disk, ours, rendered);

    if (merged === null) return false;

    if (!applyFile(docState.ydoc, format, merged, LOCAL)) return false;

    this.tag(fileRecord.path, merged);

    if (!(await this.o.fs.write(fileRecord.path, merged, ours))) return false;

    this.setLastHash(fileRecord.file, fastHash(merged));
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (fileStat) this.setStat(fileRecord.file, fileStat);

    await this.pushDiff(docState);

    return true;
  }

  private liveCount(): number {
    let num = 0;

    for (const fileRecord of this.files.values()) if (!fileRecord.deleted) num++;

    return num;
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

  private async allowRemoteDeletes(entries: any[]): Promise<boolean> {
    return this.massGuard(entries.filter((entry) => this.deletesLive(entry)).length, "remote deletes");
  }

  private deletesLive(entry: any): boolean {
    const old = this.files.get(entry.file);

    return !!entry.deleted && !!old && !old.deleted && entry.rev > old.rev && this.synced(old.path);
  }

  /** Decrypts an index entry into a record. Returns null when the entry cannot be read. */
  private parseEntry(entry: any): FileRec | null {
    if (this.skipUnknownType(entry.file, entry.type)) return null;

    let path: string;

    try {
      const meta = JSON.parse(dec.decode(this.o.codec.open("meta", entry.file, b64dec(entry.meta))));

      path = meta.path;

      if (typeof meta.dev === "string") this.senders.set(entry.file, meta.dev);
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

  /** A remote delete of a doc that was edited here: keep the local file and upload it again. */
  private async keepEditedDoc(old: FileRec): Promise<void> {
    this.keptAfterDelete.add(old.path);
    this.setLastHash(old.file, undefined);
    this.setStat(old.file, null);
    const docState = this.docs.get(old.file);

    if (docState?.bound) docState.bound.handle.destroy();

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

    if (!this.synced(old.path)) return;

    if (keepDoc) return this.keepEditedDoc(old);

    if (old.type === FileType.Blob && (await this.blobEditedLocally(old))) return this.keepEditedBlob(old);

    const plugin = this.pluginFile(old.path);

    if (plugin) return this.deletePluginFile(old, plugin.id);

    this.emit("delete", { path: old.path, message: "remote" });
    await this.removeLocal(old);
  }

  private async onRemoteRename(old: FileRec, fileRecord: FileRec): Promise<void> {
    this.emit("rename", { path: fileRecord.path, message: `from ${old.path}` });
    await this.renameLocal(old.path, fileRecord.path);
    this.selfOp("del:" + old.path);

    try {
      await this.o.fs.pruneEmptyDirs(old.path);
    } catch (error) {
      this.log("prune failed", old.path, error);
    }
  }

  /** Starts the collision handling when another live file of this device holds the path. Returns true for a doc. */
  private startCollision(holder: FileRec | undefined, fileRecord: FileRec): boolean {
    if (!holder || holder.deleted || !this.pendingIdx.has(holder.file)) return false;

    const collided = isDocType(fileRecord.type);

    if (collided) this.collisionHold.add(fileRecord.file);

    this.background("collision " + holder.path, this.lock(holder.file, () => this.loseCollision(holder, fileRecord.file)));

    return collided;
  }

  /** Keeps the entry for later when this device has an index change of the file that is not sent yet. */
  private deferEntry(entry: any): boolean {
    if (!this.pendingIdx.has(entry.file)) return false;

    const deferred = this.deferredEntries.get(entry.file);

    if (!deferred || entry.rev > deferred.rev) this.deferredEntries.set(entry.file, entry);

    return true;
  }

  private async applyOld(old: FileRec | undefined, fileRecord: FileRec): Promise<void> {
    if (!old || old.deleted) return;

    if (fileRecord.deleted) await this.onRemoteDelete(old);
    else await this.onRemoteChange(old, fileRecord);

    if (this.byPathKey.get(old.pathKey) === old.file) this.byPathKey.delete(old.pathKey);
  }

  private async onRemoteChange(old: FileRec, fileRecord: FileRec): Promise<void> {
    if (isDocType(old.type) !== isDocType(fileRecord.type)) await this.lock(old.file, () => this.receiveConversion(old, fileRecord));

    if (old.path !== fileRecord.path) await this.onRemoteRename(old, fileRecord);
  }

  /** Stores the record. Returns the other file that holds the same path, if any. */
  private async installRec(fileRecord: FileRec): Promise<FileRec | undefined> {
    const holderId = fileRecord.deleted ? undefined : this.byPathKey.get(fileRecord.pathKey);
    const holder = holderId && holderId !== fileRecord.file ? this.files.get(holderId) : undefined;

    this.files.set(fileRecord.file, fileRecord);

    if (!fileRecord.deleted) this.byPathKey.set(fileRecord.pathKey, fileRecord.file);

    if (fileRecord.deleted) await this.clearConflictsOf(fileRecord.file);

    await this.persistRec(fileRecord);

    return holder;
  }

  private async applyEntry(entry: any): Promise<void> {
    if (this.deferEntry(entry)) return;

    const old = this.files.get(entry.file);

    if (old && entry.rev <= old.rev) return;

    const fileRecord = this.parseEntry(entry);

    if (!fileRecord) return;

    await this.applyOld(old, fileRecord);
    const collided = this.startCollision(await this.installRec(fileRecord), fileRecord);

    if (fileRecord.deleted) return;

    if (!old || old.deleted) this.emit("create", { path: fileRecord.path, message: "remote" });

    if (collided) return;

    await this.afterApply(fileRecord, old);
  }

  private async afterApply(fileRecord: FileRec, old: FileRec | undefined): Promise<void> {
    if (!isDocType(fileRecord.type)) return this.onRemoteBlob(fileRecord);

    if ((!old || old.deleted || !isDocType(old.type)) && this.transport.connected) this.background("pull " + fileRecord.path, this.pull(fileRecord.file));
  }

  private clearDirty(id: string): void {
    this.dirty.delete(id);
    void this.o.kv.del(PREFIX.DIRTY + id);
  }

  private async docEditedLocally(fileRecord: FileRec): Promise<boolean> {
    if (this.dirty.has(fileRecord.file)) return true;

    if (!(await this.o.fs.stat(fileRecord.path))) return false;

    return fastHash(await this.o.fs.read(fileRecord.path)) !== this.lastHash.get(fileRecord.file);
  }

  private async blobEditedLocally(fileRecord: FileRec): Promise<boolean> {
    if (!(await this.o.fs.stat(fileRecord.path))) return false;

    if (this.blobPending.has(fileRecord.file)) return true;

    const synced = this.blobState.get(fileRecord.file);

    if (!synced) return false;

    return (await sha256Hex(await this.o.fs.readBinary(fileRecord.path))) !== synced.plain;
  }

  private async removeLocal(fileRecord: FileRec): Promise<void> {
    this.selfOp("del:" + fileRecord.path);

    try {
      if (await this.o.fs.stat(fileRecord.path)) await this.o.fs.remove(fileRecord.path);

      await this.o.fs.pruneEmptyDirs(fileRecord.path);
    } catch (error) {
      this.log("remove failed", fileRecord.path, error);
    }

    const docState = this.docs.get(fileRecord.file);

    if (docState?.bound) docState.bound.handle.destroy();

    this.setLastHash(fileRecord.file, undefined);
    this.setStat(fileRecord.file, null);
    this.setBlobState(fileRecord.file, null);
    this.markBlobPending(fileRecord.file, false);
  }

  private async renameLocal(from: string, to: string): Promise<void> {
    this.selfOp(`mv:${from}>${to}`);

    try {
      if (await this.o.fs.stat(from)) await this.o.fs.rename(from, to);
    } catch (error) {
      this.log("rename failed", from, to, error);
    }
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

    if (fileRecord && !fileRecord.deleted) this.background("delete " + path, this.lock(fileRecord.file, async () => void (this.skipExcluded(fileRecord) || (await this.localDeleted(fileRecord)))));
  }

  /** True for a file whose local delete does not reach the other devices: a path that does not sync here, or a
   *  bundle file of a plugin that does not run here. For the bundle file it forgets the local copy, so that the
   *  next `applyBundle` downloads it again. */
  private skipExcluded(fileRecord: FileRec): boolean {
    const prefix = this.pluginFile(fileRecord.path);

    if (!prefix || this.o.settings().pluginRuns(prefix.id)) return !this.synced(fileRecord.path);

    this.setBlobState(fileRecord.file, null);
    this.setStat(fileRecord.file, null);

    return true;
  }

  /** The IDs of the plugins with a `manifest.json` on the server. */
  remotePlugins(): string[] {
    const ids = new Set<string>();

    for (const fileRecord of this.files.values()) {
      const prefix = this.pluginFile(fileRecord.path);

      if (!fileRecord.deleted && prefix?.file === MANIFEST_FILE) ids.add(prefix.id);
    }

    return [...ids];
  }

  /** Deletes all files of one plugin, `data.json` included, here and on the server, and removes it from the shared list.
   *  Each device that syncs the plugin then removes it. */
  async deletePlugin(id: string): Promise<void> {
    await this.o.plugins?.removing(id);

    for (const fileRecord of [...this.files.values()]) {
      if (fileRecord.deleted || (this.pluginFile(fileRecord.path)?.id ?? pluginSettingsOf(fileRecord.path, this.o.settings().configDir)) !== id) continue;

      await this.lock(fileRecord.file, async () => {
        await this.removeLocal(fileRecord);
        await this.localDeleted(fileRecord);
      });
    }

    if (this.shared.has(id)) await this.setSharedPlugins([...this.shared].filter((item) => item !== id));
  }

  /** The plugin IDs in the local shared list. */
  sharedPlugins(): ReadonlySet<string> {
    return this.shared;
  }

  /** Writes the shared plugin list. It syncs to the other devices. */
  async setSharedPlugins(ids: Iterable<string>): Promise<void> {
    await this.o.fs.write(this.sharedPath, JSON.stringify([...new Set(ids)].sort(), null, 2));
    await this.sharedWritten();
  }

  /** With plugin code sync on: creates the shared list from the local `community-plugins.json`
   *  when neither the server nor the disk has it. */
  async ensureSharedPlugins(): Promise<void> {
    if (!this.o.pluginOverrides?.()) return;

    const fileRecord = this.recByPath(this.sharedPath);

    if ((fileRecord && !fileRecord.deleted) || (await this.o.fs.stat(this.sharedPath))) return;

    const ids = (await this.readIds(this.enabledPath)) ?? new Set<string>();

    ids.delete(PLUGIN_ID);
    await this.setSharedPlugins(ids);
  }

  /** Writes `community-plugins.json` as Obsink's own write, so it does not change the shared list. */
  async writeEnabled(ids: Iterable<string>): Promise<void> {
    const want = new Set(ids);
    const cur = await this.readIds(this.enabledPath);

    this.enabled = want;

    if (cur && cur.size === want.size && [...want].every((id) => cur.has(id))) return;

    const listText = JSON.stringify([...want], null, 2);

    this.tag(this.enabledPath, listText);
    await this.o.fs.write(this.enabledPath, listText);
  }

  private async readIds(path: string): Promise<Set<string> | null> {
    try {
      const parsedIds = JSON.parse(await this.o.fs.read(path));

      return Array.isArray(parsedIds) ? new Set(parsedIds.filter((item): item is string => typeof item === "string")) : null;
    } catch {
      return null;
    }
  }

  /** After a write of the shared list: installs the bundles that now run here and tells the app. */
  private async sharedWritten(): Promise<void> {
    const next = await this.readIds(this.sharedPath);

    if (!next) return;

    const changed = [...new Set([...next, ...this.shared])].filter((id) => next.has(id) !== this.shared.has(id));

    if (!changed.length) return;

    this.shared = next;
    await this.pluginToggled(changed);
    this.o.plugins?.sharedChanged();
  }

  /** A local write of `community-plugins.json` that Obsink did not make: plugins turned on or off without an override go to the shared list. */
  private async enabledWritten(): Promise<void> {
    const now = await this.readIds(this.enabledPath);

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

    for (const id of on) await this.lock("bundle:" + id, () => this.applyBundle(id)).catch((error) => this.log(BUNDLE_FAILED, id, error));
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

        this.emit("rename", { path: to, message: `from ${fileRecord.path}` });
        this.audit("rename", { path: to, doc: fileRecord.file, message: `from ${fileRecord.path}` });
        this.byPathKey.delete(fileRecord.pathKey);
        fileRecord.path = to;
        fileRecord.pathKey = this.o.codec.pathKey(to);
        fileRecord.format = formatFor(to, fileRecord.type);
        this.byPathKey.set(fileRecord.pathKey, fileRecord.file);
        await this.putIndex(fileRecord);
      });
    })();

    this.background("rename " + to, renamed);
  }

  private debounceLocal(path: string): void {
    const pendingKey = "p:" + path;
    const timeout = this.timers.get(pendingKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      pendingKey,
      setTimeout(() => {
        this.timers.delete(pendingKey);
        this.background("local change " + path, this.localChanged(path));
      }, this.pluginFile(path) ? (this.o.pluginQuietMs ?? PLUGIN_QUIET_MS) : (this.o.quietMs ?? LOCAL_QUIET_MS)),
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
    if (path === this.enabledPath && !this.stopped) return this.enabledWritten();

    const classified = await this.classifyPath(path);

    if (!classified || !this.active()) return;

    const prefix = this.pluginFile(path);

    if (prefix) return this.scheduleUpload(prefix.id);

    const known = this.recByPath(path);

    if (known && !known.deleted && known.path === path) return this.reconcile(known.file);

    await this.betweenScans(() => this.localFound(path, classified));
  }

  /** A change at a path that no live record names. */
  private async localFound(path: string, classified: { type: FileType; format: Format | null }): Promise<void> {
    if (!this.active()) return;

    const fileRecord = this.recByPath(path);

    if (await this.isFoldedClash(fileRecord, path)) return this.createFoldedName(path, classified.type, classified.format);

    if (fileRecord && !fileRecord.deleted) return this.reconcile(fileRecord.file);

    if (!(await this.o.fs.stat(path))) return;

    await this.createLocal(path, classified.type, classified.format);
  }

  private async localDeleted(fileRecord: FileRec): Promise<void> {
    this.emit("delete", { path: fileRecord.path, message: "local" });
    this.audit("delete", { path: fileRecord.path, doc: fileRecord.file, message: "local", origin: "local" });
    await this.tombstone(fileRecord);
  }

  /** Marks the file deleted and sends the delete to the server. */
  private async tombstone(fileRecord: FileRec): Promise<void> {
    fileRecord.deleted = true;
    this.docs.get(fileRecord.file)?.bound?.handle.destroy();
    await this.clearConflictsOf(fileRecord.file);
    this.clearDirty(fileRecord.file);

    if (this.byPathKey.get(fileRecord.pathKey) === fileRecord.file) this.byPathKey.delete(fileRecord.pathKey);

    this.setLastHash(fileRecord.file, undefined);
    this.setStat(fileRecord.file, null);
    this.setBlobState(fileRecord.file, null);
    this.markBlobPending(fileRecord.file, false);
    await this.putIndex(fileRecord);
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
    const prefix = this.pluginFile(path);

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
    const fileRecord: FileRec = { file: id, type, format, pathKey: this.o.codec.pathKey(path), path, blob: null, deleted: false, rev: 0 };

    this.files.set(id, fileRecord);
    const held = this.byPathKey.get(fileRecord.pathKey);

    if (!held || !this.files.get(held) || this.files.get(held)!.deleted) this.byPathKey.set(fileRecord.pathKey, id);

    let ok = true;

    // Take the lock before the first await: a reconcile of this file must find its content.
    await this.lock(id, async () => {
      await this.persistRec(fileRecord);
      this.setCursor(id, 0);
      ok = await this.loadNewContent(fileRecord, path, format);
    });

    if (!ok) return;

    this.emit("create", { path, size: (await this.o.fs.stat(path))?.size, message: "local" });
    await this.putIndex(fileRecord);
  }

  /** Puts the content of a new local file into its doc, or uploads the blob. Returns false when the upload failed. */
  private async loadNewContent(fileRecord: FileRec, path: string, format: Format | null): Promise<boolean> {
    if (!isDocType(fileRecord.type)) return this.uploadBlob(fileRecord);

    const raw = await this.o.fs.read(path);
    const docState = await this.load(fileRecord.file);

    applyFile(docState.ydoc, format!, raw, LOCAL);
    this.setLastHash(fileRecord.file, fastHash(raw));
    const fileStat = await this.o.fs.stat(path);

    if (fileStat) this.setStat(fileRecord.file, fileStat);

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
    const cands = await this.oldCopyCandidates(path, type, fileStat.mtime);

    if (!cands.length) return null;

    const fmt = format ?? Format.Text;
    const disk = doc ? await this.o.fs.read(path) : "";
    const plain = doc ? "" : await sha256Hex(await this.o.fs.readBinary(path));

    for (const fileRecord of cands) {
      if (!(await this.sameAsRecord(fileRecord, fmt, disk, plain))) continue;

      return fileRecord.deleted ? { kind: "ask", file: fileRecord.file } : { kind: "moved", file: fileRecord.file, to: fileRecord.path };
    }

    return null;
  }

  /** The records a new local file may be an old copy of. Live records come after the deleted ones. */
  private async oldCopyCandidates(path: string, type: FileType, mtime: number): Promise<FileRec[]> {
    const pathKey = this.o.codec.pathKey(path);
    const cands: FileRec[] = [];

    for (const fileRecord of this.files.values()) {
      if (fileRecord.type !== type) continue;

      const match = fileRecord.deleted ? this.deletedMatches(fileRecord, pathKey, mtime) : await this.movedMatches(fileRecord, path);

      if (match) cands.push(fileRecord);
    }

    return cands.sort((fileRecord, otherRecord) => Number(fileRecord.deleted) - Number(otherRecord.deleted));
  }

  /** A deleted record at the same path, from before this device saw the local file. */
  private deletedMatches(fileRecord: FileRec, pathKey: string, mtime: number): boolean {
    const seenAt = this.seen.get(fileRecord.file);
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

  private async sameAsRecord(fileRecord: FileRec, fmt: Format, disk: string, plain: string): Promise<boolean> {
    if (!isDocType(fileRecord.type)) {
      const blobBytes = await this.downloadBlob(fileRecord);

      return !!blobBytes && (await sha256Hex(blobBytes)) === plain;
    }

    if (!this.cursors.has(fileRecord.file)) await this.pull(fileRecord.file);

    const docState = await this.load(fileRecord.file);

    return this.cursors.has(fileRecord.file) && contentEqual(fmt, renderFile(docState.ydoc, fmt, disk), disk);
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
  private async takeRenameMatch(byHash: Map<string, FileRec[]>, file: { path: string; type: FileType }): Promise<FileRec | undefined> {
    const byPath = classify(file.path, this.o.settings())?.type ?? file.type;

    for (const type of new Set([file.type, byPath])) {
      const contentHash = isDocType(type) ? fastHash(await this.o.fs.read(file.path)) : await sha256Hex(await this.o.fs.readBinary(file.path));
      const list = byHash.get(type + ":" + contentHash) ?? [];
      const found = list.findIndex((fileRecord) => this.keepsType(fileRecord, file.path));

      if (found >= 0) return list.splice(found, 1)[0];
    }
  }

  private recordsByHash(missing: FileRec[]): Map<string, FileRec[]> {
    const byHash = new Map<string, FileRec[]>();

    for (const fileRecord of missing) {
      const contentHash = isDocType(fileRecord.type) ? this.lastHash.get(fileRecord.file) : this.blobState.get(fileRecord.file)?.plain;

      if (!contentHash) continue;

      const cacheKey = fileRecord.type + ":" + contentHash;

      byHash.set(cacheKey, [...(byHash.get(cacheKey) ?? []), fileRecord]);
    }

    return byHash;
  }

  private async renameRec(fileRecord: FileRec, file: { path: string; format: Format | null }): Promise<void> {
    this.emit("rename", { path: file.path, message: `from ${fileRecord.path}` });
    this.audit("rename", { path: file.path, doc: fileRecord.file, message: `from ${fileRecord.path}` });
    this.byPathKey.delete(fileRecord.pathKey);
    fileRecord.path = file.path;
    fileRecord.pathKey = this.o.codec.pathKey(file.path);
    fileRecord.format = formatFor(file.path, fileRecord.type);
    this.byPathKey.set(fileRecord.pathKey, fileRecord.file);
    await this.putIndex(fileRecord);
  }

  /** Reconciles one file of a scan whose record is live. */
  private async scanKnown(fileRecord: FileRec, path: string, cell: { type: FileType; format: Format | null }, paths: string[]): Promise<void> {
    if (fileRecord.path !== path && paths.includes(fileRecord.path)) return this.createFoldedName(path, cell.type, cell.format);

    const fileStat = await this.o.fs.stat(path);
    const cached = this.stats.get(fileRecord.file);
    const known = isDocType(fileRecord.type) ? this.lastHash.has(fileRecord.file) : this.blobState.has(fileRecord.file);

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
      const prefix = this.pluginFile(path);

      if (prefix) bundles.add(prefix.id);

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

    for (const fileRecord of [...this.files.values()]) {
      const known = isDocType(fileRecord.type) ? this.lastHash.has(fileRecord.file) : this.blobState.has(fileRecord.file);

      if (!fileRecord.deleted && known && !seen.has(fileRecord.path) && !(await this.o.fs.stat(fileRecord.path))) missingAll.push(fileRecord);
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
    const handled = await this.matchRenames(fresh, missingAll).catch((error) => (this.log("rename match failed", error), new Set<string>()));

    for (const scanFresh of fresh) {
      if (handled.has(scanFresh.path)) continue;

      try {
        await this.createLocal(scanFresh.path, scanFresh.type, scanFresh.format);
      } catch (error) {
        this.log("scan item failed", scanFresh.path, error);
      }
    }

    for (const id of bundles) await this.uploadBundle(id).catch((error) => this.log("plugin upload failed", id, error));

    const missing = missingAll.filter((fileRecord) => !this.renamedInScan.has(fileRecord.file));

    this.renamedInScan.clear();

    if (!(await this.massGuard(missing.filter((fileRecord) => !this.skipExcluded(fileRecord)).length, "local deletes"))) return;

    for (const fileRecord of missing) {
      await this.lock(fileRecord.file, async () => void (this.skipExcluded(fileRecord) || (await this.localDeleted(fileRecord))));
    }
  }

  // ---------- reconcile disk <-> CRDT ----------

  private scheduleReconcile(id: string): void {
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

  reconcile(id: string): Promise<void> {
    return this.lock(id, () => this.reconcileInner(id));
  }

  /** False for a path that this device leaves alone, on disk and on the server. */
  private synced(path: string): boolean {
    return !!classify(path, this.o.settings());
  }

  private async reconcileInner(id: string): Promise<void> {
    const fileRecord = this.files.get(id);

    if (!fileRecord || fileRecord.deleted || this.stopped) return;

    if (!this.synced(fileRecord.path)) return;

    if (!isDocType(fileRecord.type)) return this.reconcileBlob(fileRecord);

    if (this.collisionHold.has(fileRecord.file)) return;

    const docState = await this.load(id);

    if (!docState.bound) return this.reconcileDoc(fileRecord, docState);

    await this.editorSaved(fileRecord);
    const target = docState.ver > 0 ? await this.conversion(fileRecord) : null;

    if (target) await this.convertType(fileRecord, target);
  }

  /** The editor of a bound note writes the disk, and the binding put each of its texts in the doc. So the disk text is known. */
  private async editorSaved(fileRecord: FileRec): Promise<void> {
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (!fileStat) return;

    this.setLastHash(fileRecord.file, fastHash(await this.o.fs.read(fileRecord.path)));
    this.setStat(fileRecord.file, fileStat);
  }

  private async reconcileDoc(fileRecord: FileRec, docState: DocState): Promise<void> {
    const id = fileRecord.file;
    const exists = !!(await this.o.fs.stat(fileRecord.path));
    const gate = this.reconcileGate(id, exists);

    if (gate === "delete") return this.localDeleted(fileRecord);

    if (gate === "skip") return;

    if (!(await this.syncAndConvert(fileRecord, docState, exists ? await this.o.fs.read(fileRecord.path) : null))) return;

    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (fileStat) this.setStat(id, fileStat);

    if (fileRecord.path === this.sharedPath) this.background("shared plugin list", this.sharedWritten());

    await this.pushDiff(docState);
  }

  /** Syncs the disk text with the doc and converts an edited file. Returns false when the reconcile must end here. */
  private async syncAndConvert(fileRecord: FileRec, docState: DocState, disk: string | null): Promise<boolean> {
    const id = fileRecord.file;
    const target = disk !== null && this.editedOnDisk(id, disk) ? await this.conversion(fileRecord) : null;

    if (target && !isDocType(target.type)) this.noPush.add(id);

    try {
      if (!(await this.syncDisk(fileRecord, docState, disk))) return false;

      if (target) await this.convertType(fileRecord, target);

      return !target;
    } finally {
      this.noPush.delete(id);
    }
  }

  /** True when a synced file holds text that the engine did not write or read before. */
  private editedOnDisk(id: string, disk: string): boolean {
    const contentHash = fastHash(disk);

    return this.lastHash.has(id) && contentHash !== this.lastHash.get(id);
  }

  /** Merges the disk text and the doc. Returns false when the reconcile must end here. */
  private async syncDisk(fileRecord: FileRec, docState: DocState, disk: string | null): Promise<boolean> {
    const id = fileRecord.file;
    const format = fileRecord.format ?? Format.Text;
    const merged = await this.mergeDisk(fileRecord, docState, format, disk, !this.lastHash.has(id));

    if (merged.stop) return false;

    return this.writeRendered(fileRecord, docState, format, merged.disk);
  }

  /** Decides whether a doc is reconciled now, skipped, or its missing file is a local delete. */
  private reconcileGate(id: string, exists: boolean): "go" | "skip" | "delete" {
    if (!exists && this.lastHash.has(id)) return "delete";

    if (!this.cursors.has(id)) return "skip";

    if (exists && !this.lastHash.has(id) && this.pulling.has(id)) return "skip";

    return "go";
  }

  /** Puts the disk text into the doc. A different disk copy of an unknown file moves aside. */
  private async mergeDisk(fileRecord: FileRec, docState: DocState, format: Format, disk: string | null, unknownHash: boolean): Promise<{ stop: boolean; disk: string | null }> {
    const id = fileRecord.file;

    if (disk === null || fastHash(disk) === this.lastHash.get(id)) return { stop: false, disk };

    const remote = renderFile(docState.ydoc, format, disk);

    if (unknownHash && remote !== "" && remote !== disk && !contentEqual(format, remote, disk)) {
      await this.moveDiskAside(fileRecord);

      return { stop: false, disk: null };
    }

    this.log("apply disk", fileRecord.path);

    if (applyFile(docState.ydoc, format, disk, LOCAL)) {
      this.invalid.delete(id);

      return { stop: false, disk };
    }

    if (!this.invalid.has(id)) {
      this.invalid.add(id);
      this.emit("error", { path: fileRecord.path, message: "file is not valid, not synced until it is" });
    }

    return { stop: true, disk };
  }

  private async moveDiskAside(fileRecord: FileRec): Promise<void> {
    const alt = this.uniquePath(fileRecord.path);

    this.emit("conflict", { path: alt, message: `renamed from ${fileRecord.path}` });
    this.audit("conflict", { path: alt, doc: fileRecord.file, message: `disk copy differs from the synced file, renamed from ${fileRecord.path}` });
    await this.renameLocal(fileRecord.path, alt);
    this.debounceLocal(alt);
  }

  /** Writes the doc text to disk when it differs. Returns false when the reconcile must end here. */
  private async writeRendered(fileRecord: FileRec, docState: DocState, format: Format, disk: string | null): Promise<boolean> {
    const id = fileRecord.file;
    const rendered = renderFile(docState.ydoc, format, disk);

    if (disk !== null && rendered !== disk && contentEqual(format, rendered, disk)) {
      this.setLastHash(id, fastHash(disk));

      return true;
    }

    if (rendered === disk) {
      this.setLastHash(id, fastHash(rendered));

      return true;
    }

    if (rendered === "" && disk !== null && disk !== "" && this.lastHash.has(id)) return false;

    return this.writeDisk(fileRecord, docState, format, disk, rendered);
  }

  private async writeDisk(fileRecord: FileRec, docState: DocState, format: Format, disk: string | null, rendered: string): Promise<boolean> {
    this.tag(fileRecord.path, rendered);

    if (!(await this.o.fs.write(fileRecord.path, rendered, disk ?? undefined))) {
      if (disk === null || !(await this.writeMerged(fileRecord, docState, format, disk, rendered))) this.scheduleReconcile(fileRecord.file);

      return false;
    }

    this.setLastHash(fileRecord.file, fastHash(rendered));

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
    const docState = await this.load(id);

    docState.bound?.handle.destroy();
    await this.cursorWrites.get(id);
    this.docs.delete(id);
    docState.awareness?.destroy();
    await docState.persistence?.clearData();
    docState.ydoc.destroy();
    this.cursors.delete(id);
    this.snapUpto.delete(id);
    this.invalid.delete(id);
    this.broken.delete(id);
    this.clearDirty(id);
    this.setLastHash(id, undefined);

    for (const prefix of [PREFIX.CURSOR, PREFIX.SNAPSHOT, PREFIX.STATE_VECTOR]) await this.o.kv.del(prefix + id);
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
    this.setBlobState(fileRecord.file, { blob: "", plain: "" });
    this.markBlobPending(fileRecord.file, true);
    await this.persistRec(fileRecord);

    if (await this.uploadBlob(fileRecord)) await this.putIndex(fileRecord);
  }

  /** Puts the file into the doc that the server has for this ID. Without a connection, the next scan tries again.
   *  Runs in the background: the pull needs the lock of the file. */
  private convertFromBlob(fileRecord: FileRec, target: Classified): void {
    const id = fileRecord.file;

    if (!this.transport.connected || this.converting.has(id)) return;

    this.converting.add(id);

    const work = async () => {
      await this.dropDoc(id);

      if (await this.pull(id)) await this.lock(id, () => this.pushAsDoc(fileRecord, target));
    };

    this.background("convert " + fileRecord.path, work().finally(() => this.converting.delete(id)));
  }

  private async pushAsDoc(fileRecord: FileRec, target: Classified): Promise<void> {
    const id = fileRecord.file;
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (this.files.get(id) !== fileRecord || fileRecord.deleted || !fileStat) return;

    const disk = await this.o.fs.read(fileRecord.path);
    const docState = await this.load(id);
    const isText = enc.encode(disk).length === fileStat.size;

    if (!isText || !applyFile(docState.ydoc, target.format!, disk, LOCAL)) {
      await this.dropDoc(id);

      if (await this.uploadBlob(fileRecord)) await this.putIndex(fileRecord);

      return;
    }

    this.setBlobState(id, null);
    this.markBlobPending(id, false);
    Object.assign(fileRecord, target, { blob: null });
    this.setLastHash(id, fastHash(disk));
    this.setStat(id, fileStat);
    await this.putIndex(fileRecord);
  }

  /** An entry turned a doc into a blob, or back. A local edit stays as a conflict copy. */
  private async receiveConversion(old: FileRec, fileRecord: FileRec): Promise<void> {
    const id = old.file;
    const edited = isDocType(old.type) ? await this.docEditedLocally(old) : await this.blobEditedLocally(old);

    await this.dropDoc(id);
    this.setBlobState(id, null);
    this.markBlobPending(id, false);
    this.setStat(id, null);

    if (edited) return this.keepBlobCopy(old);

    if (!(await this.o.fs.stat(old.path))) return;

    if (isDocType(fileRecord.type)) this.setLastHash(id, fastHash(await this.o.fs.read(old.path)));
    // An empty synced blob differs from the new one, so the download replaces the unchanged file.
    else this.setBlobState(id, { blob: "", plain: await sha256Hex(await this.o.fs.readBinary(old.path)) });
  }

  // ---------- blobs ----------

  private async localManifestVersion(id: string): Promise<string | null> {
    try {
      return JSON.parse(await this.o.fs.read(this.manifestPath(id))).version ?? null;
    } catch {
      return null;
    }
  }

  private setBlobState(id: string, blobState: { blob: string; plain: string } | null): void {
    if (blobState) {
      this.blobState.set(id, blobState);
      void this.o.kv.set(PREFIX.BLOB_STATE + id, blobState);
    } else {
      this.blobState.delete(id);
      void this.o.kv.del(PREFIX.BLOB_STATE + id);
    }
  }

  private markBlobPending(id: string, on: boolean): void {
    if (on) {
      this.blobPending.add(id);
      void this.o.kv.set(PREFIX.BLOB_PENDING + id, true);
    } else {
      this.blobPending.delete(id);
      void this.o.kv.del(PREFIX.BLOB_PENDING + id);
    }
  }

  private async uploadBlob(fileRecord: FileRec): Promise<boolean> {
    const prefix = this.pluginFile(fileRecord.path);

    if (prefix && (((await this.o.fs.stat(fileRecord.path))?.size ?? 0) > PLUGIN_FILE_MAX || !(await this.localManifestVersion(prefix.id)))) return false;

    const diskBytes = await this.o.fs.readBinary(fileRecord.path);
    const plain = await sha256Hex(diskBytes);
    const sealed = this.o.codec.seal("blob", fileRecord.file, diskBytes);
    const blobHash = await sha256Hex(sealed);

    try {
      await this.api.putBlob(blobHash, sealed);
    } catch (error) {
      this.log("blob upload deferred", fileRecord.path, error);
      this.markBlobPending(fileRecord.file, true);
      this.setBlobState(fileRecord.file, { blob: "", plain });

      return false;
    }

    fileRecord.blob = blobHash;
    this.markBlobPending(fileRecord.file, false);
    this.setBlobState(fileRecord.file, { blob: blobHash, plain });
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (fileStat) this.setStat(fileRecord.file, fileStat);

    return true;
  }

  private async flushBlobUploads(): Promise<void> {
    for (const id of [...this.blobPending]) {
      const fileRecord = this.files.get(id);

      if (!fileRecord || fileRecord.deleted) {
        this.markBlobPending(id, false);
        continue;
      }

      await this.lock(id, async () => {
        if (!(await this.o.fs.stat(fileRecord.path))) return;

        if (await this.uploadBlob(fileRecord)) await this.putIndex(fileRecord);
      });
    }
  }

  private async downloadBlob(fileRecord: FileRec): Promise<Uint8Array | null> {
    if (!fileRecord.blob) return null;

    try {
      const sealed = await this.api.getBlob(fileRecord.blob);

      if ((await sha256Hex(sealed)) !== fileRecord.blob) throw new Error("blob hash mismatch");

      return this.o.codec.open("blob", fileRecord.file, sealed);
    } catch (error) {
      this.log(DOWNLOAD_FAILED, fileRecord.path, error);

      return null;
    }
  }

  private async writeBlobLocal(fileRecord: FileRec, blobBytes: Uint8Array): Promise<void> {
    const plain = await sha256Hex(blobBytes);

    await this.o.fs.writeBinary(fileRecord.path, blobBytes);
    this.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
    const fileStat = await this.o.fs.stat(fileRecord.path);

    if (fileStat) this.setStat(fileRecord.file, fileStat);
  }

  private async onRemoteBlob(fileRecord: FileRec): Promise<void> {
    const synced = this.blobState.get(fileRecord.file);

    if (!this.synced(fileRecord.path) || (synced && synced.blob === fileRecord.blob)) return;

    const prefix = this.pluginFile(fileRecord.path);

    if (prefix) return this.scheduleBundle(prefix.id);

    const exists = !!(await this.o.fs.stat(fileRecord.path));

    await this.lock(fileRecord.file, async () => {
      if (exists !== !!synced) return this.reconcileBlob(fileRecord);

      const blobBytes = await this.downloadBlob(fileRecord);

      if (!blobBytes) return this.scheduleDownloadRetry(fileRecord);

      this.dlFails.delete(fileRecord.file);
      await this.installBlob(fileRecord, blobBytes, exists);
    });
  }

  /** Writes a downloaded blob. A local edit of the file stays as a copy, unless it is the same content. */
  private async installBlob(fileRecord: FileRec, blobBytes: Uint8Array, exists: boolean): Promise<void> {
    if (exists && (await this.blobEditedLocally(fileRecord))) {
      const plain = await sha256Hex(blobBytes);

      if ((await sha256Hex(await this.o.fs.readBinary(fileRecord.path))) === plain) {
        this.markBlobPending(fileRecord.file, false);
        this.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
        const fileStat = await this.o.fs.stat(fileRecord.path);

        if (fileStat) this.setStat(fileRecord.file, fileStat);

        return;
      }

      await this.keepBlobCopy(fileRecord);
    }

    await this.writeBlobLocal(fileRecord, blobBytes);
  }

  private scheduleDownloadRetry(fileRecord: FileRec): void {
    if (this.stopped) return;

    const prev = this.dlFails.get(fileRecord.file);
    const func = prev && prev.blob === fileRecord.blob ? prev : { blob: fileRecord.blob!, "n": 0 };

    if (func.n === 0) this.emit("error", { path: fileRecord.path, message: "blob download failed, retrying" });

    const delay = BLOB_RETRY_MS[Math.min(func.n, BLOB_RETRY_MS.length - 1)];

    func.n++;
    this.dlFails.set(fileRecord.file, func);
    const deleteKey = "d:" + fileRecord.file;
    const timeout = this.timers.get(deleteKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      deleteKey,
      setTimeout(() => {
        this.timers.delete(deleteKey);
        const cur = this.files.get(fileRecord.file);

        if (this.stopped || !cur || cur.deleted || !cur.blob || cur.blob !== func.blob || this.blobState.get(cur.file)?.blob === cur.blob) {
          this.dlFails.delete(fileRecord.file);

          return;
        }

        this.background("blob download " + cur.path, this.onRemoteBlob(cur));
      }, delay),
    );
  }

  /** Renames the locally edited file to a conflict copy, registers a conflict for it, and clears the sync state of `fileRecord`. */
  private async keepBlobCopy(fileRecord: FileRec): Promise<void> {
    const alt = this.uniquePath(fileRecord.path);

    this.emit("conflict", { path: alt, message: `renamed from ${fileRecord.path}`, pending: true });
    this.audit("conflict", { path: alt, doc: fileRecord.file, message: `attachment changed on both sides, renamed from ${fileRecord.path}` });
    await this.renameLocal(fileRecord.path, alt);
    this.markBlobPending(fileRecord.file, false);
    this.keptAfterDelete.add(alt);
    const classified = await this.classifyPath(alt);

    await this.createLocal(alt, classified?.type ?? FileType.Blob, classified?.format ?? null);
    this.keptAfterDelete.delete(alt);
    const copy = this.recByPath(alt);

    if (copy && !copy.deleted) await this.addConflict({ file: copy.file, other: fileRecord.file, origPath: fileRecord.path, kind: "blob" });
  }

  private missingBlob(fileRecord: FileRec): boolean {
    if (fileRecord.deleted || fileRecord.type !== FileType.Blob || !fileRecord.blob || this.blobPending.has(fileRecord.file)) return false;

    return this.blobState.get(fileRecord.file)?.blob !== fileRecord.blob;
  }

  private async downloadMissingBlobs(alive: () => boolean): Promise<void> {
    const bundles = new Set<string>();

    for (const fileRecord of [...this.files.values()]) {
      if (!alive()) return;

      if (!this.missingBlob(fileRecord)) continue;

      const prefix = this.pluginFile(fileRecord.path);

      if (prefix) bundles.add(prefix.id);
      else await this.onRemoteBlob(fileRecord).catch((error) => this.log(DOWNLOAD_FAILED, fileRecord.path, error));
    }

    for (const id of bundles) if (alive()) await this.lock("bundle:" + id, () => this.applyBundle(id)).catch((error) => this.log(BUNDLE_FAILED, id, error));
  }

  // ---------- plugin bundles ----------

  private scheduleBundle(id: string): void {
    const bundleKey = "b:" + id;
    const timeout = this.timers.get(bundleKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      bundleKey,
      setTimeout(() => {
        this.timers.delete(bundleKey);
        this.background("plugin bundle " + id, this.lock("bundle:" + id, () => this.applyBundle(id)));
      }, BUNDLE_DEBOUNCE_MS),
    );
  }

  private scheduleUpload(id: string): void {
    const uploadKey = "u:" + id;
    const timeout = this.timers.get(uploadKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      uploadKey,
      setTimeout(() => {
        this.timers.delete(uploadKey);
        this.background("plugin upload " + id, this.uploadBundle(id));
      }, this.o.pluginQuietMs ?? PLUGIN_QUIET_MS),
    );
  }

  /** The version in the server `manifest.json` of a plugin, or null when the server has none. Cached per blob in kv. */
  private async serverManifestVersion(id: string): Promise<string | null> {
    const man = [...this.files.values()].find((fileRecord) => !fileRecord.deleted && fileRecord.blob && this.pluginFile(fileRecord.path)?.id === id && this.pluginFile(fileRecord.path)!.file === MANIFEST_FILE);

    if (!man) return null;

    const cached = await this.o.kv.get<string>(PREFIX.MANIFEST_VERSION + man.blob);

    if (cached != null) return cached;

    const blobBytes = await this.downloadBlob(man);

    if (!blobBytes) throw new Error("cannot read the server manifest of " + id);

    let version = "";

    try {
      version = String(JSON.parse(dec.decode(blobBytes)).version ?? "");
    } catch {}

    await this.o.kv.set(PREFIX.MANIFEST_VERSION + man.blob, version);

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
        const fileRecord = this.recByPath(path);

        if (fileRecord && !fileRecord.deleted) await this.reconcile(fileRecord.file);
        else if (await this.o.fs.stat(path)) await this.createLocal(path, FileType.Blob, null);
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
      const man = this.manifestPath(id);
      const paths = (await this.o.fs.list()).filter((path) => this.pluginFile(path)?.id === id && classify(path, this.o.settings()));

      await this.uploadBundleFiles(id, paths, man);

      const fileRecord = this.recByPath(man);

      if (fileRecord?.blob) await this.o.kv.set(PREFIX.MANIFEST_VERSION + fileRecord.blob, version);
    });
  }

  /** Writes all changed files of one plugin after all of them are downloaded, `manifest.json` last.
   *  Refuses an older version unless its index `rev` is newer than the last applied one. */
  private async applyBundle(id: string): Promise<void> {
    if (!this.o.settings().pluginRuns(id) || this.stopped) return;

    const recs = [...this.files.values()].filter((fileRecord) => !fileRecord.deleted && fileRecord.type === FileType.Blob && fileRecord.blob && this.pluginFile(fileRecord.path)?.id === id);
    const man = recs.find((fileRecord) => this.pluginFile(fileRecord.path)!.file === MANIFEST_FILE);
    const todo = recs.filter((fileRecord) => this.blobState.get(fileRecord.file)?.blob !== fileRecord.blob && !this.blobPending.has(fileRecord.file));

    if (!man || !todo.length) return;

    const got = new Map<FileRec, Uint8Array>();

    for (const fileRecord of todo) {
      const blobBytes = await this.downloadBlob(fileRecord);

      if (!blobBytes) return;

      got.set(fileRecord, blobBytes);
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
    const lastRev = (await this.o.kv.get<number>(PREFIX.PREV_REV + id)) ?? 0;

    if (installed && cmpVersion(version, installed) < 0 && man.rev <= lastRev) return this.refuseOlder(man, id, version, installed);

    for (const fileRecord of [...got.keys()].sort((leftId, rightId) => Number(leftId === man) - Number(rightId === man))) {
      await this.lock(fileRecord.file, () => this.writeBlobLocal(fileRecord, got.get(fileRecord)!));
    }

    await this.o.kv.set(PREFIX.PREV_REV + id, Math.max(lastRev, man.rev));
    this.announceBundle(man, id, version, installed);
  }

  private announceBundle(man: FileRec, id: string, version: string, installed: string | null): void {
    const from = this.senders.get(man.file) ?? null;

    this.emit("plugin", { path: man.path, message: `${installed ? "updated" : "installed"} ${id} ${version}${from ? " from " + from : ""}` });
    this.o.plugins?.bundleWritten(id, { version, from, update: !!installed });
  }

  /** A new local file at the path of a synced blob: the same content is adopted, other content moves aside. */
  private async adoptRemoteBlob(fileRecord: FileRec, plain: string, str: { mtime: number; size: number }): Promise<void> {
    const remote = await this.downloadBlob(fileRecord);

    if (!remote) return;

    if ((await sha256Hex(remote)) === plain) {
      this.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
      this.setStat(fileRecord.file, str);

      return;
    }

    const alt = this.uniquePath(fileRecord.path);

    this.emit("conflict", { path: alt, message: `renamed from ${fileRecord.path}` });
    this.audit("conflict", { path: alt, doc: fileRecord.file, message: `attachment differs from the synced file, renamed from ${fileRecord.path}` });
    await this.renameLocal(fileRecord.path, alt);
    this.debounceLocal(alt);
    await this.writeBlobLocal(fileRecord, remote);
  }

  private async reconcileBlob(fileRecord: FileRec): Promise<void> {
    if (this.converting.has(fileRecord.file)) return;

    const fileStat = await this.o.fs.stat(fileRecord.path);
    const synced = this.blobState.get(fileRecord.file);

    if (!fileStat) {
      if (synced) await this.localDeleted(fileRecord);

      return;
    }

    const cached = this.stats.get(fileRecord.file);

    if (synced && cached && cached.mtime === fileStat.mtime && cached.size === fileStat.size) return;

    const plain = await sha256Hex(await this.o.fs.readBinary(fileRecord.path));

    if (synced && synced.plain === plain) {
      this.setStat(fileRecord.file, fileStat);

      return;
    }

    await this.publishBlob(fileRecord, plain, fileStat, !!synced);
  }

  /** A changed local blob: plugin files wait for their bundle, a new file at a synced path adopts or moves aside, any other is uploaded. */
  private async publishBlob(fileRecord: FileRec, plain: string, str: { mtime: number; size: number }, known: boolean): Promise<void> {
    const prefix = this.pluginFile(fileRecord.path);

    if (prefix && !this.bundleUploading.has(prefix.id)) {
      if (!known && fileRecord.blob && this.o.settings().pluginRuns(prefix.id)) this.scheduleBundle(prefix.id);

      return;
    }

    if (!known && fileRecord.blob && !prefix) return this.adoptRemoteBlob(fileRecord, plain, str);

    await this.publishEdit(fileRecord, known && !prefix);
  }

  private async publishEdit(fileRecord: FileRec, mayConvert: boolean): Promise<void> {
    const target = mayConvert ? await this.conversion(fileRecord) : null;

    if (target) return this.convertType(fileRecord, target);

    if (await this.uploadBlob(fileRecord)) await this.putIndex(fileRecord);
  }

  // ---------- editor ----------

  async attachEditor(path: string, view: EditorView, user: { name: string; color: string }, stillValid: () => boolean = () => true): Promise<(() => void) | null> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted || fileRecord.type !== FileType.Note) return null;

    return this.lock(fileRecord.file, async () => {
      if (!stillValid()) return null;

      const docState = await this.load(fileRecord.file);

      if (docState.bound) docState.bound.handle.destroy();

      await this.reconcileInner(fileRecord.file);

      if (!stillValid() || fileRecord.type !== FileType.Note) return null;

      const awareness = docState.awareness ?? new awarenessProtocol.Awareness(docState.ydoc);

      if (!docState.awareness) {
        docState.awareness = awareness;
        awareness.on("update", ({ added, updated, removed }: any, origin: unknown) => {
          if (origin === "remote") return;

          const changed = added.concat(updated, removed);
          const upd = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
          const payload = new Uint8Array(16 + upd.length);

          payload.set(hexToBytes(docState.id), 0);
          payload.set(upd, 16);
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

    const id = bytesToHex(payload.subarray(0, 16));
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

  private snapAt = new Map<string, number>();

  private setSnap(id: string, upto: number): void {
    this.snapUpto.set(id, upto);
    this.snapAt.set(id, Date.now());
    void this.o.kv.set(PREFIX.SNAPSHOT + id, upto);
  }

  private compactBlocked(id: string, cur: number | undefined): boolean {
    if (cur === undefined || this.broken.has(id) || !this.transport.connected) return true;

    return this.compacting.has(id) || this.pulling.has(id) || this.dirty.has(id);
  }

  private compactDue(id: string, cur: number): boolean {
    const since = cur - (this.snapUpto.get(id) ?? 0);
    const threshold = this.o.compactAfter ?? DEFAULT_COMPACT_AFTER;
    const aged = since >= COMPACT_AGED_MIN_CHANGES && Date.now() - (this.snapAt.get(id) ?? 0) >= COMPACT_AGED_MS;

    return since >= threshold || aged;
  }

  private maybeCompact(docState: DocState): void {
    const id = docState.id;
    const cur = this.cursors.get(id);

    if (cur === undefined || !this.compactDue(id, cur) || this.compactBlocked(id, cur)) return;

    this.compacting.add(id);
    this.background("snapshot " + this.pathOf(id), this.sendSnapshot(docState, cur));
  }

  private async sendSnapshot(docState: DocState, cur: number): Promise<void> {
    const id = docState.id;

    try {
      const sealed = this.o.codec.seal("snapshot", id, YDoc.encodeStateAsUpdate(docState.ydoc));
      const snapshotReply = await this.transport.request({ "t": "snapshot", doc: id, upto: cur, data: b64enc(sealed) });

      if (snapshotReply.t === "ack") {
        this.setSnap(id, cur);
        this.emit("snapshot", { path: this.pathOf(id), size: sealed.length, seq: cur });
        this.audit("compact", { path: this.pathOf(id), doc: id, upto: cur });
      }
    } catch (error) {
      this.log("compaction failed", id, error);
      this.emit("error", { path: this.pathOf(id), message: "compaction failed: " + (error as Error).message });
      this.audit("error", { path: this.pathOf(id), doc: id, message: "compaction failed: " + (error as Error).message });
    } finally {
      this.compacting.delete(id);
    }
  }

  async compactNow(path: string): Promise<boolean> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted || !isDocType(fileRecord.type)) return false;

    const docState = await this.load(fileRecord.file);
    const saved = this.o.compactAfter;

    this.o.compactAfter = 1;
    this.snapAt.set(fileRecord.file, 0);
    this.maybeCompact(docState);
    this.o.compactAfter = saved;

    while (this.compacting.has(fileRecord.file)) await new Promise((resolve) => setTimeout(resolve, COMPACT_WAIT_POLL_MS));

    return true;
  }

  async listVersions(path: string): Promise<VersionInfo[]> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return [];

    const versionsReply = expectReply(await this.transport.request({ "t": "versions", doc: fileRecord.file }), "versions", "versions failed");

    return versionsReply.list;
  }

  async versionText(path: string, upto: number): Promise<string> {
    const fileRecord = this.recByPath(path);
    const format = fileRecord?.format ?? classify(path, this.o.settings())?.format;

    if (!fileRecord || !format) throw new Error(UNKNOWN_FILE);

    const snapshotReply = expectReply(await this.transport.request({ "t": "get_snapshot", doc: fileRecord.file, upto }), "snapshot_data", "snapshot fetch failed");

    const tmp = new YDoc.Doc();

    YDoc.applyUpdate(tmp, this.o.codec.open("snapshot", fileRecord.file, b64dec(snapshotReply.data)));
    const renderedText = renderFile(tmp, format, null);

    tmp.destroy();

    return renderedText;
  }

  async restoreVersion(path: string, upto: number): Promise<void> {
    const fileRecord = this.recByPath(path);

    if (!fileRecord) throw new Error(UNKNOWN_FILE);

    const versionText = await this.versionText(path, upto);

    // A snapshot from before the file became a blob goes to disk as a local edit.
    if (!isDocType(fileRecord.type)) await this.o.fs.writeBinary(path, enc.encode(versionText));
    else {
      await this.lock(fileRecord.file, async () => {
        const docState = await this.load(fileRecord.file);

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

    for (const fileRecord of this.files.values()) if (fileRecord.deleted) out.push({ file: fileRecord.file, path: fileRecord.path, type: fileRecord.type });

    return out.sort((left, right) => left.path.localeCompare(right.path));
  }

  private async blobVersionList(file: string): Promise<{ rev: number; blob: string; created: number; device: string | null; size: number }[]> {
    const blobVersionsReply = expectReply(await this.transport.request({ "t": "blob_versions", file }), "blob_versions", "blob versions failed");

    return blobVersionsReply.list.map((value: WireBlobVersion) => {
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
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return [];

    return (await this.blobVersionList(fileRecord.file)).map(({ rev, created, device, size }) => ({ rev, created, device, size }));
  }

  private async fetchBlobVersion(file: string, blobHash: string): Promise<Uint8Array> {
    const sealed = await this.api.getBlob(blobHash);

    if ((await sha256Hex(sealed)) !== blobHash) throw new Error("blob hash mismatch");

    return this.o.codec.open("blob", file, sealed);
  }

  /** Brings a deleted file back. Returns the path it has now. */
  async restoreDeleted(file: string): Promise<string> {
    const fileRecord = this.files.get(file);

    if (!fileRecord || !fileRecord.deleted) throw new Error("file is not deleted");

    let blobBytes: Uint8Array | null = null;
    let blob: string | null = null;

    if (isDocType(fileRecord.type)) {
      this.setCursor(file, 0);

      if (!(await this.pull(file))) throw new Error("cannot load the file from the server");
    } else {
      const newest = (await this.blobVersionList(file))[0];

      if (!newest) throw new Error("the server has no copy of this file any more");

      blobBytes = await this.fetchBlobVersion(file, newest.blob);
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
      cur.format = formatFor(cur.path, cur.type);
      this.byPathKey.set(cur.pathKey, cur.file);

      if (blobBytes) {
        cur.blob = blob;
        await this.writeBlobLocal(cur, blobBytes);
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
    const fileRecord = this.recByPath(path);

    if (!fileRecord || fileRecord.deleted) throw new Error(UNKNOWN_FILE);

    const blobVersion = (await this.blobVersionList(fileRecord.file)).find((elem) => elem.rev === rev);

    if (!blobVersion) throw new Error("version is gone");

    const blobBytes = await this.fetchBlobVersion(fileRecord.file, blobVersion.blob);

    // A blob from before the file became a doc goes to disk as a local edit.
    if (isDocType(fileRecord.type)) {
      await this.o.fs.writeBinary(path, blobBytes);
      await this.reconcile(fileRecord.file);
    } else {
      await this.lock(fileRecord.file, async () => {
        fileRecord.blob = blobVersion.blob;
        await this.writeBlobLocal(fileRecord, blobBytes);

        if (await this.uploadBlob(fileRecord)) await this.putIndex(fileRecord);
      });
    }

    this.emit("restore", { path: fileRecord.path, size: blobBytes.length });
    this.audit("restore", { path: fileRecord.path, doc: fileRecord.file, message: `restored version ${rev}` });
  }
}

function hexToBytes(hexText: string): Uint8Array {
  const out = new Uint8Array(hexText.length / 2);

  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexText.slice(i * 2, i * 2 + 2), 16);

  return out;
}

function bytesToHex(rawBytes: Uint8Array): string {
  return Array.from(rawBytes, (right) => right.toString(16).padStart(2, "0")).join("");
}

/** Compares dotted versions part by part, numbers as numbers. */
export function cmpVersion(leftVersion: string, rightVersion: string): number {
  const pathA = leftVersion.split(/[.-]/);
  const pathB = rightVersion.split(/[.-]/);

  for (let i = 0; i < Math.max(pathA.length, pathB.length); i++) {
    const item = pathA[i] ?? "0";
    const year = pathB[i] ?? "0";
    const dir = /^\d+$/.test(item) && /^\d+$/.test(year) ? Number(item) - Number(year) : item.localeCompare(year);

    if (dir) return Math.sign(dir);
  }

  return 0;
}
