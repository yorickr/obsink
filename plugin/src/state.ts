import * as YDoc from "yjs";
import type * as awarenessProtocol from "y-protocols/awareness";
import type { IndexeddbPersistence } from "y-indexeddb";
import { PREFIX, unprefix } from "./keys";
import type { KV } from "./store";
import type { NoteBindingHandle } from "./editor";
import type { FileRec, PendingConflict } from "./engine";

/** A loaded doc. */
export interface DocState {
  id: string;
  ydoc: YDoc.Doc;
  persistence: IndexeddbPersistence | null;
  ready: Promise<void>;
  last: number;
  bound: { handle: NoteBindingHandle } | null;
  acked: Uint8Array;
  awareness: awarenessProtocol.Awareness | null;
  ver: number;
  /** All local edits up to this `ver` are on the server. */
  sentVer: number;
  pushingDiff: boolean;
}

/** What belongs to a file ID, as long as the file is known. */
export interface FileEntry {
  rec?: FileRec;
  /** The device of the newest index entry. */
  sender?: string;
  stat?: { mtime: number; size: number };
  seenAt?: number;
  /** The version of the index change that the server does not have yet. */
  pendingVer?: number;
  /** A remote entry that waits for that index change. */
  deferred?: any;
  blobState?: { blob: string; plain: string };
  blobPending: boolean;
  download?: { blob: string; n: number };
  downloadError?: string;
  /** The message of the last failure. */
  failure?: string;
  /** The failure that already shows in the activity of this run. */
  reported?: string;
  /** The edit turns the doc into a blob. It is not pushed. */
  noPush: boolean;
  /** A blob on its way to a doc. */
  converting: boolean;
  /** A collision is not decided yet, so this file is not reconciled. */
  held: boolean;
  /** The local file that waits for this file to load before their collision is decided. */
  loser?: string;
  collisionSince?: number;
  conflict?: PendingConflict;
}

/** What belongs to the local copy of a doc. */
export interface DocEntry {
  open?: DocState;
  cursor?: number;
  dirty: boolean;
  /** The text that the engine last wrote or read on disk. */
  lastHash?: string;
  snapUpto?: number;
  snapAt?: number;
  compacting: boolean;
  /** The doc got remote data since the last `synced`. */
  changed: boolean;
  invalid: boolean;
  broken: boolean;
}

/** What belongs to one connection. A close replaces it. */
export class Connection {
  pulling = new Set<string>();
  pullWaiters = new Map<string, ((ok: boolean) => void)[]>();
  /** The `after` of each sent `pull` without an answer, oldest first. */
  pullsSent = new Map<string, number[]>();
  /** One entry for each `index_pull` without an answer, oldest first. */
  indexWaiters: ((ok: boolean) => void)[] = [];
  busy = 0;
  working = new Map<string, number>();
}

function newFile(): FileEntry {
  return { blobPending: false, noPush: false, converting: false, held: false };
}

function newDoc(): DocEntry {
  return { dirty: false, compacting: false, changed: false, invalid: false, broken: false };
}

const FILE_PREFIXES = [
  PREFIX.INDEX,
  PREFIX.CURSOR,
  PREFIX.LAST_HASH,
  PREFIX.STAT,
  PREFIX.SEEN,
  PREFIX.PENDING_INDEX,
  PREFIX.STATE_VECTOR,
  PREFIX.DIRTY,
  PREFIX.CONFLICT,
  PREFIX.FAILED,
  PREFIX.BLOB_STATE,
  PREFIX.BLOB_PENDING,
  PREFIX.SNAPSHOT,
  PREFIX.BASE,
];
const DOC_PREFIXES = [PREFIX.CURSOR, PREFIX.SNAPSHOT, PREFIX.STATE_VECTOR, PREFIX.DIRTY, PREFIX.LAST_HASH, PREFIX.BASE];

/** The records of the files, and their copy in the local store. */
export class SyncState {
  entries = new Map<string, FileEntry>();
  docEntries = new Map<string, DocEntry>();
  byPathKey = new Map<string, string>();
  conn = new Connection();
  cursorWrites = new Map<string, Promise<void>>();

  constructor(private kv: () => KV) {}

  /** The file records by ID. */
  readonly files = {
    get: (id: string): FileRec | undefined => this.entries.get(id)?.rec,
    has: (id: string): boolean => !!this.entries.get(id)?.rec,
    set: (id: string, rec: FileRec): void => void (this.file(id).rec = rec),
    values: (): FileRec[] => [...this.entries.values()].flatMap((entry) => entry.rec ?? []),
  };

  /** The loaded docs by ID. */
  readonly docs = {
    get: (id: string): DocState | undefined => this.docEntries.get(id)?.open,
    has: (id: string): boolean => !!this.docEntries.get(id)?.open,
    set: (id: string, open: DocState): void => void (this.doc(id).open = open),
    delete: (id: string): void => {
      const entry = this.docEntries.get(id);

      if (entry) delete entry.open;
    },
    values: (): DocState[] => [...this.docEntries.values()].flatMap((entry) => entry.open ?? []),
  };

  file(id: string): FileEntry {
    let entry = this.entries.get(id);

    if (!entry) this.entries.set(id, (entry = newFile()));

    return entry;
  }

  doc(id: string): DocEntry {
    let entry = this.docEntries.get(id);

    if (!entry) this.docEntries.set(id, (entry = newDoc()));

    return entry;
  }

  fileIds(match: (entry: FileEntry) => boolean): string[] {
    return [...this.entries].flatMap(([id, entry]) => (match(entry) ? [id] : []));
  }

  dirtyIds(): string[] {
    return [...this.docEntries].flatMap(([id, entry]) => (entry.dirty ? [id] : []));
  }

  /** The files with a change that the server does not have. */
  unpushedIds(): Set<string> {
    return new Set([
      ...this.dirtyIds(),
      ...this.fileIds((entry) => entry.pendingVer !== undefined || entry.blobPending),
    ]);
  }

  private save(prefix: string, id: string, value: unknown): Promise<void> {
    return value === undefined ? this.kv().del(prefix + id) : this.kv().set(prefix + id, value);
  }

  saveRec(rec: FileRec): Promise<void> {
    return this.save(PREFIX.INDEX, rec.file, rec);
  }

  setDirty(id: string, on: boolean): Promise<void> {
    this.doc(id).dirty = on;

    return this.save(PREFIX.DIRTY, id, on || undefined);
  }

  setAcked(docState: DocState, acked: Uint8Array): Promise<void> {
    docState.acked = acked;

    return this.save(PREFIX.STATE_VECTOR, docState.id, acked);
  }

  setCursor(id: string, num: number): void {
    const entry = this.doc(id);

    entry.cursor = num;
    const docState = entry.open;
    const prev = this.cursorWrites.get(id) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (docState?.persistence) await awaitStored(docState);

      if (this.docEntries.get(id)?.cursor !== num) return;

      await this.save(PREFIX.CURSOR, id, num);
    });
    const tail = next.catch(() => {});

    this.cursorWrites.set(id, tail);
    void tail.then(() => {
      if (this.cursorWrites.get(id) === tail) this.cursorWrites.delete(id);
    });
  }

  setSnap(id: string, upto: number): void {
    Object.assign(this.doc(id), { snapUpto: upto, snapAt: Date.now() });
    void this.save(PREFIX.SNAPSHOT, id, upto);
  }

  setLastHash(id: string, contentHash: string | undefined): void {
    this.doc(id).lastHash = contentHash;
    void this.save(PREFIX.LAST_HASH, id, contentHash);
  }

  /** The text that a note file and its doc last agreed on. It stays on disk only. */
  setBase(id: string, content: string): void {
    void this.save(PREFIX.BASE, id, content);
  }

  async base(id: string): Promise<string | undefined> {
    return this.kv().get<string>(PREFIX.BASE + id);
  }

  setStat(id: string, stat: { mtime: number; size: number } | null): void {
    const entry = this.file(id);

    entry.stat = stat ?? undefined;
    void this.save(PREFIX.STAT, id, entry.stat);

    if (!stat) return;

    entry.seenAt = stat.mtime;
    void this.save(PREFIX.SEEN, id, stat.mtime);
  }

  setBlobState(id: string, blobState: { blob: string; plain: string } | null): void {
    if (blobState) this.clearFailure(id);

    this.file(id).blobState = blobState ?? undefined;
    void this.save(PREFIX.BLOB_STATE, id, blobState ?? undefined);
  }

  markBlobPending(id: string, on: boolean): void {
    this.file(id).blobPending = on;
    void this.save(PREFIX.BLOB_PENDING, id, on || undefined);
  }

  setPendingIndex(id: string, ver: number | undefined): Promise<void> {
    this.file(id).pendingVer = ver;

    return this.save(PREFIX.PENDING_INDEX, id, ver);
  }

  setConflict(id: string, conflict: PendingConflict | undefined): Promise<void> {
    this.file(id).conflict = conflict;

    return this.save(PREFIX.CONFLICT, id, conflict);
  }

  setFailure(id: string, message: string): void {
    Object.assign(this.file(id), { failure: message, reported: message });
    void this.save(PREFIX.FAILED, id, message);
  }

  clearFailure(id: string): void {
    const entry = this.file(id);
    const had = entry.failure !== undefined;

    entry.failure = undefined;
    entry.reported = undefined;

    if (had) void this.save(PREFIX.FAILED, id, undefined);
  }

  /** Removes a file from memory and from the local store. A loaded doc stays loaded. */
  async forget(id: string): Promise<void> {
    const rec = this.files.get(id);

    if (rec && this.byPathKey.get(rec.pathKey) === id) this.byPathKey.delete(rec.pathKey);

    this.entries.delete(id);
    const open = this.docs.get(id);

    this.docEntries.delete(id);

    if (open) this.docs.set(id, open);

    await Promise.all(FILE_PREFIXES.map((prefix) => this.save(prefix, id, undefined)));
  }

  async closeDoc(docState: DocState): Promise<void> {
    this.docs.delete(docState.id);
    docState.awareness?.destroy();
    await docState.persistence?.destroy();
    docState.ydoc.destroy();
  }

  /** Forgets the local copy of a doc, so the next load starts from the server. */
  async dropDoc(id: string): Promise<void> {
    const docState = this.docs.get(id);

    await this.cursorWrites.get(id);
    this.docs.delete(id);
    docState?.awareness?.destroy();
    await docState?.persistence?.clearData();
    docState?.ydoc.destroy();
    Object.assign(this.doc(id), {
      cursor: undefined,
      snapUpto: undefined,
      lastHash: undefined,
      dirty: false,
      invalid: false,
      broken: false,
    });
    await Promise.all(DOC_PREFIXES.map((prefix) => this.save(prefix, id, undefined)));
  }

  private async loadEach<T>(prefix: string, put: (id: string, value: T) => void): Promise<void> {
    for (const [storeKey, value] of await this.kv().entries<T>(prefix)) put(unprefix(storeKey, prefix), value);
  }

  /** Reads the saved state from the local store. The records are read before. */
  async load(): Promise<void> {
    await this.loadEach<number>(PREFIX.CURSOR, (id, cursor) => (this.doc(id).cursor = cursor));
    await this.loadEach<string>(PREFIX.LAST_HASH, (id, hash) => (this.doc(id).lastHash = hash));
    await this.loadEach<{ mtime: number; size: number }>(PREFIX.STAT, (id, stat) => (this.file(id).stat = stat));
    await this.loadEach<number>(PREFIX.SEEN, (id, seenAt) => (this.file(id).seenAt = seenAt));
    await this.loadEach<number>(PREFIX.PENDING_INDEX, (id, ver) => (this.file(id).pendingVer = ver));
    await this.loadEach<boolean>(PREFIX.DIRTY, (id) => (this.doc(id).dirty = true));
    await this.loadEach<PendingConflict>(PREFIX.CONFLICT, (id, conflict) => (this.file(id).conflict = conflict));
    await this.loadEach<string>(PREFIX.FAILED, (id, message) => (this.file(id).failure = message));
    await this.loadEach<{ blob: string; plain: string }>(
      PREFIX.BLOB_STATE,
      (id, blobState) => (this.file(id).blobState = blobState),
    );
    await this.loadEach<boolean>(PREFIX.BLOB_PENDING, (id) => (this.file(id).blobPending = true));
    await this.loadEach<number>(PREFIX.SNAPSHOT, (id, upto) => (this.doc(id).snapUpto = upto));
  }
}

/** Resolves after every earlier write of the doc to its y-indexeddb database is complete. */
function awaitStored(docState: DocState): Promise<void> {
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
