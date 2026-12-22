import { renderFile, contentEqual, FileType, Format } from "./models";
import { PREFIX } from "./keys";
import { COLLISION_WAIT_MS } from "./protocol-constants";
import {
  type PendingConflict,
  type ConflictChoice,
  type FileRec,
  type EngineOptions,
  type ActivityKind,
  type ActivityEvent,
  isDocType,
} from "./engine";
import type { AuditKind, AuditFields } from "./audit";
import type { SyncState, DocState } from "./state";
import type { Transport } from "./transport";
import type { BlobSync } from "./blobs";

const CONFLICT_GONE = "conflict is gone";
const COLLISION_RETRY_SLACK_MS = 50;

function adoptsWithoutCompare(cur: FileRec): boolean {
  return cur.type === FileType.Data || cur.type === FileType.Config || (cur.type === FileType.Blob && cur.rev === 0);
}

/** The engine members that {@link Conflicts} uses. */
interface ConflictsEngine {
  readonly o: EngineOptions;
  readonly state: Pick<SyncState, "doc" | "entries" | "file" | "forget" | "setConflict">;
  readonly files: SyncState["files"];
  readonly docs: SyncState["docs"];
  readonly transport: Pick<Transport, "connected">;
  readonly blobs: Pick<BlobSync, "onRemoteBlob" | "uploadBlob">;
  emit(kind: ActivityKind, fields?: Omit<ActivityEvent, "time" | "kind">): void;
  audit(kind: AuditKind, fields: AuditFields): void;
  background(what: string, work: Promise<unknown>): void;
  lock<T>(id: string, work: () => Promise<T>): Promise<T>;
  startTimer(key: string, delayMs: number, run: () => void): void;
  currentText(path: string): Promise<string>;
  learnFile(id: string): Promise<void>;
  loadDoc(id: string): Promise<DocState>;
  unload(docState: DocState): Promise<void>;
  pullDoc(id: string): Promise<boolean>;
  reconcile(id: string): Promise<void>;
  scheduleReconcile(id: string): void;
  setLastHash(id: string, contentHash: string | undefined): void;
  mergeIntoDisk(fileRecord: FileRec): Promise<void>;
  moveRec(fileRecord: FileRec, newPath: string): Promise<void>;
  moveToConflictCopy(
    path: string,
    why: string,
    to?: { doc?: string; other?: string; pending?: boolean; record?: FileRec },
  ): Promise<string>;
  removeLocal(fileRecord: FileRec): Promise<void>;
  localDeleted(fileRecord: FileRec): Promise<void>;
  tombstone(fileRecord: FileRec): Promise<void>;
  putIndex(fileRecord: FileRec): Promise<void>;
}

/** Two files on one path, and the conflicts that the user resolves. */
export class Conflicts {
  constructor(private engine: ConflictsEngine) {}

  async onConflict(fileRecord: FileRec, otherId: string): Promise<void> {
    const cur = this.engine.files.get(fileRecord.file);

    if (!cur) return;

    await this.engine.lock(cur.file, () => this.loseCollision(cur, otherId));
  }

  private collisionSettled(cur: FileRec, otherId: string): boolean {
    return (
      cur.deleted ||
      this.engine.files.get(cur.file) !== cur ||
      this.engine.state.file(cur.file).conflict?.other === otherId
    );
  }

  private async loseCollision(cur: FileRec, otherId: string): Promise<void> {
    if (this.collisionSettled(cur, otherId)) return;

    if (adoptsWithoutCompare(cur)) {
      await this.adopt(cur, otherId);

      return;
    }

    this.engine.state.file(otherId).held = true;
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
        this.engine.state.file(otherId).held = false;
        this.engine.state.file(cur.file).collisionSince = undefined;
        this.engine.state.file(otherId).loser = undefined;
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
    const wait = this.engine.o.collisionWaitMs ?? COLLISION_WAIT_MS;
    let since = this.engine.state.file(cur.file).collisionSince;

    if (since === undefined) {
      since = Date.now();
      this.engine.state.file(cur.file).collisionSince = since;
      this.engine.startTimer("c:" + cur.file, wait + COLLISION_RETRY_SLACK_MS, () => this.retryCollision(otherId));
    }

    if (Date.now() - since >= wait) return "split";

    this.engine.state.file(otherId).loser = cur.file;

    return "hold";
  }

  private async keepBoth(cur: FileRec, otherId: string): Promise<void> {
    const origPath = cur.path;

    await this.engine.moveToConflictCopy(origPath, "same path as another file", {
      doc: cur.file,
      other: otherId,
      pending: cur.type !== FileType.Blob,
      record: cur,
    });

    if (cur.type !== FileType.Blob) await this.addConflict({ file: cur.file, other: otherId, origPath, kind: "text" });
  }

  private async pullOther(otherId: string): Promise<void> {
    const fileRecord = this.engine.files.get(otherId);

    if (!fileRecord || fileRecord.deleted) return;

    if (!isDocType(fileRecord.type)) return this.engine.blobs.onRemoteBlob(fileRecord);

    this.engine.background("pull " + fileRecord.path, this.engine.pullDoc(otherId));
    this.engine.scheduleReconcile(otherId);
  }

  retryCollision(otherId: string): void {
    const mineId = this.engine.state.file(otherId).loser;

    if (!mineId) return;

    const mine = this.engine.files.get(mineId);

    if (!mine || mine.deleted) {
      this.engine.state.file(otherId).loser = undefined;
      this.engine.state.file(mineId).collisionSince = undefined;
      this.engine.state.file(otherId).held = false;

      return;
    }

    this.engine.background(
      "collision " + mine.path,
      this.engine.lock(mineId, () => this.loseCollision(mine, otherId)),
    );
  }

  /** Compares the local file `cur` with the live file `otherId`. Pulls the other file. */
  private async sameContent(cur: FileRec, otherId: string): Promise<"equal" | "different" | "undecided"> {
    await this.engine.learnFile(otherId);
    const fileRecord = this.engine.files.get(otherId);

    if (!fileRecord || fileRecord.deleted || fileRecord.type !== cur.type || !this.engine.transport.connected)
      return "different";

    const disk = (await this.engine.o.fs.stat(cur.path)) ? await this.engine.o.fs.read(cur.path) : null;

    if (disk === null) return "different";

    return this.compareRemote(fileRecord, disk);
  }

  private async compareRemote(fileRecord: FileRec, disk: string): Promise<"equal" | "different" | "undecided"> {
    const fmt = fileRecord.format ?? Format.Text;

    await this.engine.pullDoc(fileRecord.file);
    const docState = await this.engine.loadDoc(fileRecord.file);
    const rendered = renderFile(docState.ydoc, fmt, null);

    if ((this.engine.state.doc(fileRecord.file).cursor ?? 0) === 0 && rendered.trim() === "" && disk.trim() !== "")
      return "undecided";

    return contentEqual(fmt, rendered, disk) ? "equal" : "different";
  }

  async addConflict(conflict: PendingConflict): Promise<void> {
    await this.engine.state.setConflict(conflict.file, conflict);
  }

  async clearConflictsOf(id: string): Promise<void> {
    for (const conflict of this.conflicts()) {
      if (conflict.file !== id && conflict.other !== id) continue;

      await this.engine.state.setConflict(conflict.file, undefined);
    }
  }

  private conflicts(): PendingConflict[] {
    return [...this.engine.state.entries.values()].flatMap((entry) => entry.conflict ?? []);
  }

  /** The unresolved path conflicts whose conflict copy still exists. */
  pendingConflicts(): (PendingConflict & { path: string })[] {
    const out: (PendingConflict & { path: string })[] = [];

    for (const conflict of this.conflicts()) {
      const mine = this.engine.files.get(conflict.file);

      if (mine && !mine.deleted) out.push({ ...conflict, path: mine.path });
    }

    return out;
  }

  /** The text of the conflict copy and of the file at the original path. */
  async conflictTexts(file: string): Promise<{ mine: string; theirs: string }> {
    const conflict = this.engine.state.file(file).conflict;
    const mine = this.engine.files.get(file);
    const theirs = conflict && this.engine.files.get(conflict.other);

    if (!conflict || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error(CONFLICT_GONE);

    if (conflict.kind === "blob") throw new Error("not a text conflict");

    return { mine: await this.engine.currentText(mine.path), theirs: await this.engine.currentText(theirs.path) };
  }

  private liveSides(file: string): { mine: FileRec; theirs: FileRec } {
    const conflict = this.engine.state.file(file).conflict;
    const mine = this.engine.files.get(file);
    const theirs = conflict && this.engine.files.get(conflict.other);

    if (!conflict || !mine || mine.deleted || !theirs || theirs.deleted) throw new Error(CONFLICT_GONE);

    return { mine, theirs };
  }

  /** Device, time and size of the two sides of a conflict. The device of the remote side is not known. */
  async conflictInfo(file: string): Promise<{
    mine: { device: string; mtime: number; size: number };
    theirs: { device: string | null; size: number };
  }> {
    const { mine, theirs } = this.liveSides(file);
    const fileStat = await this.engine.o.fs.stat(mine.path);
    const theirStat = await this.engine.o.fs.stat(theirs.path);

    return {
      mine: { device: this.engine.o.deviceName, mtime: fileStat?.mtime ?? 0, size: fileStat?.size ?? 0 },
      theirs: { device: null, size: theirStat?.size ?? 0 },
    };
  }

  private async dropLocal(fileRecord: FileRec): Promise<void> {
    await this.engine.lock(fileRecord.file, async () => {
      await this.engine.removeLocal(fileRecord);
      await this.engine.localDeleted(fileRecord);
    });
  }

  /** Keeps my copy of a blob conflict: its bytes replace the other file. */
  private async keepMineBlob(mine: FileRec | undefined, theirs: FileRec | undefined): Promise<void> {
    if (!theirs || theirs.deleted || !mine || mine.deleted || !(await this.engine.o.fs.stat(mine.path))) return;

    const diskBytes = await this.engine.o.fs.readBinary(mine.path);

    await this.dropLocal(mine);
    await this.engine.lock(theirs.file, async () => {
      await this.engine.o.fs.writeBinary(theirs.path, diskBytes);

      if (await this.engine.blobs.uploadBlob(theirs)) await this.engine.putIndex(theirs);
    });
  }

  private async keepMineText(mine: FileRec | undefined, theirs: FileRec | undefined, origPath: string): Promise<void> {
    if (theirs && !theirs.deleted) await this.dropLocal(theirs);

    if (mine && !mine.deleted) await this.engine.lock(mine.file, () => this.engine.moveRec(mine, origPath));
  }

  async resolveConflict(file: string, choice: ConflictChoice): Promise<void> {
    const conflict = this.engine.state.file(file).conflict;

    if (!conflict) throw new Error(CONFLICT_GONE);

    const mine = this.engine.files.get(file);
    const theirs = this.engine.files.get(conflict.other);

    if (choice === "theirs" && mine && !mine.deleted) await this.dropLocal(mine);

    if (choice === "mine" && conflict.kind === "blob") await this.keepMineBlob(mine, theirs);
    else if (choice === "mine") await this.keepMineText(mine, theirs, conflict.origPath);

    await this.engine.state.setConflict(file, undefined);
  }

  /** Removes a file that never reached the server from every local table. */
  private async forgetUnsynced(mine: FileRec): Promise<void> {
    await this.engine.state.forget(mine.file);
  }

  private async adopt(mine: FileRec, otherId: string): Promise<void> {
    // A reconcile of the other file before the merge would move the local file aside.
    this.engine.state.file(otherId).held = true;

    try {
      await this.replaceByOther(mine, otherId);
    } finally {
      this.engine.state.file(otherId).held = false;
    }

    if (this.engine.files.has(otherId)) await this.engine.reconcile(otherId);
  }

  /** Removes the local file record and takes the other file in its place. */
  private async replaceByOther(mine: FileRec, otherId: string): Promise<void> {
    this.engine.emit("conflict", { path: mine.path, message: "adopted the remote file" });
    this.engine.audit("conflict", {
      path: mine.path,
      doc: mine.file,
      other: otherId,
      message: "adopted the remote file",
    });

    if (mine.rev > 0) {
      await this.engine.tombstone(mine);
    } else {
      await this.forgetUnsynced(mine);
    }

    const docState = this.engine.docs.get(mine.file);

    if (docState) await this.engine.unload(docState);

    await this.engine.learnFile(otherId);
    const fileRecord = this.engine.files.get(otherId);

    if (!fileRecord) return;

    const merge = mine.type === FileType.Data || mine.type === FileType.Config;

    if (merge && this.engine.state.doc(otherId).lastHash === undefined) this.engine.setLastHash(otherId, "adopted");

    await this.engine.pullDoc(otherId);

    if (merge) await this.engine.mergeIntoDisk(fileRecord);
  }

  /** Starts the collision handling when another live file of this device holds the path. Returns true for a doc. */
  startCollision(holder: FileRec | undefined, fileRecord: FileRec): boolean {
    if (!holder || holder.deleted || this.engine.state.file(holder.file).pendingVer === undefined) return false;

    const collided = isDocType(fileRecord.type);

    if (collided) this.engine.state.file(fileRecord.file).held = true;

    this.engine.background(
      "collision " + holder.path,
      this.engine.lock(holder.file, () => this.loseCollision(holder, fileRecord.file)),
    );

    return collided;
  }
}
