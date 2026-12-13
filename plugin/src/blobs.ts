import { b64dec, sha256Hex } from "./util";
import { PLUGIN_FILE_MAX } from "./classify";
import { FileType } from "./models";
import { PREFIX } from "./keys";
import { expectReply, type WireBlobVersion } from "./messages";
import { BLOB_RETRY_MS } from "./protocol-constants";
import { UNKNOWN_FILE, BUNDLE_FAILED, type FileRec, dec, isDocType, type SyncEngine } from "./engine";

const DOWNLOAD_FAILED = "blob download failed";

/** Attachments: upload, download, local changes and old versions. */
export class BlobSync {
  constructor(private engine: SyncEngine) {}

  /** Docs whose open editor ended before Obsidian saved it. Maps the doc to the disk hash at detach (null if no file). */
  private downloadErrors = new Map<string, string>();
  dlFails = new Map<string, { blob: string; n: number }>();
  blobState = new Map<string, { blob: string; plain: string }>();
  blobPending = new Set<string>();

  async keepEditedBlob(old: FileRec): Promise<void> {
    this.setBlobState(old.file, null);
    this.markBlobPending(old.file, false);
    this.engine.setStat(old.file, null);
    this.engine.debounceLocal(old.path);
  }

  async blobEditedLocally(fileRecord: FileRec): Promise<boolean> {
    if (!(await this.engine.o.fs.stat(fileRecord.path))) return false;

    if (this.blobPending.has(fileRecord.file)) return true;

    const synced = this.blobState.get(fileRecord.file);

    if (!synced) return false;

    return (await sha256Hex(await this.engine.o.fs.readBinary(fileRecord.path))) !== synced.plain;
  }

  setBlobState(id: string, blobState: { blob: string; plain: string } | null): void {
    if (blobState) {
      this.engine.clearFailure(id);
      this.blobState.set(id, blobState);
      void this.engine.o.kv.set(PREFIX.BLOB_STATE + id, blobState);
    } else {
      this.blobState.delete(id);
      void this.engine.o.kv.del(PREFIX.BLOB_STATE + id);
    }
  }

  markBlobPending(id: string, on: boolean): void {
    if (on) {
      this.blobPending.add(id);
      void this.engine.o.kv.set(PREFIX.BLOB_PENDING + id, true);
    } else {
      this.blobPending.delete(id);
      void this.engine.o.kv.del(PREFIX.BLOB_PENDING + id);
    }
  }

  async uploadBlob(fileRecord: FileRec): Promise<boolean> {
    const prefix = this.engine.bundles.pluginFile(fileRecord.path);

    if (prefix && (((await this.engine.o.fs.stat(fileRecord.path))?.size ?? 0) > PLUGIN_FILE_MAX || !(await this.engine.bundles.localManifestVersion(prefix.id)))) return false;

    const diskBytes = await this.engine.o.fs.readBinary(fileRecord.path);
    const plain = await sha256Hex(diskBytes);
    const sealed = this.engine.o.codec.seal("blob", fileRecord.file, diskBytes);
    const blobHash = await sha256Hex(sealed);

    try {
      await this.engine.api.putBlob(blobHash, sealed);
    } catch (error) {
      this.engine.log("blob upload deferred", fileRecord.path, error);
      this.markBlobPending(fileRecord.file, true);
      this.setBlobState(fileRecord.file, { blob: "", plain });

      return false;
    }

    fileRecord.blob = blobHash;
    this.markBlobPending(fileRecord.file, false);
    this.setBlobState(fileRecord.file, { blob: blobHash, plain });
    const fileStat = await this.engine.o.fs.stat(fileRecord.path);

    if (fileStat) this.engine.setStat(fileRecord.file, fileStat);

    return true;
  }

  async flushBlobUploads(): Promise<void> {
    for (const id of [...this.blobPending]) {
      const fileRecord = this.engine.files.get(id);

      if (!fileRecord || fileRecord.deleted) {
        this.markBlobPending(id, false);
        continue;
      }

      await this.engine.lock(id, async () => {
        if (!(await this.engine.o.fs.stat(fileRecord.path))) return;

        if (await this.uploadBlob(fileRecord)) await this.engine.putIndex(fileRecord);
      });
    }
  }

  async downloadBlob(fileRecord: FileRec): Promise<Uint8Array | null> {
    if (!fileRecord.blob) return null;

    try {
      const sealed = await this.engine.api.getBlob(fileRecord.blob);

      if ((await sha256Hex(sealed)) !== fileRecord.blob) throw new Error("blob hash mismatch");

      return this.engine.o.codec.open("blob", fileRecord.file, sealed);
    } catch (error) {
      this.engine.log(DOWNLOAD_FAILED, fileRecord.path, error);
      this.downloadErrors.set(fileRecord.file, (error as Error).message);

      return null;
    }
  }

  async writeBlobLocal(fileRecord: FileRec, blobBytes: Uint8Array): Promise<void> {
    const plain = await sha256Hex(blobBytes);

    await this.engine.o.fs.writeBinary(fileRecord.path, blobBytes);
    this.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
    const fileStat = await this.engine.o.fs.stat(fileRecord.path);

    if (fileStat) this.engine.setStat(fileRecord.file, fileStat);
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
    const synced = this.blobState.get(fileRecord.file);

    if (!this.engine.synced(fileRecord.path) || (synced && synced.blob === fileRecord.blob)) return;

    const prefix = this.engine.bundles.pluginFile(fileRecord.path);

    if (prefix) return this.engine.bundles.scheduleBundle(prefix.id);

    const exists = !!(await this.engine.o.fs.stat(fileRecord.path));

    await this.engine.lock(fileRecord.file, async () => {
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

      if ((await sha256Hex(await this.engine.o.fs.readBinary(fileRecord.path))) === plain) {
        this.markBlobPending(fileRecord.file, false);
        this.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
        const fileStat = await this.engine.o.fs.stat(fileRecord.path);

        if (fileStat) this.engine.setStat(fileRecord.file, fileStat);

        return;
      }

      await this.keepBlobCopy(fileRecord);
    }

    await this.writeBlobLocal(fileRecord, blobBytes);
  }

  private scheduleDownloadRetry(fileRecord: FileRec): void {
    if (this.engine.stopped) return;

    const prev = this.dlFails.get(fileRecord.file);
    const func = prev && prev.blob === fileRecord.blob ? prev : { blob: fileRecord.blob!, "n": 0 };

    this.engine.fileFailed(fileRecord.file, new Error(`blob download failed, retrying: ${this.downloadErrors.get(fileRecord.file)}`));

    const delay = BLOB_RETRY_MS[Math.min(func.n, BLOB_RETRY_MS.length - 1)];

    func.n++;
    this.dlFails.set(fileRecord.file, func);
    const deleteKey = "d:" + fileRecord.file;
    const timeout = this.engine.timers.get(deleteKey);

    if (timeout) clearTimeout(timeout);

    this.engine.timers.set(
      deleteKey,
      setTimeout(() => {
        this.engine.timers.delete(deleteKey);
        const cur = this.engine.files.get(fileRecord.file);

        if (this.engine.stopped || !cur || cur.deleted || !cur.blob || cur.blob !== func.blob || this.blobState.get(cur.file)?.blob === cur.blob) {
          this.dlFails.delete(fileRecord.file);

          return;
        }

        this.engine.background("blob download " + cur.path, this.onRemoteBlob(cur));
      }, delay),
    );
  }

  /** Renames the locally edited file to a conflict copy, registers a conflict for it, and clears the sync state of `fileRecord`. */
  async keepBlobCopy(fileRecord: FileRec): Promise<void> {
    const alt = this.engine.uniquePath(fileRecord.path);

    this.engine.emit("conflict", { path: alt, message: `renamed from ${fileRecord.path}`, pending: true });
    this.engine.audit("conflict", { path: alt, doc: fileRecord.file, message: `attachment changed on both sides, renamed from ${fileRecord.path}` });
    await this.engine.renameLocal(fileRecord.path, alt);
    this.markBlobPending(fileRecord.file, false);
    this.engine.keptAfterDelete.add(alt);
    const classified = await this.engine.classifyPath(alt);

    await this.engine.createLocal(alt, classified?.type ?? FileType.Blob, classified?.format ?? null);
    this.engine.keptAfterDelete.delete(alt);
    const copy = this.engine.recByPath(alt);

    if (copy && !copy.deleted) await this.engine.conflicts.addConflict({ file: copy.file, other: fileRecord.file, origPath: fileRecord.path, kind: "blob" });
  }

  private missingBlob(fileRecord: FileRec): boolean {
    if (fileRecord.deleted || fileRecord.type !== FileType.Blob || !fileRecord.blob || this.blobPending.has(fileRecord.file)) return false;

    return this.blobState.get(fileRecord.file)?.blob !== fileRecord.blob;
  }

  async downloadMissingBlobs(alive: () => boolean): Promise<void> {
    const bundles = new Set<string>();

    for (const fileRecord of [...this.engine.files.values()]) {
      if (!alive()) return;

      if (!this.missingBlob(fileRecord)) continue;

      const prefix = this.engine.bundles.pluginFile(fileRecord.path);

      if (prefix) bundles.add(prefix.id);
      else await this.onRemoteBlob(fileRecord);
    }

    for (const id of bundles) if (alive()) await this.engine.lock("bundle:" + id, () => this.engine.bundles.applyBundle(id)).catch((error) => this.engine.log(BUNDLE_FAILED, id, error));
  }

  /** A new local file at the path of a synced blob: the same content is adopted, other content moves aside. */
  private async adoptRemoteBlob(fileRecord: FileRec, plain: string, str: { mtime: number; size: number }): Promise<void> {
    const remote = await this.downloadBlob(fileRecord);

    if (!remote) return;

    if ((await sha256Hex(remote)) === plain) {
      this.setBlobState(fileRecord.file, { blob: fileRecord.blob!, plain });
      this.engine.setStat(fileRecord.file, str);

      return;
    }

    const alt = this.engine.uniquePath(fileRecord.path);

    this.engine.emit("conflict", { path: alt, message: `renamed from ${fileRecord.path}` });
    this.engine.audit("conflict", { path: alt, doc: fileRecord.file, message: `attachment differs from the synced file, renamed from ${fileRecord.path}` });
    await this.engine.renameLocal(fileRecord.path, alt);
    this.engine.debounceLocal(alt);
    await this.writeBlobLocal(fileRecord, remote);
  }

  async reconcileBlob(fileRecord: FileRec): Promise<void> {
    if (this.engine.converting.has(fileRecord.file)) return;

    const fileStat = await this.engine.o.fs.stat(fileRecord.path);
    const synced = this.blobState.get(fileRecord.file);

    if (!fileStat) {
      if (synced) await this.engine.localDeleted(fileRecord);

      return;
    }

    const cached = this.engine.stats.get(fileRecord.file);

    if (synced && cached && cached.mtime === fileStat.mtime && cached.size === fileStat.size) return;

    const plain = await sha256Hex(await this.engine.o.fs.readBinary(fileRecord.path));

    if (synced && synced.plain === plain) {
      this.engine.setStat(fileRecord.file, fileStat);

      return;
    }

    await this.publishBlob(fileRecord, plain, fileStat, !!synced);
  }

  /** A changed local blob: plugin files wait for their bundle, a new file at a synced path adopts or moves aside, any other is uploaded. */
  private async publishBlob(fileRecord: FileRec, plain: string, str: { mtime: number; size: number }, known: boolean): Promise<void> {
    const prefix = this.engine.bundles.pluginFile(fileRecord.path);

    if (prefix && !this.engine.bundles.bundleUploading.has(prefix.id)) {
      if (!known && fileRecord.blob && this.engine.o.settings().pluginRuns(prefix.id)) this.engine.bundles.scheduleBundle(prefix.id);

      return;
    }

    if (!known && fileRecord.blob && !prefix) return this.adoptRemoteBlob(fileRecord, plain, str);

    await this.engine.publishEdit(fileRecord, known && !prefix);
  }

  async blobVersionList(file: string): Promise<{ rev: number; blob: string; created: number; device: string | null; size: number }[]> {
    const blobVersionsReply = expectReply(await this.engine.transport.request({ "t": "blob_versions", file }), "blob_versions", "blob versions failed");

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

  async listBlobVersions(path: string): Promise<{ rev: number; created: number; device: string | null; size: number }[]> {
    const fileRecord = this.engine.recByPath(path);

    if (!fileRecord || fileRecord.deleted) return [];

    return (await this.blobVersionList(fileRecord.file)).map(({ rev, created, device, size }) => ({ rev, created, device, size }));
  }

  async fetchBlobVersion(file: string, blobHash: string): Promise<Uint8Array> {
    const sealed = await this.engine.api.getBlob(blobHash);

    if ((await sha256Hex(sealed)) !== blobHash) throw new Error("blob hash mismatch");

    return this.engine.o.codec.open("blob", file, sealed);
  }

  async restoreBlobVersion(path: string, rev: number): Promise<void> {
    const fileRecord = this.engine.recByPath(path);

    if (!fileRecord || fileRecord.deleted) throw new Error(UNKNOWN_FILE);

    const blobVersion = (await this.blobVersionList(fileRecord.file)).find((elem) => elem.rev === rev);

    if (!blobVersion) throw new Error("version is gone");

    const blobBytes = await this.fetchBlobVersion(fileRecord.file, blobVersion.blob);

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
