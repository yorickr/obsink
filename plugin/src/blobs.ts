import { b64dec, sha256Hex } from "./util";
import { PLUGIN_FILE_MAX } from "./classify";
import { FileType, type Format } from "./models";
import { PREFIX } from "./keys";
import { expectReply, type WireBlobVersion } from "./messages";
import { BLOB_RETRY_MS } from "./protocol-constants";
import { attachmentChange, type AttachmentChange } from "./attachment";
import {
  UNKNOWN_FILE,
  BUNDLE_FAILED,
  type FileRec,
  type EngineOptions,
  type ActivityKind,
  type ActivityEvent,
  dec,
  isDocType,
} from "./engine";
import type { AuditKind, AuditFields } from "./audit";
import type { Classified } from "./classify";
import type { SyncState } from "./state";
import type { Api } from "./http";
import type { Transport } from "./transport";
import type { PluginBundles } from "./bundles";
import type { Conflicts } from "./conflicts";

const DOWNLOAD_FAILED = "blob download failed";

/** The engine members that {@link BlobSync} uses. */
interface BlobEngine {
  readonly o: EngineOptions;
  readonly state: Pick<SyncState, "file" | "fileIds" | "markBlobPending" | "setBlobState" | "setStat">;
  readonly files: SyncState["files"];
  readonly api: Pick<Api, "getBlob" | "putBlob">;
  readonly transport: Pick<Transport, "request">;
  readonly bundles: Pick<
    PluginBundles,
    "applyBundle" | "bundleUploading" | "localManifestVersion" | "pluginFile" | "scheduleBundle"
  >;
  readonly conflicts: Pick<Conflicts, "addConflict">;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly keptAfterDelete: Set<string>;
  readonly stopped: boolean;
  emit(kind: ActivityKind, fields?: Omit<ActivityEvent, "time" | "kind">): void;
  audit(kind: AuditKind, fields: AuditFields): void;
  log(...logArguments: unknown[]): void;
  background(what: string, work: Promise<unknown>): void;
  lock<T>(id: string, work: () => Promise<T>): Promise<T>;
  synced(path: string): boolean;
  classifyPath(path: string): Promise<Classified | null>;
  recByPath(path: string): FileRec | undefined;
  debounceLocal(path: string): void;
  fileFailed(id: string, error: Error): void;
  reconcile(id: string): Promise<void>;
  publishEdit(fileRecord: FileRec, mayConvert: boolean): Promise<void>;
  moveToConflictCopy(path: string, why: string, to?: { doc?: string; pending?: boolean }): Promise<string>;
  createLocal(path: string, type: FileType, format: Format | null): Promise<void>;
  localDeleted(fileRecord: FileRec): Promise<void>;
  putIndex(fileRecord: FileRec): Promise<void>;
}

/** Attachments: upload, download, local changes and old versions. */
export class BlobSync {
  constructor(private engine: BlobEngine) {}

  async keepEditedBlob(old: FileRec): Promise<void> {
    this.engine.keptAfterDelete.add(old.path);
    this.engine.state.setBlobState(old.file, null);
    this.engine.state.markBlobPending(old.file, false);
    this.engine.state.setStat(old.file, null);
    this.engine.debounceLocal(old.path);
  }

  async blobEditedLocally(fileRecord: FileRec): Promise<boolean> {
    if (!(await this.engine.o.fs.stat(fileRecord.path))) return false;

    if (this.engine.state.file(fileRecord.file).blobPending) return true;

    const synced = this.engine.state.file(fileRecord.file).blobState;

    if (!synced) return false;

    return (await sha256Hex(await this.engine.o.fs.readBinary(fileRecord.path))) !== synced.plain;
  }

  async uploadBlob(fileRecord: FileRec): Promise<boolean> {
    const plugin = this.engine.bundles.pluginFile(fileRecord.path);

    if (
      plugin &&
      (((await this.engine.o.fs.stat(fileRecord.path))?.size ?? 0) > PLUGIN_FILE_MAX ||
        !(await this.engine.bundles.localManifestVersion(plugin.id)))
    )
      return false;

    const diskBytes = await this.engine.o.fs.readBinary(fileRecord.path);
    const plain = await sha256Hex(diskBytes);
    const sealed = this.engine.o.codec.seal("blob", fileRecord.file, diskBytes);
    const blobHash = await sha256Hex(sealed);

    try {
      await this.engine.api.putBlob(blobHash, sealed);
    } catch (error) {
      this.engine.log("blob upload deferred", fileRecord.path, error);
      this.engine.state.markBlobPending(fileRecord.file, true);
      // The synced blob stays, so that a newer remote version is still seen.
      this.engine.state.setBlobState(fileRecord.file, {
        blob: this.engine.state.file(fileRecord.file).blobState?.blob ?? "",
        plain,
      });

      return false;
    }

    fileRecord.blob = blobHash;
    this.engine.state.markBlobPending(fileRecord.file, false);
    this.engine.state.setBlobState(fileRecord.file, { blob: blobHash, plain });
    const fileStat = await this.engine.o.fs.stat(fileRecord.path);

    if (fileStat) this.engine.state.setStat(fileRecord.file, fileStat);

    return true;
  }

  async flushBlobUploads(): Promise<void> {
    for (const id of this.engine.state.fileIds((entry) => entry.blobPending)) {
      const fileRecord = this.engine.files.get(id);

      if (!fileRecord || fileRecord.deleted) {
        this.engine.state.markBlobPending(id, false);
        continue;
      }

      await this.engine.lock(id, () => this.sendPending(fileRecord));
    }
  }

  /** Sends an upload that waits. The caller holds the lock of the file. */
  async sendPending(fileRecord: FileRec): Promise<void> {
    if (!(await this.engine.o.fs.stat(fileRecord.path))) return;

    if (this.localChange(fileRecord) === "download") return this.meetWaitingBlob(fileRecord);

    if (await this.uploadBlob(fileRecord)) await this.engine.putIndex(fileRecord);
  }

  async tryDownloadAttachment(fileRecord: FileRec): Promise<Uint8Array | null> {
    if (!fileRecord.blob) return null;

    try {
      return await this.downloadAttachment(fileRecord.file, fileRecord.blob);
    } catch (error) {
      this.engine.log(DOWNLOAD_FAILED, fileRecord.path, error);
      this.engine.state.file(fileRecord.file).downloadError = (error as Error).message;

      return null;
    }
  }

  async writeBlobLocal(fileRecord: FileRec, blobBytes: Uint8Array): Promise<void> {
    const plain = await sha256Hex(blobBytes);

    await this.engine.o.fs.writeBinary(fileRecord.path, blobBytes);
    this.engine.state.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
    const fileStat = await this.engine.o.fs.stat(fileRecord.path);

    if (fileStat) this.engine.state.setStat(fileRecord.file, fileStat);
  }

  /** A failure is recorded and does not stop the caller. */
  async onRemoteBlob(fileRecord: FileRec): Promise<void> {
    try {
      await this.applyRemoteBlob(fileRecord);
    } catch (error) {
      this.engine.fileFailed(fileRecord.file, error as Error);
    }
  }

  private async applyRemoteBlob(fileRecord: FileRec): Promise<void> {
    const synced = this.engine.state.file(fileRecord.file).blobState;

    if (!this.engine.synced(fileRecord.path) || (synced && synced.blob === fileRecord.blob)) return;

    const plugin = this.engine.bundles.pluginFile(fileRecord.path);

    if (plugin) return this.engine.bundles.scheduleBundle(plugin.id);

    const exists = !!(await this.engine.o.fs.stat(fileRecord.path));

    // A delete is left to the delete handling, with its mass delete check. `edited` does not change this.
    const change = attachmentChange({ file: exists, synced: !!synced, remote: true, edited: false, same: null });

    if (change !== "download") return;

    await this.engine.lock(fileRecord.file, async () => {
      const blobBytes = await this.tryDownloadAttachment(fileRecord);

      if (!blobBytes) return this.scheduleDownloadRetry(fileRecord);

      this.engine.state.file(fileRecord.file).download = undefined;
      await this.installBlob(fileRecord, blobBytes);
    });
  }

  /** Writes a downloaded blob. A local file that was edited or never synced stays as a copy, unless it is the same content. */
  private async installBlob(fileRecord: FileRec, blobBytes: Uint8Array): Promise<void> {
    // The file can appear or go away during the download.
    const exists = !!(await this.engine.o.fs.stat(fileRecord.path));
    const synced = !!this.engine.state.file(fileRecord.file).blobState;
    const plain = await sha256Hex(blobBytes);
    const change = attachmentChange({
      file: exists,
      synced,
      remote: true,
      edited: exists && (await this.blobEditedLocally(fileRecord)),
      same: exists ? (await sha256Hex(await this.engine.o.fs.readBinary(fileRecord.path))) === plain : null,
    });

    if (change === "delete") return;

    if (change === "adopt") {
      this.engine.state.markBlobPending(fileRecord.file, false);
      this.engine.state.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
      const fileStat = await this.engine.o.fs.stat(fileRecord.path);

      if (fileStat) this.engine.state.setStat(fileRecord.file, fileStat);

      return;
    }

    if (change === "aside") await this.keepBlobCopy(fileRecord);

    await this.writeBlobLocal(fileRecord, blobBytes);
  }

  private scheduleDownloadRetry(fileRecord: FileRec): void {
    if (this.engine.stopped) return;

    const entry = this.engine.state.file(fileRecord.file);
    const prev = entry.download;
    const attempts = prev && prev.blob === fileRecord.blob ? prev : { blob: fileRecord.blob!, "n": 0 };

    this.engine.fileFailed(fileRecord.file, new Error(`blob download failed, retrying: ${entry.downloadError}`));

    const delays = this.engine.o.blobRetryMs ?? BLOB_RETRY_MS;
    const delay = delays[Math.min(attempts.n, delays.length - 1)];

    attempts.n++;
    entry.download = attempts;
    const retryKey = "d:" + fileRecord.file;
    const timer = this.engine.timers.get(retryKey);

    if (timer) clearTimeout(timer);

    this.engine.timers.set(
      retryKey,
      setTimeout(() => {
        this.engine.timers.delete(retryKey);
        const cur = this.engine.files.get(fileRecord.file);

        if (
          this.engine.stopped ||
          !cur ||
          cur.deleted ||
          !cur.blob ||
          cur.blob !== attempts.blob ||
          this.engine.state.file(cur.file).blobState?.blob === cur.blob
        ) {
          this.engine.state.file(fileRecord.file).download = undefined;

          return;
        }

        this.engine.background("blob download " + cur.path, this.onRemoteBlob(cur));
      }, delay),
    );
  }

  /** Renames the locally edited file to a conflict copy, registers a conflict for it, and clears the sync state of `fileRecord`. */
  async keepBlobCopy(fileRecord: FileRec): Promise<void> {
    const why = this.engine.state.file(fileRecord.file).blobState
      ? "attachment changed on both sides"
      : "attachment differs from the synced file";
    const alt = await this.engine.moveToConflictCopy(fileRecord.path, why, { doc: fileRecord.file, pending: true });

    this.engine.state.markBlobPending(fileRecord.file, false);

    // A copy on a path that does not sync stays on this device.
    if (!this.engine.synced(alt)) return;

    this.engine.keptAfterDelete.add(alt);
    const classified = await this.engine.classifyPath(alt);

    await this.engine.createLocal(alt, classified?.type ?? FileType.Blob, classified?.format ?? null);
    this.engine.keptAfterDelete.delete(alt);
    const copy = this.engine.recByPath(alt);

    if (copy && !copy.deleted)
      await this.engine.conflicts.addConflict({
        file: copy.file,
        other: fileRecord.file,
        origPath: fileRecord.path,
        kind: "blob",
      });
  }

  private missingBlob(fileRecord: FileRec): boolean {
    if (
      fileRecord.deleted ||
      fileRecord.type !== FileType.Blob ||
      !fileRecord.blob ||
      this.engine.state.file(fileRecord.file).blobPending
    )
      return false;

    return this.engine.state.file(fileRecord.file).blobState?.blob !== fileRecord.blob;
  }

  async downloadMissingBlobs(alive: () => boolean): Promise<void> {
    const bundles = new Set<string>();

    for (const fileRecord of this.engine.files.values()) {
      if (!alive()) return;

      if (!this.missingBlob(fileRecord)) continue;

      const plugin = this.engine.bundles.pluginFile(fileRecord.path);

      if (plugin) bundles.add(plugin.id);
      else await this.onRemoteBlob(fileRecord);
    }

    for (const id of bundles)
      if (alive())
        await this.engine
          .lock("bundle:" + id, () => this.engine.bundles.applyBundle(id))
          .catch((error) => this.engine.log(BUNDLE_FAILED, id, error));
  }

  async reconcileBlob(fileRecord: FileRec): Promise<void> {
    if (this.engine.state.file(fileRecord.file).converting) return;

    const fileStat = await this.engine.o.fs.stat(fileRecord.path);
    const synced = this.engine.state.file(fileRecord.file).blobState;

    if (!fileStat) {
      const change = attachmentChange({
        file: false,
        synced: !!synced,
        remote: !!fileRecord.blob,
        edited: false,
        same: null,
      });

      // A download is left to the retry and the resync.
      if (change === "delete") await this.engine.localDeleted(fileRecord);

      return;
    }

    const plain = await this.changedHash(fileRecord, fileStat);

    if (plain === null) return;

    if (this.localChange(fileRecord) === "download") return this.meetWaitingBlob(fileRecord);

    await this.publishBlob(fileRecord, plain, fileStat, !!synced);
  }

  /** The hash of the file on disk, or null when it has the synced content. */
  private async changedHash(fileRecord: FileRec, fileStat: { mtime: number; size: number }): Promise<string | null> {
    const { blobState: synced, stat: cached } = this.engine.state.file(fileRecord.file);

    if (synced && cached && cached.mtime === fileStat.mtime && cached.size === fileStat.size) return null;

    const plain = await sha256Hex(await this.engine.o.fs.readBinary(fileRecord.path));

    if (synced?.plain !== plain) return plain;

    this.engine.state.setStat(fileRecord.file, fileStat);

    return null;
  }

  /** The decision for a file on disk that has a change. A plugin file waits for its bundle, not for its blob. */
  private localChange(fileRecord: FileRec): AttachmentChange {
    const synced = this.engine.state.file(fileRecord.file).blobState;

    return attachmentChange({
      file: true,
      synced: !!synced,
      // An empty synced blob is a version of before a type conversion, so the new one waits too.
      remote: !!fileRecord.blob && synced?.blob !== fileRecord.blob && !this.engine.bundles.pluginFile(fileRecord.path),
      edited: true,
      same: null,
    });
  }

  /** A local file that meets a remote version follows the rule for an attachment changed on both sides. */
  private async meetWaitingBlob(fileRecord: FileRec): Promise<void> {
    const remote = await this.tryDownloadAttachment(fileRecord);

    if (!remote) return this.scheduleDownloadRetry(fileRecord);

    await this.installBlob(fileRecord, remote);
  }

  /** Uploads a changed local blob. A plugin file waits for its bundle. */
  private async publishBlob(
    fileRecord: FileRec,
    plain: string,
    stat: { mtime: number; size: number },
    known: boolean,
  ): Promise<void> {
    const plugin = this.engine.bundles.pluginFile(fileRecord.path);

    if (plugin && !this.engine.bundles.bundleUploading.has(plugin.id)) {
      if (!known && fileRecord.blob && this.engine.o.settings().pluginRuns(plugin.id))
        this.engine.bundles.scheduleBundle(plugin.id);

      return;
    }

    await this.engine.publishEdit(fileRecord, known && !plugin);
  }

  async blobVersions(
    file: string,
  ): Promise<{ rev: number; blob: string; created: number; device: string | null; size: number }[]> {
    const blobVersionsReply = expectReply(
      await this.engine.transport.request({ "t": "blob_versions", file }),
      "blob_versions",
      "blob versions failed",
    );

    return blobVersionsReply.list.map((value: WireBlobVersion) => {
      let device: string | null = null;

      try {
        const meta = JSON.parse(dec.decode(this.engine.o.codec.open("meta", file, b64dec(value.meta))));

        if (typeof meta.dev === "string") device = meta.dev;
      } catch {
        device = null;
      }

      return { rev: value.rev, blob: value.blob, created: value.created, device, size: value.size };
    });
  }

  async listBlobVersions(
    path: string,
  ): Promise<{ rev: number; created: number; device: string | null; size: number }[]> {
    const fileRecord = this.engine.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return [];

    return (await this.blobVersions(fileRecord.file)).map(({ rev, created, device, size }) => ({
      rev,
      created,
      device,
      size,
    }));
  }

  async downloadAttachment(file: string, blobHash: string): Promise<Uint8Array> {
    const sealed = await this.engine.api.getBlob(blobHash);

    if ((await sha256Hex(sealed)) !== blobHash) throw new Error("blob hash mismatch");

    return this.engine.o.codec.open("blob", file, sealed);
  }

  async restoreBlobVersion(path: string, rev: number): Promise<void> {
    const fileRecord = this.engine.recByPath(path);

    if (!fileRecord || fileRecord.deleted) throw new Error(UNKNOWN_FILE);

    const blobVersion = (await this.blobVersions(fileRecord.file)).find((elem) => elem.rev === rev);

    if (!blobVersion) throw new Error("version is gone");

    const blobBytes = await this.downloadAttachment(fileRecord.file, blobVersion.blob);

    // A blob from before the file became a doc goes to disk as a local edit.
    if (isDocType(fileRecord.type)) {
      await this.engine.o.fs.writeBinary(path, blobBytes);
      await this.engine.reconcile(fileRecord.file);
    } else {
      await this.engine.lock(fileRecord.file, async () => {
        fileRecord.blob = blobVersion.blob;
        await this.writeBlobLocal(fileRecord, blobBytes);

        if (await this.uploadBlob(fileRecord)) await this.engine.putIndex(fileRecord);
      });
    }

    this.engine.emit("restore", { path: fileRecord.path, size: blobBytes.length });
    this.engine.audit("restore", { path: fileRecord.path, doc: fileRecord.file, message: `restored version ${rev}` });
  }
}
