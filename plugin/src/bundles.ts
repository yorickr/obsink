import {
  classify,
  enabledPluginsPath,
  pluginFileOf,
  pluginSettingsOf,
  sharedPluginsPath,
  PLUGIN_FILE_MAX,
  PLUGIN_ID,
} from "./classify";
import { FileType } from "./models";
import { PREFIX } from "./keys";
import {
  MANIFEST_FILE,
  BUNDLE_FAILED,
  PLUGIN_QUIET_MS,
  type FileRec,
  dec,
  cmpVersion,
  type EngineOptions,
  type ActivityKind,
  type ActivityEvent,
} from "./engine";
import type { AuditKind, AuditFields } from "./audit";
import type { SyncState } from "./state";
import type { BlobSync } from "./blobs";

const BUNDLE_DEBOUNCE_MS = 300;

/** The engine members that {@link PluginBundles} uses. */
interface BundleEngine {
  readonly o: EngineOptions;
  readonly state: Pick<SyncState, "file">;
  readonly files: SyncState["files"];
  readonly blobs: Pick<BlobSync, "tryDownloadAttachment" | "writeBlobLocal">;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly stopped: boolean;
  readonly ready: boolean;
  emit(kind: ActivityKind, fields?: Omit<ActivityEvent, "time" | "kind">): void;
  audit(kind: AuditKind, fields: AuditFields): void;
  log(...logArguments: unknown[]): void;
  background(what: string, work: Promise<unknown>): void;
  lock<T>(id: string, work: () => Promise<T>): Promise<T>;
  tag(path: string, content: string): void;
  scan(): Promise<void>;
  recByPath(path: string): FileRec | undefined;
  reconcile(id: string): Promise<void>;
  createLocal(path: string, type: FileType, format: null): Promise<void>;
  removeLocal(fileRecord: FileRec, strict?: boolean): Promise<void>;
  localDeleted(fileRecord: FileRec): Promise<void>;
}

/** Community plugins: the shared and enabled lists, and the upload and install of plugin code. */
export class PluginBundles {
  constructor(private engine: BundleEngine) {}

  shared = new Set<string>();
  enabled = new Set<string>();
  bundleUploading = new Set<string>();

  get sharedPath(): string {
    return sharedPluginsPath(this.engine.o.settings().configDir);
  }

  get enabledPath(): string {
    return enabledPluginsPath(this.engine.o.settings().configDir);
  }

  pluginFile(path: string): { id: string; file: string } | null {
    return pluginFileOf(path, this.engine.o.settings().configDir);
  }

  private manifestPath(id: string): string {
    return `${this.engine.o.settings().configDir}/plugins/${id}/manifest.json`;
  }

  /** True for a plugin file that a remote delete leaves here: plugin code sync or the plugin is off. */
  leavesDeleted(path: string): boolean {
    const plugin = this.pluginFile(path);
    const over = this.engine.o.pluginOverrides?.();

    return !!plugin && (!over || over[plugin.id] === "off");
  }

  async deletePluginFile(old: FileRec, id: string): Promise<void> {
    this.engine.emit("delete", { path: old.path, message: "remote" });
    await this.engine.o.plugins?.removing(id);
    await this.engine.removeLocal(old, true);
    this.engine.o.plugins?.bundleWritten(id, null);
  }

  /** The IDs of the plugins with a `manifest.json` on the server. */
  remotePlugins(): string[] {
    const ids = new Set<string>();

    for (const fileRecord of this.engine.files.values()) {
      const plugin = this.pluginFile(fileRecord.path);

      if (!fileRecord.deleted && plugin?.file === MANIFEST_FILE) ids.add(plugin.id);
    }

    return [...ids];
  }

  /** Deletes all files of one plugin, `data.json` included, here and on the server, and removes it from the shared list.
   *  Each device that syncs the plugin then removes it. */
  async deletePlugin(id: string): Promise<void> {
    await this.engine.o.plugins?.removing(id);

    for (const fileRecord of this.engine.files.values()) {
      if (
        fileRecord.deleted ||
        (this.pluginFile(fileRecord.path)?.id ??
          pluginSettingsOf(fileRecord.path, this.engine.o.settings().configDir)) !== id
      )
        continue;

      await this.engine.lock(fileRecord.file, async () => {
        await this.engine.removeLocal(fileRecord);
        await this.engine.localDeleted(fileRecord);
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
    await this.engine.o.fs.write(this.sharedPath, JSON.stringify([...new Set(ids)].sort(), null, 2));
    await this.sharedWritten();
  }

  /** With plugin code sync on: creates the shared list from the local `community-plugins.json`
   *  when neither the server nor the disk has it. */
  async ensureSharedPlugins(): Promise<void> {
    if (!this.engine.o.pluginOverrides?.()) return;

    const fileRecord = this.engine.recByPath(this.sharedPath);

    if ((fileRecord && !fileRecord.deleted) || (await this.engine.o.fs.stat(this.sharedPath))) return;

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

    this.engine.tag(this.enabledPath, listText);
    await this.engine.o.fs.write(this.enabledPath, listText);
  }

  async readIds(path: string): Promise<Set<string> | null> {
    try {
      const parsedIds = JSON.parse(await this.engine.o.fs.read(path));

      return Array.isArray(parsedIds)
        ? new Set(parsedIds.filter((item): item is string => typeof item === "string"))
        : null;
    } catch {
      return null;
    }
  }

  /** After a write of the shared list: installs the bundles that now run here and tells the app. */
  async sharedWritten(): Promise<void> {
    const next = await this.readIds(this.sharedPath);

    if (!next) return;

    const changed = [...new Set([...next, ...this.shared])].filter((id) => next.has(id) !== this.shared.has(id));

    if (!changed.length) return;

    this.shared = next;
    await this.pluginToggled(changed);
    this.engine.o.plugins?.sharedChanged();
  }

  /** A local write of `community-plugins.json` that Obsink did not make: plugins turned on or off without an override go to the shared list. */
  async enabledWritten(): Promise<void> {
    const now = await this.readIds(this.enabledPath);

    if (!now) return;

    const prev = this.enabled;

    this.enabled = now;
    const over = this.engine.o.pluginOverrides?.();

    if (!over) return;

    const next = this.sharedAfterToggle(prev, now, over);

    if (next.size !== this.shared.size || [...next].some((id) => !this.shared.has(id)))
      await this.setSharedPlugins(next);
  }

  private sharedAfterToggle(prev: Set<string>, now: Set<string>, over: Record<string, string>): Set<string> {
    const next = new Set(this.shared);

    for (const id of now) if (!prev.has(id) && !over[id] && id !== PLUGIN_ID) next.add(id);

    for (const id of prev) if (!now.has(id) && !over[id]) next.delete(id);

    return next;
  }

  /** Call after the user turns plugin sync on or off. For each plugin that now syncs: uploads the local files and installs the server bundle. */
  async pluginToggled(ids: string[]): Promise<void> {
    const on = ids.filter((id) => this.engine.o.settings().pluginRuns(id));

    if (!on.length) return;

    await this.engine.scan();

    for (const id of on)
      await this.engine
        .lock("bundle:" + id, () => this.applyBundle(id))
        .catch((error) => this.engine.log(BUNDLE_FAILED, id, error));
  }

  /** A plugin file outside of an upload of its bundle, or a too large one, is not a new file. */
  async isUnsyncedPluginFile(path: string): Promise<boolean> {
    const plugin = this.pluginFile(path);

    if (!plugin) return false;

    return !this.bundleUploading.has(plugin.id) || ((await this.engine.o.fs.stat(path))?.size ?? 0) > PLUGIN_FILE_MAX;
  }

  // ---------- blobs ----------

  async localManifestVersion(id: string): Promise<string | null> {
    try {
      return JSON.parse(await this.engine.o.fs.read(this.manifestPath(id))).version ?? null;
    } catch {
      return null;
    }
  }

  // ---------- plugin bundles ----------

  scheduleBundle(id: string): void {
    const bundleKey = "b:" + id;
    const timeout = this.engine.timers.get(bundleKey);

    if (timeout) clearTimeout(timeout);

    this.engine.timers.set(
      bundleKey,
      setTimeout(() => {
        this.engine.timers.delete(bundleKey);
        this.engine.background(
          "plugin bundle " + id,
          this.engine.lock("bundle:" + id, () => this.applyBundle(id)),
        );
      }, BUNDLE_DEBOUNCE_MS),
    );
  }

  scheduleUpload(id: string): void {
    const uploadKey = "u:" + id;
    const timeout = this.engine.timers.get(uploadKey);

    if (timeout) clearTimeout(timeout);

    this.engine.timers.set(
      uploadKey,
      setTimeout(() => {
        this.engine.timers.delete(uploadKey);
        this.engine.background("plugin upload " + id, this.uploadBundle(id));
      }, this.engine.o.pluginQuietMs ?? PLUGIN_QUIET_MS),
    );
  }

  /** The version in the server `manifest.json` of a plugin, or null when the server has none. Cached per blob in kv. */
  private async serverManifestVersion(id: string): Promise<string | null> {
    const man = this.engine.files
      .values()
      .find(
        (fileRecord) =>
          !fileRecord.deleted &&
          fileRecord.blob &&
          this.pluginFile(fileRecord.path)?.id === id &&
          this.pluginFile(fileRecord.path)!.file === MANIFEST_FILE,
      );

    if (!man) return null;

    const cached = await this.engine.o.kv.get<string>(PREFIX.MANIFEST_VERSION + man.blob);

    if (cached != null) return cached;

    const blobBytes = await this.engine.blobs.tryDownloadAttachment(man);

    if (!blobBytes) throw new Error("cannot read the server manifest of " + id);

    let version = "";

    try {
      version = String(JSON.parse(dec.decode(blobBytes)).version ?? "");
    } catch {}

    await this.engine.o.kv.set(PREFIX.MANIFEST_VERSION + man.blob, version);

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
      for (const path of [
        ...paths.filter((candidate) => candidate !== man),
        ...paths.filter((candidate) => candidate === man),
      ]) {
        const fileRecord = this.engine.recByPath(path);

        if (fileRecord && !fileRecord.deleted) await this.engine.reconcile(fileRecord.file);
        else if (await this.engine.o.fs.stat(path)) await this.engine.createLocal(path, FileType.Blob, null);
      }
    } finally {
      this.bundleUploading.delete(id);
    }
  }

  /** Uploads the local files of one plugin, `manifest.json` last, when the local version is newer than the server version. */
  uploadBundle(id: string): Promise<void> {
    return this.engine.lock("bundle:" + id, async () => {
      if (this.engine.stopped || !this.engine.ready || !this.engine.o.settings().pluginSync(id)) return;

      if (!(await this.uploadAllowed(id))) return;

      const version = (await this.localManifestVersion(id))!;
      const man = this.manifestPath(id);
      const paths = (await this.engine.o.fs.list()).filter(
        (path) => this.pluginFile(path)?.id === id && classify(path, this.engine.o.settings()),
      );

      await this.uploadBundleFiles(id, paths, man);

      const fileRecord = this.engine.recByPath(man);

      if (fileRecord?.blob) await this.engine.o.kv.set(PREFIX.MANIFEST_VERSION + fileRecord.blob, version);
    });
  }

  /** Writes all changed files of one plugin after all of them are downloaded, `manifest.json` last.
   *  Refuses an older version unless its index `rev` is newer than the last applied one. */
  async applyBundle(id: string): Promise<void> {
    if (!this.engine.o.settings().pluginRuns(id) || this.engine.stopped) return;

    const recs = this.engine.files
      .values()
      .filter(
        (fileRecord) =>
          !fileRecord.deleted &&
          fileRecord.type === FileType.Blob &&
          fileRecord.blob &&
          this.pluginFile(fileRecord.path)?.id === id,
      );
    const man = recs.find((fileRecord) => this.pluginFile(fileRecord.path)!.file === MANIFEST_FILE);
    const todo = recs.filter(
      (fileRecord) =>
        this.engine.state.file(fileRecord.file).blobState?.blob !== fileRecord.blob &&
        !this.engine.state.file(fileRecord.file).blobPending,
    );

    if (!man || !todo.length) return;

    const got = new Map<FileRec, Uint8Array>();

    for (const fileRecord of todo) {
      const blobBytes = await this.engine.blobs.tryDownloadAttachment(fileRecord);

      if (!blobBytes) return;

      got.set(fileRecord, blobBytes);
    }

    await this.installBundle(id, man, got);
  }

  private refuseOlder(man: FileRec, id: string, version: string, installed: string): void {
    this.engine.emit("error", {
      path: man.path,
      message: `refused ${id} ${version}: older than the installed ${installed}`,
    });
    this.engine.audit("error", {
      path: man.path,
      message: `refused ${id} ${version}: older than the installed ${installed}`,
    });
  }

  private async bundleVersion(man: FileRec, got: Map<FileRec, Uint8Array>): Promise<string | null> {
    try {
      return String(JSON.parse(dec.decode(got.get(man) ?? (await this.engine.o.fs.readBinary(man.path)))).version);
    } catch {
      return null;
    }
  }

  /** Checks the version of a downloaded bundle and writes its files. */
  private async installBundle(id: string, man: FileRec, got: Map<FileRec, Uint8Array>): Promise<void> {
    const version = await this.bundleVersion(man, got);

    if (version === null) return;

    const installed = await this.localManifestVersion(id);
    const lastRev = (await this.engine.o.kv.get<number>(PREFIX.PREV_REV + id)) ?? 0;

    if (installed && cmpVersion(version, installed) < 0 && man.rev <= lastRev)
      return this.refuseOlder(man, id, version, installed);

    for (const fileRecord of [...got.keys()].sort(
      (leftId, rightId) => Number(leftId === man) - Number(rightId === man),
    )) {
      await this.engine.lock(fileRecord.file, () => this.engine.blobs.writeBlobLocal(fileRecord, got.get(fileRecord)!));
    }

    await this.engine.o.kv.set(PREFIX.PREV_REV + id, Math.max(lastRev, man.rev));
    this.announceBundle(man, id, version, installed);
  }

  private announceBundle(man: FileRec, id: string, version: string, installed: string | null): void {
    const from = this.engine.state.file(man.file).sender ?? null;

    this.engine.emit("plugin", {
      path: man.path,
      message: `${installed ? "updated" : "installed"} ${id} ${version}${from ? " from " + from : ""}`,
    });
    this.engine.o.plugins?.bundleWritten(id, { version, from, update: !!installed });
  }
}
