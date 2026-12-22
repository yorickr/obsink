import {
  MarkdownView,
  Notice,
  FileSystemAdapter,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  editorInfoField,
  type App,
  type TextAreaComponent,
  type TextComponent,
} from "obsidian";
import { DEFAULT_LIMITS, SyncEngine, engineLimits, type Status, STATUS_TEXT, type StatusReason } from "./engine";
import {
  ActivityModal,
  BlobVersionsModal,
  ConflictModal,
  DeletedModal,
  FileInfoModal,
  OldCopyModal,
  RestoreModal,
  ask,
} from "./modals";
import { SodiumCodec } from "./crypto";
import { unlockVault } from "./vault";
import { Api } from "./http";
import {
  DeviceKeyAuth,
  OidcAuth,
  finishCodeLogin,
  getAuthConfig,
  pairDevice,
  startCodeLogin,
  type Auth,
  type AuthConfig,
  type OidcClient,
  type PkceRequest,
} from "./auth";
import { KV, deleteDb, migrateStores } from "./store";
import { ObsidianFS, obsidianHttp } from "./obsidian-fs";
import { bindingHost, editorHost, isNestedEditor } from "./editor";
import { PLUGIN_ID, classify, runsHere, type ClassifyOptions, type PluginOverride } from "./classify";
import { PluginReloader } from "./plugins";
import {
  DEFAULT_MASS_DELETE,
  VaultSettingsStore,
  parseVaultSettings,
  type VaultSettings,
  type MassDeleteRule,
} from "./settings";
import { LARGE_FILE_LIMIT_MIB_DEFAULT } from "./protocol-constants";
import { ObsidianInternals } from "./obsidian-internals";
import { AUTH_KEY, dbName, folderNamespace } from "./keys";
import { fromHex, toHex } from "./util";

const RENDER_EVERY_MS = 1000;
const URL_INPUT_DEBOUNCE_MS = 600;
const NOT_RUNNING = "Sync is not running";
const FORGET_DEVICE = "Forget this device";
const RESET_STATE = "Reset sync state";

interface Settings {
  serverUrl: string;
  deviceName: string;
  vaultId: string;
  syncPluginCode: boolean;
  pluginOverrides: Record<string, PluginOverride>;
  paused: boolean;
  compactAfter: number;
  pullBatch: number;
}

const DEFAULTS: Settings = {
  serverUrl: "",
  deviceName: "",
  vaultId: "",
  syncPluginCode: false,
  pluginOverrides: {},
  paused: false,
  ...DEFAULT_LIMITS,
};
const REDIRECT_URI = "obsidian://obsink/oauth";
const LocalStore = {
  deviceId: "obsink:device-id",
  method: "obsink:method",
  oidc: "obsink:oidc",
  refresh: "obsink:refresh",
  key: "obsink:key",
  vaultPin: "obsink:vault-pin",
};
const LABELS: Record<Status, string> = {
  connected: "Sync: connected",
  syncing: "Sync: syncing",
  offline: "Sync: offline",
  error: "Sync: error",
  paused: "Sync: paused",
};

function colorFor(name: string): string {
  let hashValue = 0;

  for (const char of name) hashValue = (hashValue * 31 + char.charCodeAt(0)) >>> 0;

  return `hsl(${hashValue % 360}, 70%, 50%)`;
}

export default class LiveVaultSync extends Plugin {
  settings: Settings = { ...DEFAULTS };
  engine: SyncEngine | null = null;
  private store: KV | null = null;
  private namespace = "";
  private statusEl: HTMLElement | null = null;
  private status: Status = "offline";
  private statusReason: StatusReason | undefined;
  private lastRender = 0;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private activityListeners = new Set<() => void>();
  private pkce: PkceRequest | null = null;
  private tab: SyncSettingTab | null = null;
  reloader: PluginReloader | null = null;
  readonly vaultSettings = new VaultSettingsStore(this.app.vault.configDir);
  internals = new ObsidianInternals(this.app);
  authConfig: AuthConfig | null = null;
  loginNeeded = false;

  private async ensureDefaults(): Promise<void> {
    if (!this.settings.vaultId) {
      this.settings.vaultId = toHex(crypto.getRandomValues(new Uint8Array(8)));
      await this.saveSettings();
    }

    if (!this.settings.deviceName) {
      this.settings.deviceName = Platform.isMobile ? "mobile" : "desktop";
      await this.saveSettings();
    }
  }

  private addCommands(): void {
    this.addCommand({
      id: "restore-version",
      name: "Restore file to an earlier version",
      callback: () => void this.restoreCommand(),
    });
    this.addCommand({
      id: "restore-deleted",
      name: "Restore a deleted file",
      callback: () => this.restoreDeletedCommand(),
    });
    this.addCommand({ id: "resolve-conflicts", name: "Resolve sync conflicts", callback: () => this.showConflicts() });
    this.addCommand({
      id: "resolve-old-copies",
      name: "Decide on possible old copies",
      callback: () => this.showOldCopies(),
    });
    this.addCommand({ id: "show-activity", name: "Show sync activity", callback: () => this.showActivity("local") });
    this.addCommand({ id: "show-audit", name: "Show shared audit log", callback: () => this.showActivity("shared") });
    this.addCommand({ id: "file-info", name: "Sync info for this file", callback: () => void this.fileInfoCommand() });
    this.addCommand({ id: "pause-sync", name: "Pause sync", callback: () => void this.pauseSync() });
    this.addCommand({ id: "resume-sync", name: "Resume sync", callback: () => void this.resumeSync() });
  }

  private registerVaultEvents(): void {
    const vault = this.app.vault;

    this.registerEvent(vault.on("modify", (file) => this.engine?.notifyModified(file.path)));
    this.registerEvent(vault.on("create", (file) => this.engine?.notifyCreated(file.path)));
    this.registerEvent(vault.on("delete", (file) => this.engine?.notifyDeleted(file.path)));
    this.registerEvent(vault.on("rename", (file, old) => this.engine?.notifyRenamed(old, file.path)));
    this.registerEvent(
      this.internals.onRawChange((path) => {
        if (path.startsWith(`${this.app.vault.configDir}/`)) this.engine?.notifyModified(path);
      }),
    );
  }

  private onVisibility(): void {
    if (!Platform.isMobile || !this.engine) return;

    if (document.visibilityState === "visible") this.engine.resume();
    else this.engine.pause();
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    await this.ensureDefaults();
    await this.setNamespace();

    this.reloader = new PluginReloader(
      this.internals,
      this.app.vault.configDir,
      this.manifest.id,
      () => ({ syncPluginCode: this.settings.syncPluginCode, runs: (id) => this.runsHere(id) }),
      () => this.engine,
    );

    for (const type of ["keydown", "pointerdown"] as const)
      this.registerDomEvent(document, type, () => this.reloader?.touch(), { capture: true });

    this.statusEl = this.addStatusBarItem();
    this.statusEl.style.cursor = "pointer";
    this.registerDomEvent(this.statusEl, "click", () =>
      this.engine?.summary().failed ? this.showConflicts() : this.showActivity(),
    );
    this.renderStatus();
    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.registerObsidianProtocolHandler("obsink/oauth", (params) => {
      this.finishOidcLogin(params as { code?: string; state?: string; error?: string })
        .then(() => new Notice("Logged in"))
        .catch((error) => new Notice((error as Error).message))
        .finally(() => this.tab?.display());
    });
    this.addCommands();
    this.registerEditorExtension([
      bindingHost,
      editorHost(
        () => this.engine,
        (value) => (isNestedEditor(value) ? null : (value.state.field(editorInfoField, false)?.file?.path ?? null)),
        () => ({ name: this.settings.deviceName, color: colorFor(this.settings.deviceName) }),
      ),
    ]);

    this.registerVaultEvents();
    this.registerDomEvent(document, "visibilitychange", () => this.onVisibility());

    this.app.workspace.onLayoutReady(() => void this.startEngine());
  }

  async onunload(): Promise<void> {
    if (this.renderTimer) clearTimeout(this.renderTimer);

    this.reloader?.destroy();
    await this.stopEngine();
  }

  private async loadSettings(): Promise<void> {
    const { excludedPlugins, ...data } = ((await this.loadData()) ?? {}) as Partial<Settings> & {
      excludedPlugins?: string[];
    };

    this.settings = { ...DEFAULTS, ...data, pluginOverrides: { ...data.pluginOverrides } };

    if (!excludedPlugins) return;

    for (const id of excludedPlugins) this.settings.pluginOverrides[id] = "off";

    await this.saveSettings();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private localGet(storageKey: string): string | null {
    return this.app.loadLocalStorage(storageKey) ?? null;
  }

  get deviceId(): string | null {
    return this.localGet(LocalStore.deviceId);
  }

  get method(): string | null {
    return this.localGet(LocalStore.method);
  }

  get masterKey(): Uint8Array | null {
    const handle = this.localGet(LocalStore.key);

    return handle ? fromHex(handle) : null;
  }

  private async setNamespace(): Promise<void> {
    const adapter = this.app.vault.adapter;
    const old = this.settings.vaultId;

    this.namespace = await folderNamespace(
      old,
      adapter instanceof FileSystemAdapter ? adapter.getBasePath() : undefined,
    );
    await migrateStores(old, this.namespace);
  }

  private keyStore(): Promise<KV> {
    return KV.open(dbName(this.namespace));
  }

  async loadAuthConfig(): Promise<AuthConfig> {
    this.authConfig = await getAuthConfig(obsidianHttp, this.settings.serverUrl);

    return this.authConfig;
  }

  async makeAuth(): Promise<Auth | null> {
    const id = this.deviceId;
    const base = this.settings.serverUrl;

    if (!id || !base) return null;

    if (this.method === "oidc") {
      const client = JSON.parse(this.localGet(LocalStore.oidc) ?? "null") as OidcClient | null;

      if (!client) return null;

      const tokens = {
        get: () => this.localGet(LocalStore.refresh),
        set: (token: string) => this.app.saveLocalStorage(LocalStore.refresh, token),
      };

      return new OidcAuth(obsidianHttp, base, client, id, this.settings.deviceName, tokens);
    }

    const keyStore = await this.keyStore();

    try {
      const signingKey = await keyStore.get<CryptoKey>(AUTH_KEY);

      return signingKey ? new DeviceKeyAuth(obsidianHttp, base, id, signingKey) : null;
    } finally {
      keyStore.close();
    }
  }

  async pair(code: string): Promise<void> {
    const { deviceId, key: signingKey } = await pairDevice(
      obsidianHttp,
      this.settings.serverUrl,
      code.trim(),
      this.settings.deviceName,
    );
    const keyStore = await this.keyStore();

    await keyStore.set(AUTH_KEY, signingKey);
    keyStore.close();
    this.app.saveLocalStorage(LocalStore.deviceId, deviceId);
    this.app.saveLocalStorage(LocalStore.method, "device_key");
    this.loginNeeded = false;
  }

  async startOidcLogin(): Promise<void> {
    const oidcConfig = (this.authConfig ?? (await this.loadAuthConfig())).oidc;

    if (!oidcConfig) throw new Error("this server has no OpenID Connect login");

    this.pkce = await startCodeLogin(obsidianHttp, oidcConfig, REDIRECT_URI);
    window.open(this.pkce.url);
  }

  async finishOidcLogin(params: { code?: string; state?: string; error?: string }): Promise<void> {
    const req = this.pkce;

    this.pkce = null;

    if (!req) throw new Error("login failed: no login in progress");

    const refresh = await finishCodeLogin(obsidianHttp, req, params);

    if (this.method !== "oidc" || !this.deviceId)
      this.app.saveLocalStorage(LocalStore.deviceId, toHex(crypto.getRandomValues(new Uint8Array(16))));

    this.app.saveLocalStorage(LocalStore.method, "oidc");
    this.app.saveLocalStorage(LocalStore.oidc, JSON.stringify(req.client));
    this.app.saveLocalStorage(LocalStore.refresh, refresh);
    this.loginNeeded = false;
    await (await this.makeAuth())!.session();

    if (this.masterKey) await this.startEngine();
  }

  async unlock(passphrase: string): Promise<void> {
    const auth = await this.makeAuth();

    if (!auth) throw new Error("pair or log in first");

    const api = new Api(obsidianHttp, this.settings.serverUrl, auth);
    const { master, pin } = await unlockVault(api, passphrase, this.localGet(LocalStore.vaultPin));

    this.app.saveLocalStorage(LocalStore.vaultPin, pin);
    this.app.saveLocalStorage(LocalStore.key, toHex(master));
  }

  async forget(): Promise<void> {
    await this.stopEngine();

    for (const storageKey of Object.values(LocalStore)) this.app.saveLocalStorage(storageKey, null);

    const keyStore = await this.keyStore();

    await keyStore.del(AUTH_KEY);
    keyStore.close();
    this.loginNeeded = false;
    this.setStatus("offline");
  }

  /** Drops all local sync state but keeps the pairing and the passphrase. The next start uploads the whole vault again.
   *  With `pull`, synced files outside the config folder go to the system trash first, so the next start downloads the server copy. */
  async resetSyncState(pull = false): Promise<void> {
    await this.stopEngine();

    if (pull) {
      const opts = this.classifyOptions();

      for (const file of this.app.vault.getFiles())
        if (classify(file.path, opts)) await this.app.vault.trash(file, true);
    }

    const old = this.namespace;
    const oldKv = await this.keyStore();
    const oldSigningKey = await oldKv.get<CryptoKey>(AUTH_KEY);

    oldKv.close();
    this.settings.vaultId = toHex(crypto.getRandomValues(new Uint8Array(8)));
    await this.saveSettings();
    await this.setNamespace();

    if (oldSigningKey) {
      const keyStore = await this.keyStore();

      await keyStore.set(AUTH_KEY, oldSigningKey);
      keyStore.close();
    }

    for (const db of await indexedDB.databases()) {
      if (db.name === dbName(old) || db.name?.startsWith(`${old}:doc:`)) await deleteDb(db.name);
    }

    await this.startEngine();
  }

  /** True when the plugin runs on this device. */
  runsHere(id: string, shared: ReadonlySet<string> = this.engine?.bundles.sharedPlugins() ?? new Set()): boolean {
    const blocked = Platform.isMobile && !!this.internals.manifests()[id]?.isDesktopOnly;

    return runsHere(id, shared, this.settings.pluginOverrides, blocked);
  }

  /** Writes a synced setting. Throws when the value is not valid. */
  async saveVaultSettings(patch: Partial<VaultSettings>): Promise<void> {
    parseVaultSettings(JSON.stringify(patch));
    const vaultFs = new ObsidianFS(this.app, this.internals);

    await this.vaultSettings.save(vaultFs, patch);

    if (this.engine) this.engine.notifyModified(this.vaultSettings.path);
    else await this.vaultSettings.reload(vaultFs);
  }

  /** The synced settings. Without a running engine, reads the file first. */
  async readVaultSettings(): Promise<VaultSettings> {
    if (!this.engine) await this.vaultSettings.reload(new ObsidianFS(this.app, this.internals));

    return this.vaultSettings.current;
  }

  classifyOptions(): ClassifyOptions {
    return {
      configDir: this.app.vault.configDir,
      allowlist: this.vaultSettings.allowlist,
      largeFileBytes: () => this.vaultSettings.largeFileBytes,
      pluginSync: () => this.settings.syncPluginCode,
      pluginRuns: (id) => this.settings.syncPluginCode && this.runsHere(id),
    };
  }

  async pauseSync(): Promise<void> {
    this.settings.paused = true;
    await this.saveSettings();
    await this.stopEngine();
    this.setStatus("paused");
  }

  async resumeSync(): Promise<void> {
    this.settings.paused = false;
    await this.saveSettings();
    await this.startEngine();
  }

  async startEngine(): Promise<void> {
    await this.stopEngine();

    if (this.settings.paused) {
      this.setStatus("paused");

      return;
    }

    const master = this.masterKey;
    const auth = master ? await this.makeAuth() : null;

    if (!auth || !master) return;

    const codec = await SodiumCodec.create(master);

    this.store = await KV.open(dbName(this.namespace));
    this.engine = new SyncEngine({
      "fs": new ObsidianFS(this.app, this.internals),
      "kv": this.store,
      codec,
      http: obsidianHttp,
      baseUrl: this.settings.serverUrl,
      auth,
      deviceName: this.settings.deviceName,
      appVersion: this.manifest.version,
      vaultId: this.namespace,
      settings: () => this.classifyOptions(),
      vaultSettings: this.vaultSettings,
      massDelete: () => this.vaultSettings.current.massDelete,
      pluginOverrides: () => (this.settings.syncPluginCode ? this.settings.pluginOverrides : null),
      plugins: this.reloader ?? undefined,
      ...engineLimits(this.settings),
      confirmMassDelete: (count, total, what) =>
        ask(this.app, `${count} of ${total} files would be deleted (${what}). Continue?`, "Delete"),
      onStatus: (status, reason) => this.setStatus(status, reason),
      notice: (message) => {
        new Notice(`Obsink: ${message}`);
      },
      onActivity: (activityEvent) => {
        if (activityEvent.kind === "conflict" && activityEvent.oldCopy) this.oldCopyNotice(activityEvent.path ?? "");
        else if (activityEvent.kind === "conflict" && activityEvent.pending)
          this.conflictNotice(activityEvent.path ?? "");

        this.scheduleRender();

        for (const activityListener of this.activityListeners) activityListener();
      },
    });
    await this.engine.start();
  }

  async stopEngine(): Promise<void> {
    const syncEngine = this.engine;

    this.engine = null;
    await syncEngine?.stop();
    this.store?.close();
    this.store = null;
  }

  private setStatus(status: Status, reason?: StatusReason): void {
    this.status = status;

    if (status === "error" && reason === "login-required" && !this.loginNeeded) {
      this.loginNeeded = true;
      this.tab?.display();
    }

    this.statusReason = reason;
    this.scheduleRender();
  }

  private scheduleRender(): void {
    if (this.renderTimer) return;

    const wait = Math.max(0, this.lastRender + RENDER_EVERY_MS - Date.now());

    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.renderStatus();
    }, wait);
  }

  private statusLabel(sum: ReturnType<SyncEngine["summary"]> | undefined): string {
    const reason = this.statusReason;

    if (this.status === "error" && reason) return `${LABELS.error}: ${STATUS_TEXT[reason]}`;

    if (!sum) return LABELS[this.status];

    if (this.status === "syncing" && sum.working > 0)
      return `Sync: syncing ${sum.working} ${sum.working === 1 ? "file" : "files"}`;

    if (this.status !== "connected") return LABELS[this.status];

    return this.connectedLabel(sum);
  }

  private connectedLabel(sum: ReturnType<SyncEngine["summary"]>): string {
    if (sum.failed > 0) return `Sync: ${sum.failed} ${sum.failed === 1 ? "file" : "files"} failed`;

    if (sum.unsynced > 0) return `Sync: ${sum.unsynced} unsynced`;

    if (!sum.lastSync) return LABELS[this.status];

    return `Sync: synced ${new Date(sum.lastSync).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }

  private statusTip(sum: ReturnType<SyncEngine["summary"]> | undefined): string {
    const tip: string[] = [];

    if (this.statusReason) tip.push(STATUS_TEXT[this.statusReason]);

    try {
      tip.push(`Server: ${new URL(this.settings.serverUrl).host}`);
    } catch {}

    tip.push(`Device: ${this.settings.deviceName}`);

    if (sum) {
      tip.push(`Known files: ${sum.known}`);

      if (sum.lastError)
        tip.push(`Last error: ${sum.lastError.message} (${new Date(sum.lastError.time).toLocaleTimeString()})`);
    }

    return tip.join("\n");
  }

  private renderStatus(): void {
    if (!this.statusEl) return;

    this.lastRender = Date.now();
    const sum = this.engine?.summary();

    this.statusEl.setText(this.statusLabel(sum));
    this.statusEl.setAttr("title", this.statusTip(sum));
  }

  private showConflicts(): void {
    const engine = this.engine;

    if (!engine) return void new Notice(NOT_RUNNING);

    if (!engine.conflicts.pendingConflicts().length && !engine.pendingFailures().length)
      return void new Notice("No pending conflicts");

    new ConflictModal(this.app, engine).open();
  }

  private showOldCopies(): void {
    const engine = this.engine;

    if (!engine) return void new Notice(NOT_RUNNING);

    if (!engine.pendingOldCopies().length) return void new Notice("No pending files");

    new OldCopyModal(this.app, engine).open();
  }

  private oldCopyNotice(path: string): void {
    const notice = new Notice("", 0);

    notice.messageEl.createDiv({ text: `Possible old copy of a deleted file: ${path}` });
    notice.messageEl.createEl("button", { text: "Decide" }).addEventListener("click", () => {
      notice.hide();
      this.showOldCopies();
    });
  }

  private conflictNotice(path: string): void {
    const notice = new Notice("", 0);

    notice.messageEl.createDiv({ text: `Sync conflict: ${path}` });
    notice.messageEl.createEl("button", { text: "Resolve" }).addEventListener("click", () => {
      notice.hide();
      this.showConflicts();
    });
  }

  private showActivity(tab: "local" | "shared" = "local"): void {
    const engine = this.engine;

    if (!engine) return void new Notice(NOT_RUNNING);

    new ActivityModal(
      this.app,
      () => engine.activity(),
      (listener) => {
        this.activityListeners.add(listener);

        return () => this.activityListeners.delete(listener);
      },
      () => engine.auditLog(),
      tab,
    ).open();
  }

  private async fileInfoCommand(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    const engine = this.engine;

    if (!file || !engine) return void new Notice("Open a synced file first");

    const info = await engine.fileInfo(file.path);

    if (!info) return void new Notice("This file is not synced");

    new FileInfoModal(this.app, info).open();
  }

  private async restoreCommand(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    const engine = this.engine;

    if (!file || !engine) return void new Notice("Open a synced file first");

    let versions;

    try {
      const blobs = await engine.blobs.listBlobVersions(file.path);

      versions = await engine.listVersions(file.path);

      if (blobs.length) return void new BlobVersionsModal(this.app, file.path, blobs, versions, engine).open();
    } catch (error) {
      return void new Notice("Cannot list versions: " + (error as Error).message);
    }

    if (!versions.length) return void new Notice("No earlier versions yet");

    new RestoreModal(this.app, file.path, versions, engine).open();
  }

  private restoreDeletedCommand(): void {
    const engine = this.engine;

    if (!engine) return void new Notice(NOT_RUNNING);

    const files = engine.listDeleted();

    if (!files.length) return void new Notice("No deleted files");

    new DeletedModal(this.app, files, engine).open();
  }
}

class SyncSettingTab extends PluginSettingTab {
  private pairingCode = "";
  private passphrase = "";
  private urlTimer: ReturnType<typeof setTimeout> | null = null;
  private authError = "";
  private offPlugins: (() => void) | null = null;

  constructor(
    app: App,
    private plugin: LiveVaultSync,
  ) {
    super(app, plugin);
  }

  hide(): void {
    this.offPlugins?.();
    this.offPlugins = null;
  }

  display(): void {
    const element = this.containerEl;

    element.empty();
    const plugin = this.plugin;

    this.offPlugins?.();
    this.offPlugins = null;

    new Setting(element).setName("Server").setHeading();
    new Setting(element)
      .setName("Server URL")
      .setDesc("Address of the relay server, for example https://sync.example.com")
      .addText((input) =>
        input.setValue(plugin.settings.serverUrl).onChange(async (serverUrl) => {
          plugin.settings.serverUrl = serverUrl.trim();
          plugin.authConfig = null;
          await plugin.saveSettings();

          if (this.urlTimer) clearTimeout(this.urlTimer);

          this.urlTimer = setTimeout(() => this.loadConfig(authEl), URL_INPUT_DEBOUNCE_MS);
        }),
      );
    new Setting(element)
      .setName("Device name")
      .setDesc("Name of this device in the activity log, in conflict copies and in the file history.")
      .addText((input) =>
        input.setValue(plugin.settings.deviceName).onChange(async (deviceName) => {
          plugin.settings.deviceName = deviceName.trim();
          await plugin.saveSettings();
        }),
      );
    const authEl = element.createDiv();

    this.renderAuth(authEl);

    if (!plugin.authConfig && plugin.settings.serverUrl && (!plugin.deviceId || plugin.loginNeeded))
      this.loadConfig(authEl);

    if (!plugin.deviceId || plugin.loginNeeded || !plugin.masterKey) return;

    this.renderSync(element);
    this.renderSynced();
    this.renderPlugins(element);
    this.renderDanger(element);
  }

  private loadConfig(authEl: HTMLElement): void {
    const plugin = this.plugin;

    if (!plugin.settings.serverUrl) return;

    plugin
      .loadAuthConfig()
      .then(() => (this.authError = ""))
      .catch((error) => (this.authError = `Cannot read the login methods: ${(error as Error).message}`))
      .finally(() => this.renderAuth(authEl));
  }

  private renderAuth(element: HTMLElement): void {
    element.empty();
    const plugin = this.plugin;
    const paired = !!plugin.deviceId;

    if (paired && !plugin.loginNeeded) return this.renderUnlock(element);

    if (this.authError) element.createEl("p", { text: this.authError });

    const authConfig = plugin.authConfig;

    if (!authConfig) return;

    this.renderMethods(element, authConfig, paired);
  }

  private renderMethods(element: HTMLElement, authConfig: AuthConfig, paired: boolean): void {
    if (!paired && authConfig.methods.includes("device_key")) this.renderPairing(element);

    if (authConfig.oidc && (!paired || this.plugin.method === "oidc")) this.renderOidc(element, authConfig.oidc.issuer);

    if (paired) this.renderForget(element);
  }

  private renderPairing(element: HTMLElement): void {
    const plugin = this.plugin;

    new Setting(element)
      .setName("Pairing code")
      .setDesc("Printed by the server on start, or from `obsink-server pairing-code`")
      .addText((input) => input.onChange((code) => (this.pairingCode = code)));
    new Setting(element).addButton((button) =>
      button
        .setButtonText("Pair with code")
        .setCta()
        .onClick(async () => {
          try {
            await plugin.pair(this.pairingCode);
            new Notice("Paired");
            this.display();
          } catch (error) {
            new Notice((error as Error).message);
          }
        }),
    );
  }

  private renderOidc(element: HTMLElement, issuer: string): void {
    const plugin = this.plugin;
    const desc = plugin.loginNeeded ? "The login ended. Log in again." : "Log in at your identity provider.";

    new Setting(element)
      .setName("Single sign-on")
      .setDesc(desc)
      .addButton((button) =>
        button
          .setButtonText(`Log in with ${new URL(issuer).host}`)
          .setCta()
          .onClick(async () => {
            try {
              await plugin.startOidcLogin();
            } catch (error) {
              new Notice((error as Error).message);
            }
          }),
      );
  }

  private renderForget(element: HTMLElement): void {
    new Setting(element)
      .setName("This device")
      .setDesc("The server refused this device.")
      .addButton((button) =>
        button
          .setButtonText(FORGET_DEVICE)
          .setWarning()
          .onClick(async () => {
            await this.plugin.forget();
            this.display();
          }),
      );
  }

  private renderUnlock(element: HTMLElement): void {
    const plugin = this.plugin;

    if (plugin.masterKey) return;

    new Setting(element)
      .setName("Passphrase")
      .setDesc(
        "Encrypts your vault. The first device sets it. The server never receives it. Losing it means losing the data.",
      )
      .addText((input) => {
        input.inputEl.type = "password";
        input.onChange((enteredPassphrase) => (this.passphrase = enteredPassphrase));
      });
    new Setting(element).addButton((button) =>
      button
        .setButtonText("Unlock and start sync")
        .setCta()
        .onClick(async () => {
          try {
            await plugin.unlock(this.passphrase);
            await plugin.startEngine();
            new Notice("Sync started");
            this.display();
          } catch (error) {
            new Notice((error as Error).message);
          }
        }),
    );
  }

  private renderSync(element: HTMLElement): void {
    const plugin = this.plugin;

    new Setting(element).setName("Sync").setHeading();
    const how = plugin.method === "oidc" ? "Logged in with single sign-on" : "Paired with a device key";
    const device = new Setting(element).setName("This device").setDesc(`${how} and unlocked.`);

    void crypto.subtle.digest("SHA-256", new Uint8Array(plugin.masterKey!)).then((buffer) => {
      device.setDesc(`${how} and unlocked. Key fingerprint: ${toHex(new Uint8Array(buffer)).slice(0, 16)}`);
    });
    device
      .addButton((button) =>
        button.setButtonText(plugin.settings.paused ? "Resume sync" : "Pause sync").onClick(async () => {
          if (plugin.settings.paused) await plugin.resumeSync();
          else await plugin.pauseSync();

          this.display();
        }),
      )
      .addButton((button) =>
        button.setButtonText("Reconnect").onClick(() => {
          if (plugin.settings.paused) return;

          if (plugin.engine) plugin.engine.reconnectNow();
          else void plugin.startEngine();
        }),
      );
    this.renderLimit(
      element,
      "compactAfter",
      "Compaction threshold",
      "Updates of a note before this device makes a snapshot",
    );
    this.renderLimit(element, "pullBatch", "Pull batch", "Notes that this device pulls at the same time");
  }

  private renderLimit(
    element: HTMLElement,
    limit: keyof typeof DEFAULT_LIMITS,
    name: string,
    description: string,
  ): void {
    const plugin = this.plugin;

    new Setting(element)
      .setName(name)
      .setDesc(`${description}. Default ${DEFAULT_LIMITS[limit]}. Applies when sync starts again.`)
      .addText((input) =>
        input.setValue(String(plugin.settings[limit])).onChange(async (text) => {
          plugin.settings[limit] = engineLimits({ [limit]: Number(text) })[limit];
          await plugin.saveSettings();
        }),
      );
  }

  private renderSynced(): void {
    new Setting(this.containerEl)
      .setName("Synced settings")
      .setDesc("These settings apply to all devices.")
      .setHeading();
    this.addSyncedSetting(
      "Large file limit (MiB)",
      `A note, canvas or data file above this size syncs as a whole file, without merge. A change on two devices then makes a conflict copy. From 1 to 255. Default ${LARGE_FILE_LIMIT_MIB_DEFAULT}.`,
      "largeFileLimitMiB",
      String,
      (text) => (text.trim() ? Number(text) : NaN),
    );
    this.addSyncedSetting(
      "Sync allowlist",
      "Path patterns of the files that sync, one for each line. `.obsidian/**` is the config folder. A file that is not on the list stays on the disk and on the server and gets no changes.",
      "allowlist",
      (patterns) => patterns.join("\n"),
      (text) =>
        text
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      true,
    );
    this.addMassDeleteSetting(
      "Mass delete: file count",
      `Sync asks before it deletes more files than this in one step. Default ${DEFAULT_MASS_DELETE.fileCount}.`,
      "fileCount",
    );
    this.addMassDeleteSetting(
      "Mass delete: minimum files for percent rule",
      `The percent rule applies only when one step deletes more files than this. This stops one delete in a small vault from counting as a mass delete. Default ${DEFAULT_MASS_DELETE.percentMinFiles}.`,
      "percentMinFiles",
    );
    this.addMassDeleteSetting(
      "Mass delete: percent",
      `Sync asks before one step deletes more than this percentage of all files. From 0 to 100. Default ${DEFAULT_MASS_DELETE.percent}.`,
      "percent",
    );
  }

  private addMassDeleteSetting(name: string, description: string, field: keyof MassDeleteRule): void {
    this.addSyncedSetting(
      name,
      description,
      "massDelete",
      (rule) => String(rule[field]),
      (text) => ({ ...this.plugin.vaultSettings.current.massDelete, [field]: text.trim() ? Number(text) : NaN }),
    );
  }

  private addSyncedSetting<K extends keyof VaultSettings>(
    name: string,
    description: string,
    key: K,
    toText: (value: VaultSettings[K]) => string,
    fromText: (text: string) => VaultSettings[K],
    multiline = false,
  ): void {
    const bind = (input: TextComponent | TextAreaComponent): void => {
      void this.plugin.readVaultSettings().then((values) => void input.setValue(toText(values[key])));
      input.inputEl.addEventListener("change", () => {
        const patch: Partial<VaultSettings> = { [key]: fromText(input.getValue()) };

        void this.plugin
          .saveVaultSettings(patch)
          .catch((error) => new Notice(`Obsink: ${error instanceof Error ? error.message : String(error)}`));
      });
    };
    const setting = new Setting(this.containerEl).setName(name).setDesc(description);

    if (multiline) setting.addTextArea(bind);
    else setting.addText(bind);
  }

  private renderDanger(element: HTMLElement): void {
    const plugin = this.plugin;

    new Setting(element).setName("Danger zone").setHeading();
    new Setting(element)
      .setName(RESET_STATE)
      .setDesc(
        "Deletes the local sync state and uploads the whole vault again. Use this after the server data was deleted. Keeps the pairing and the passphrase.",
      )
      .addButton((button) =>
        button
          .setButtonText(RESET_STATE)
          .setWarning()
          .onClick(async () => {
            if (!(await ask(this.app, "Delete the local sync state and upload the whole vault again?", RESET_STATE)))
              return;

            try {
              await plugin.resetSyncState();
              new Notice("Sync state reset");
            } catch (error) {
              new Notice((error as Error).message);
            }

            this.display();
          }),
      );
    this.renderDownloadVault(element);
    new Setting(element)
      .setName(FORGET_DEVICE)
      .setDesc("Deletes the pairing and the passphrase from this device.")
      .addButton((button) =>
        button
          .setButtonText(FORGET_DEVICE)
          .setWarning()
          .onClick(async () => {
            await plugin.forget();
            this.display();
          }),
      );
  }

  private renderDownloadVault(element: HTMLElement): void {
    const plugin = this.plugin;

    new Setting(element)
      .setName("Download vault from server")
      .setDesc(
        "Moves the synced files of this vault to the system trash, deletes the local sync state and downloads the whole vault from the server. Use this to start a new vault from the server. Keeps the pairing and the passphrase.",
      )
      .addButton((button) =>
        button
          .setButtonText("Download vault")
          .setWarning()
          .onClick(async () => {
            if (
              !(await ask(
                this.app,
                "Move the synced files of this vault to the system trash and download the whole vault from the server?",
                "Download vault",
              ))
            )
              return;

            try {
              await plugin.resetSyncState(true);
              new Notice("Downloading vault from server");
            } catch (error) {
              new Notice((error as Error).message);
            }

            this.display();
          }),
      );
  }

  private renderPluginRow(
    element: HTMLElement,
    id: string,
    manifest: { name: string; version: string } | undefined,
    shared: ReadonlySet<string>,
    changed: (ids: string[]) => Promise<void>,
  ): void {
    const plugin = this.plugin;

    new Setting(element)
      .setName(manifest ? manifest.name : id)
      .setDesc(manifest ? `${manifest.version} · ${id}` : "not installed on this device")
      .addToggle((toggle) =>
        toggle
          .setTooltip("Enabled on all devices")
          .setValue(shared.has(id))
          .onChange(async (value) => {
            if (!plugin.engine) return;

            const next = new Set(plugin.engine.bundles.sharedPlugins());

            if (value) next.add(id);
            else next.delete(id);

            await plugin.engine.bundles.setSharedPlugins(next);
            await changed([id]);
          }),
      )
      .addDropdown((dropdown) => {
        dropdown.selectEl.title = "On this device";
        dropdown
          .addOptions({ follow: "Follow shared", on: "Always on here", off: "Always off here" })
          .setValue(plugin.settings.pluginOverrides[id] ?? "follow")
          .onChange(async (override) => {
            if (override === "on" || override === "off") plugin.settings.pluginOverrides[id] = override;
            else delete plugin.settings.pluginOverrides[id];

            await plugin.saveSettings();
            await changed([id]);
          });
      })
      .addButton((button) =>
        button
          .setButtonText("Delete")
          .setWarning()
          .onClick(async () => {
            if (!plugin.engine || !(await ask(this.app, `Delete ${manifest?.name ?? id} from all devices?`, "Delete")))
              return;

            await plugin.engine.bundles.deletePlugin(id);
            await plugin.internals.uninstall(id);
            delete plugin.settings.pluginOverrides[id];
            await plugin.saveSettings();
            await changed([]);
          }),
      );
  }

  private renderPlugins(element: HTMLElement): void {
    const plugin = this.plugin;

    new Setting(element).setName("Plugins").setHeading();
    new Setting(element)
      .setName("Install and update plugins from other devices")
      .setDesc(
        "Off by default. When on, this device sends and receives the files of the community plugins that run on it. A device with the passphrase can then run code on this device.",
      )
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.syncPluginCode).onChange(async (enabled) => {
          plugin.settings.syncPluginCode = enabled;
          await plugin.saveSettings();
          drawPlugins();
          await plugin.engine?.bundles.ensureSharedPlugins();
          await changed(plugin.engine?.bundles.remotePlugins() ?? []);
        }),
      );
    const list = element.createDiv();
    const changed = async (ids: string[]) => {
      await plugin.engine?.bundles.pluginToggled(ids);
      await plugin.internals.loadManifests();
      plugin.reloader?.refresh();
      drawPlugins();
    };
    const drawPlugins = () => {
      list.empty();

      if (!plugin.settings.syncPluginCode) return;

      const manifests = plugin.internals.manifests();
      const shared = plugin.engine?.bundles.sharedPlugins() ?? new Set<string>();
      const ids = new Set([...Object.keys(manifests), ...(plugin.engine?.bundles.remotePlugins() ?? []), ...shared]);

      ids.delete(PLUGIN_ID);
      const name = (id: string) => manifests[id]?.name ?? id;

      for (const id of [...ids].sort((leftId, right) => name(leftId).localeCompare(name(right))))
        this.renderPluginRow(list, id, manifests[id], shared, changed);
    };

    drawPlugins();
    const off = plugin.internals.onPluginsChanged(drawPlugins);

    if (off) this.offPlugins = off;
  }
}
