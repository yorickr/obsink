import { MarkdownView, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, editorInfoField, type App } from "obsidian";
import { SyncEngine, type Status } from "./engine";
import { ActivityModal, BlobVersionsModal, ConflictModal, DeletedModal, FileInfoModal, OldCopyModal, RestoreModal, ask } from "./modals";
import { SodiumCodec } from "./crypto";
import { unlockVault } from "./vault";
import { Api } from "./http";
import { DeviceKeyAuth, OidcAuth, finishCodeLogin, getAuthConfig, pairDevice, startCodeLogin, type Auth, type AuthConfig, type OidcClient, type PkceRequest } from "./auth";
import { KV } from "./store";
import { ObsidianFS, obsidianHttp } from "./obsidian-fs";
import { bindingHost, editorHost, isNestedEditor } from "./editor";
import { PLUGIN_ID, classify, runsHere, type ClassifyOptions, type PluginOverride } from "./classify";
import { PluginReloader } from "./plugins";
import { fromHex, toHex } from "./util";

interface Settings {
  serverUrl: string;
  deviceName: string;
  vaultId: string;
  syncPluginCode: boolean;
  pluginOverrides: Record<string, PluginOverride>;
  paused: boolean;
}

const DEFAULTS: Settings = { serverUrl: "", deviceName: "", vaultId: "", syncPluginCode: false, pluginOverrides: {}, paused: false };
const REDIRECT_URI = "obsidian://obsink/oauth";
const LocalStore = { deviceId: "obsink:device-id", method: "obsink:method", oidc: "obsink:oidc", refresh: "obsink:refresh", key: "obsink:key", vaultPin: "obsink:vault-pin" };
const LABELS: Record<Status, string> = { connected: "Sync: connected", syncing: "Sync: syncing", offline: "Sync: offline", error: "Sync: error", paused: "Sync: paused" };

function colorFor(name: string): string {
  let hash2 = 0;

  for (const ctx of name) hash2 = (hash2 * 31 + ctx.charCodeAt(0)) >>> 0;

  return `hsl(${hash2 % 360}, 70%, 50%)`;
}

export default class LiveVaultSync extends Plugin {
  settings: Settings = { ...DEFAULTS };
  engine: SyncEngine | null = null;
  private store: KV | null = null;
  private statusEl: HTMLElement | null = null;
  private status: Status = "offline";
  private statusDetail: string | undefined;
  private lastRender = 0;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private activityListeners = new Set<() => void>();
  private pkce: PkceRequest | null = null;
  private tab: SyncSettingTab | null = null;
  reloader: PluginReloader | null = null;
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
    this.addCommand({ id: "restore-version", name: "Restore file to an earlier version", callback: () => void this.restoreCommand() });
    this.addCommand({ id: "restore-deleted", name: "Restore a deleted file", callback: () => this.restoreDeletedCommand() });
    this.addCommand({ id: "resolve-conflicts", name: "Resolve sync conflicts", callback: () => this.showConflicts() });
    this.addCommand({ id: "resolve-old-copies", name: "Decide on possible old copies", callback: () => this.showOldCopies() });
    this.addCommand({ id: "show-activity", name: "Show sync activity", callback: () => this.showActivity("local") });
    this.addCommand({ id: "show-audit", name: "Show shared audit log", callback: () => this.showActivity("shared") });
    this.addCommand({ id: "file-info", name: "Sync info for this file", callback: () => void this.fileInfoCommand() });
    this.addCommand({ id: "pause-sync", name: "Pause sync", callback: () => void this.pauseSync() });
    this.addCommand({ id: "resume-sync", name: "Resume sync", callback: () => void this.resumeSync() });
  }

  private registerVaultEvents(): void {
    const val = this.app.vault;

    this.registerEvent(val.on("modify", (file) => this.engine?.notifyModified(file.path)));
    this.registerEvent(val.on("create", (file5) => this.engine?.notifyCreated(file5.path)));
    this.registerEvent(val.on("delete", (file4) => this.engine?.notifyDeleted(file4.path)));
    this.registerEvent(val.on("rename", (file3, old) => this.engine?.notifyRenamed(old, file3.path)));
    this.registerEvent(
      (val as any).on("raw", (path: string) => {
        if (path.startsWith(".obsidian/")) this.engine?.notifyModified(path);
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

    this.reloader = new PluginReloader(
      this.app,
      this.manifest.id,
      () => ({ syncPluginCode: this.settings.syncPluginCode, runs: (id) => this.runsHere(id) }),
      () => this.engine,
    );

    for (const event2 of ["keydown", "pointerdown"] as const) this.registerDomEvent(document, event2, () => this.reloader?.touch(), { capture: true });

    this.statusEl = this.addStatusBarItem();
    this.statusEl.style.cursor = "pointer";
    this.registerDomEvent(this.statusEl, "click", () => this.showActivity());
    this.renderStatus();
    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.registerObsidianProtocolHandler("obsink/oauth", (params) => {
      this.finishOidcLogin(params as { code?: string; state?: string; error?: string })
        .then(() => new Notice("Logged in"))
        .catch((err) => new Notice((err as Error).message))
        .finally(() => this.tab?.display());
    });
    this.addCommands();
    this.registerEditorExtension([
      bindingHost,
      editorHost(
        () => this.engine,
        (value) => (isNestedEditor(value) ? null : value.state.field(editorInfoField, false)?.file?.path ?? null),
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
    const { excludedPlugins, ...data } = ((await this.loadData()) ?? {}) as Partial<Settings> & { excludedPlugins?: string[] };

    this.settings = { ...DEFAULTS, ...data, pluginOverrides: { ...data.pluginOverrides } };

    if (!excludedPlugins) return;

    for (const id of excludedPlugins) this.settings.pluginOverrides[id] = "off";

    await this.saveSettings();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private localGet(key: string): string | null {
    return this.app.loadLocalStorage(key) ?? null;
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

  private keyStore(): Promise<KV> {
    return KV.open(`obsink:${this.settings.vaultId}`);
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

      const tokens = { get: () => this.localGet(LocalStore.refresh), set: (val: string) => this.app.saveLocalStorage(LocalStore.refresh, val) };

      return new OidcAuth(obsidianHttp, base, client, id, this.settings.deviceName, tokens);
    }

    const kvStore4 = await this.keyStore();

    try {
      const key = await kvStore4.get<CryptoKey>("auth:key");

      return key ? new DeviceKeyAuth(obsidianHttp, base, id, key) : null;
    } finally {
      kvStore4.close();
    }
  }

  async pair(code: string): Promise<void> {
    const { deviceId, key } = await pairDevice(obsidianHttp, this.settings.serverUrl, code.trim(), this.settings.deviceName);
    const kvStore3 = await this.keyStore();

    await kvStore3.set("auth:key", key);
    kvStore3.close();
    this.app.saveLocalStorage(LocalStore.deviceId, deviceId);
    this.app.saveLocalStorage(LocalStore.method, "device_key");
    this.loginNeeded = false;
  }

  async startOidcLogin(): Promise<void> {
    const cfg = (this.authConfig ?? (await this.loadAuthConfig())).oidc;

    if (!cfg) throw new Error("this server has no OpenID Connect login");

    this.pkce = await startCodeLogin(obsidianHttp, cfg, REDIRECT_URI);
    window.open(this.pkce.url);
  }

  async finishOidcLogin(params: { code?: string; state?: string; error?: string }): Promise<void> {
    const req = this.pkce;

    this.pkce = null;

    if (!req) throw new Error("login failed: no login in progress");

    const refresh = await finishCodeLogin(obsidianHttp, req, params);

    if (this.method !== "oidc" || !this.deviceId) this.app.saveLocalStorage(LocalStore.deviceId, toHex(crypto.getRandomValues(new Uint8Array(16))));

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

    for (const key2 of Object.values(LocalStore)) this.app.saveLocalStorage(key2, null);

    const kvStore2 = await this.keyStore();

    await kvStore2.del("auth:key");
    kvStore2.close();
    this.loginNeeded = false;
    this.setStatus("offline");
  }

  /** Drops all local sync state but keeps the pairing and the passphrase. The next start uploads the whole vault again.
   *  With `pull`, synced files outside `.obsidian` go to the system trash first, so the next start downloads the server copy. */
  async resetSyncState(pull = false): Promise<void> {
    await this.stopEngine();

    if (pull) {
      const opts = this.classifyOptions();

      for (const file2 of this.app.vault.getFiles()) if (classify(file2.path, opts)) await this.app.vault.trash(file2, true);
    }

    const old = this.settings.vaultId;
    const oldKv = await this.keyStore();
    const key = await oldKv.get<CryptoKey>("auth:key");

    oldKv.close();
    this.settings.vaultId = toHex(crypto.getRandomValues(new Uint8Array(8)));
    await this.saveSettings();

    if (key) {
      const kvStore = await this.keyStore();

      await kvStore.set("auth:key", key);
      kvStore.close();
    }

    for (const db of await indexedDB.databases()) {
      if (db.name === `obsink:${old}` || db.name?.startsWith(`${old}:doc:`)) indexedDB.deleteDatabase(db.name);
    }

    await this.startEngine();
  }

  /** True when the plugin runs on this device. */
  runsHere(id: string, shared: ReadonlySet<string> = this.engine?.sharedPlugins() ?? new Set()): boolean {
    const blocked = Platform.isMobile && !!(this.app as any).plugins?.manifests?.[id]?.isDesktopOnly;

    return runsHere(id, shared, this.settings.pluginOverrides, blocked);
  }

  classifyOptions(): ClassifyOptions {
    return { pluginSync: () => this.settings.syncPluginCode, pluginRuns: (id) => this.settings.syncPluginCode && this.runsHere(id) };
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

    this.store = await KV.open(`obsink:${this.settings.vaultId}`);
    this.engine = new SyncEngine({
      "fs": new ObsidianFS(this.app),
      "kv": this.store,
      codec,
      http: obsidianHttp,
      baseUrl: this.settings.serverUrl,
      auth,
      deviceName: this.settings.deviceName,
      appVersion: this.manifest.version,
      vaultId: this.settings.vaultId,
      settings: () => this.classifyOptions(),
      pluginOverrides: () => (this.settings.syncPluginCode ? this.settings.pluginOverrides : null),
      plugins: this.reloader ?? undefined,
      confirmMassDelete: (count, total, what) => ask(this.app, `${count} of ${total} files would be deleted (${what}). Continue?`, "Delete"),
      onStatus: (str2, dir2) => this.setStatus(str2, dir2),
      onActivity: (err) => {
        if (err.kind === "conflict" && err.oldCopy) this.oldCopyNotice(err.path ?? "");
        else if (err.kind === "conflict" && err.pending) this.conflictNotice(err.path ?? "");

        this.scheduleRender();

        for (const func2 of this.activityListeners) func2();
      },
    });
    await this.engine.start();
  }

  async stopEngine(): Promise<void> {
    const err = this.engine;

    this.engine = null;
    await err?.stop();
    this.store?.close();
    this.store = null;
  }

  private setStatus(str: Status, detail?: string): void {
    this.status = str;

    if (str === "error" && detail === "log in again" && !this.loginNeeded) {
      this.loginNeeded = true;
      this.tab?.display();
    }

    this.statusDetail = detail;
    this.scheduleRender();
  }

  private scheduleRender(): void {
    if (this.renderTimer) return;

    const wait = Math.max(0, this.lastRender + 1000 - Date.now());

    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.renderStatus();
    }, wait);
  }

  private statusLabel(sum: ReturnType<SyncEngine["summary"]> | undefined): string {
    const detail = this.statusDetail;

    if (this.status === "error" && detail) return `${LABELS.error}: ${detail}`;

    if (!sum) return LABELS[this.status];

    if (this.status === "syncing" && sum.working > 0) return `Sync: syncing ${sum.working} ${sum.working === 1 ? "file" : "files"}`;

    if (this.status !== "connected") return LABELS[this.status];

    if (sum.unsynced > 0) return `Sync: ${sum.unsynced} unsynced`;

    if (!sum.lastSync) return LABELS[this.status];

    return `Sync: synced ${new Date(sum.lastSync).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }

  private statusTip(sum: ReturnType<SyncEngine["summary"]> | undefined): string {
    const tip: string[] = [];

    if (this.statusDetail) tip.push(this.statusDetail);

    try {
      tip.push(`Server: ${new URL(this.settings.serverUrl).host}`);
    } catch {}

    tip.push(`Device: ${this.settings.deviceName}`);

    if (sum) {
      tip.push(`Known files: ${sum.known}`);

      if (sum.lastError) tip.push(`Last error: ${sum.lastError.message} (${new Date(sum.lastError.time).toLocaleTimeString()})`);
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

    if (!engine) return void new Notice("Sync is not running");

    if (!engine.pendingConflicts().length) return void new Notice("No pending conflicts");

    new ConflictModal(this.app, engine).open();
  }

  private showOldCopies(): void {
    const engine = this.engine;

    if (!engine) return void new Notice("Sync is not running");

    if (!engine.pendingOldCopies().length) return void new Notice("No pending files");

    new OldCopyModal(this.app, engine).open();
  }

  private oldCopyNotice(path: string): void {
    const num2 = new Notice("", 0);

    num2.messageEl.createDiv({ text: `Possible old copy of a deleted file: ${path}` });
    num2.messageEl.createEl("button", { text: "Decide" }).addEventListener("click", () => {
      num2.hide();
      this.showOldCopies();
    });
  }

  private conflictNotice(path: string): void {
    const num = new Notice("", 0);

    num.messageEl.createDiv({ text: `Sync conflict: ${path}` });
    num.messageEl.createEl("button", { text: "Resolve" }).addEventListener("click", () => {
      num.hide();
      this.showConflicts();
    });
  }

  private showActivity(tab: "local" | "shared" = "local"): void {
    const engine = this.engine;

    if (!engine) return void new Notice("Sync is not running");

    new ActivityModal(
      this.app,
      () => engine.activity(),
      (func) => {
        this.activityListeners.add(func);

        return () => this.activityListeners.delete(func);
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
      const blobs = await engine.listBlobVersions(file.path);

      if (blobs.length) return void new BlobVersionsModal(this.app, file.path, blobs, engine).open();

      versions = await engine.listVersions(file.path);
    } catch (err5) {
      return void new Notice("Cannot list versions: " + (err5 as Error).message);
    }

    if (!versions.length) return void new Notice("No earlier versions yet");

    new RestoreModal(this.app, file.path, versions, engine).open();
  }

  private restoreDeletedCommand(): void {
    const engine = this.engine;

    if (!engine) return void new Notice("Sync is not running");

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

  constructor(app: App, private plugin: LiveVaultSync) {
    super(app, plugin);
  }

  hide(): void {
    this.offPlugins?.();
    this.offPlugins = null;
  }

  display(): void {
    const elem = this.containerEl;

    elem.empty();
    const path = this.plugin;

    this.offPlugins?.();
    this.offPlugins = null;

    new Setting(elem).setName("Server").setHeading();
    new Setting(elem).setName("Server URL").setDesc("Address of the relay server, for example https://sync.example.com").addText((time) =>
      time.setValue(path.settings.serverUrl).onChange(async (val) => {
        path.settings.serverUrl = val.trim();
        path.authConfig = null;
        await path.saveSettings();

        if (this.urlTimer) clearTimeout(this.urlTimer);

        this.urlTimer = setTimeout(() => this.loadConfig(authEl), 600);
      }),
    );
    new Setting(elem).setName("Device name").addText((time5) =>
      time5.setValue(path.settings.deviceName).onChange(async (val5) => {
        path.settings.deviceName = val5.trim();
        await path.saveSettings();
      }),
    );
    const authEl = elem.createDiv();

    this.renderAuth(authEl);

    if (!path.authConfig && path.settings.serverUrl && (!path.deviceId || path.loginNeeded)) this.loadConfig(authEl);

    if (!path.deviceId || path.loginNeeded || !path.masterKey) return;

    this.renderSync(elem);
    this.renderPlugins(elem);
    this.renderDanger(elem);
  }

  private loadConfig(authEl: HTMLElement): void {
    const path = this.plugin;

    if (!path.settings.serverUrl) return;

    path.loadAuthConfig()
      .then(() => (this.authError = ""))
      .catch((err4) => (this.authError = `Cannot read the login methods: ${(err4 as Error).message}`))
      .finally(() => this.renderAuth(authEl));
  }

  private renderAuth(elem5: HTMLElement): void {
    elem5.empty();
    const path5 = this.plugin;
    const paired = !!path5.deviceId;

    if (paired && !path5.loginNeeded) return this.renderUnlock(elem5);

    if (this.authError) elem5.createEl("p", { text: this.authError });

    const cfg = path5.authConfig;

    if (!cfg) return;

    this.renderMethods(elem5, cfg, paired);
  }

  private renderMethods(elem5: HTMLElement, cfg: AuthConfig, paired: boolean): void {
    if (!paired && cfg.methods.includes("device_key")) this.renderPairing(elem5);

    if (cfg.oidc && (!paired || this.plugin.method === "oidc")) this.renderOidc(elem5, cfg.oidc.issuer);

    if (paired) this.renderForget(elem5);
  }

  private renderPairing(elem5: HTMLElement): void {
    const path5 = this.plugin;

    new Setting(elem5).setName("Pairing code").setDesc("Printed by the server on start, or from `obsink-server pairing-code`").addText((time4) => time4.onChange((val4) => (this.pairingCode = val4)));
    new Setting(elem5).addButton((second) =>
      second.setButtonText("Pair with code").setCta().onClick(async () => {
        try {
          await path5.pair(this.pairingCode);
          new Notice("Paired");
          this.display();
        } catch (err3) {
          new Notice((err3 as Error).message);
        }
      }),
    );
  }

  private renderOidc(elem5: HTMLElement, issuer: string): void {
    const path5 = this.plugin;
    const desc = path5.loginNeeded ? "The login ended. Log in again." : "Log in at your identity provider.";

    new Setting(elem5).setName("Single sign-on").setDesc(desc).addButton((second) =>
      second.setButtonText(`Log in with ${new URL(issuer).host}`).setCta().onClick(async () => {
        try {
          await path5.startOidcLogin();
        } catch (err2) {
          new Notice((err2 as Error).message);
        }
      }),
    );
  }

  private renderForget(elem5: HTMLElement): void {
    new Setting(elem5).setName("This device").setDesc("The server refused this device.").addButton((second) =>
      second.setButtonText("Forget this device").setWarning().onClick(async () => {
        await this.plugin.forget();
        this.display();
      }),
    );
  }

  private renderUnlock(elem4: HTMLElement): void {
    const path4 = this.plugin;

    if (path4.masterKey) return;

    new Setting(elem4)
      .setName("Passphrase")
      .setDesc("Encrypts your vault. The first device sets it. The server never receives it. Losing it means losing the data.")
      .addText((time3) => {
        time3.inputEl.type = "password";
        time3.onChange((val3) => (this.passphrase = val3));
      });
    new Setting(elem4).addButton((second) =>
      second.setButtonText("Unlock and start sync").setCta().onClick(async () => {
        try {
          await path4.unlock(this.passphrase);
          await path4.startEngine();
          new Notice("Sync started");
          this.display();
        } catch (entry) {
          new Notice((entry as Error).message);
        }
      }),
    );
  }

  private renderSync(elem3: HTMLElement): void {
    const path3 = this.plugin;

    new Setting(elem3).setName("Sync").setHeading();
    const how = path3.method === "oidc" ? "Logged in with single sign-on" : "Paired with a device key";
    const device = new Setting(elem3).setName("This device").setDesc(`${how} and unlocked.`);

    void crypto.subtle.digest("SHA-256", new Uint8Array(path3.masterKey!)).then((hash) => {
      device.setDesc(`${how} and unlocked. Key fingerprint: ${toHex(new Uint8Array(hash)).slice(0, 16)}`);
    });
    device.addButton((second5) =>
      second5.setButtonText(path3.settings.paused ? "Resume sync" : "Pause sync").onClick(async () => {
        if (path3.settings.paused) await path3.resumeSync();
        else await path3.pauseSync();

        this.display();
      }),
    ).addButton((second4) =>
      second4.setButtonText("Reconnect").onClick(() => {
        if (path3.settings.paused) return;

        if (path3.engine) path3.engine.reconnectNow();
        else void path3.startEngine();
      }),
    );
  }

  private renderDanger(elem2: HTMLElement): void {
    const path2 = this.plugin;

    new Setting(elem2).setName("Danger zone").setHeading();
    new Setting(elem2)
      .setName("Reset sync state")
      .setDesc("Deletes the local sync state and uploads the whole vault again. Use this after the server data was deleted. Keeps the pairing and the passphrase.")
      .addButton((second3) =>
        second3.setButtonText("Reset sync state").setWarning().onClick(async () => {
          if (!(await ask(this.app, "Delete the local sync state and upload the whole vault again?", "Reset sync state"))) return;

          try {
            await path2.resetSyncState();
            new Notice("Sync state reset");
          } catch (event) {
            new Notice((event as Error).message);
          }

          this.display();
        }),
      );
    new Setting(elem2)
      .setName("Download vault from server")
      .setDesc("Moves the synced files of this vault to the system trash, deletes the local sync state and downloads the whole vault from the server. Use this to start a new vault from the server. Keeps the pairing and the passphrase.")
      .addButton((second2) =>
        second2.setButtonText("Download vault").setWarning().onClick(async () => {
          if (!(await ask(this.app, "Move the synced files of this vault to the system trash and download the whole vault from the server?", "Download vault"))) return;

          try {
            await path2.resetSyncState(true);
            new Notice("Downloading vault from server");
          } catch (err) {
            new Notice((err as Error).message);
          }

          this.display();
        }),
      );
    new Setting(elem2)
      .setName("Forget this device")
      .setDesc("Deletes the pairing and the passphrase from this device.")
      .addButton((bytes) =>
        bytes.setButtonText("Forget this device").setWarning().onClick(async () => {
          await path2.forget();
          this.display();
        }),
      );
  }

  private renderPluginRow(list: HTMLElement, id: string, manifest: { name: string; version: string } | undefined, shared: ReadonlySet<string>, changed: (ids: string[]) => Promise<void>): void {
    const part = this.plugin;

    new Setting(list)
      .setName(manifest ? manifest.name : id)
      .setDesc(manifest ? `${manifest.version} · ${id}` : "not installed on this device")
      .addToggle((item) =>
        item
          .setTooltip("Enabled on all devices")
          .setValue(shared.has(id))
          .onChange(async (value) => {
            if (!part.engine) return;

            const next = new Set(part.engine.sharedPlugins());

            if (value) next.add(id);
            else next.delete(id);

            await part.engine.setSharedPlugins(next);
            await changed([id]);
          }),
      )
      .addDropdown((dir) => {
        dir.selectEl.title = "On this device";
        dir.addOptions({ follow: "Follow shared", on: "Always on here", off: "Always off here" })
          .setValue(part.settings.pluginOverrides[id] ?? "follow")
          .onChange(async (val) => {
            if (val === "on" || val === "off") part.settings.pluginOverrides[id] = val;
            else delete part.settings.pluginOverrides[id];

            await part.saveSettings();
            await changed([id]);
          });
      })
      .addButton((second) =>
        second
          .setButtonText("Delete")
          .setWarning()
          .onClick(async () => {
            if (!part.engine || !(await ask(this.app, `Delete ${manifest?.name ?? id} from all devices?`, "Delete"))) return;

            await part.engine.deletePlugin(id);
            await (this.app as any).plugins?.uninstallPlugin?.(id);
            delete part.settings.pluginOverrides[id];
            await part.saveSettings();
            await changed([]);
          }),
      );
  }

  private renderPlugins(elem: HTMLElement): void {
    const part = this.plugin;

    new Setting(elem).setName("Plugins").setHeading();
    new Setting(elem)
      .setName("Install and update plugins from other devices")
      .setDesc("Off by default. When on, this device sends and receives the files of the community plugins that run on it. A device with the passphrase can then run code on this device.")
      .addToggle((time2) =>
        time2.setValue(part.settings.syncPluginCode).onChange(async (val2) => {
          part.settings.syncPluginCode = val2;
          await part.saveSettings();
          drawPlugins();
          await part.engine?.ensureSharedPlugins();
          await changed(part.engine?.remotePlugins() ?? []);
        }),
      );
    const list = elem.createDiv();
    const changed = async (ids: string[]) => {
      await part.engine?.pluginToggled(ids);
      await (this.app as any).plugins?.loadManifests?.();
      part.reloader?.refresh();
      drawPlugins();
    };
    const drawPlugins = () => {
      list.empty();

      if (!part.settings.syncPluginCode) return;

      const manifests: Record<string, { name: string; version: string }> = (this.app as any).plugins?.manifests ?? {};
      const shared = part.engine?.sharedPlugins() ?? new Set<string>();
      const ids = new Set([...Object.keys(manifests), ...(part.engine?.remotePlugins() ?? []), ...shared]);

      ids.delete(PLUGIN_ID);
      const name = (id: string) => manifests[id]?.name ?? id;

      for (const id of [...ids].sort((first, right) => name(first).localeCompare(name(right)))) this.renderPluginRow(list, id, manifests[id], shared, changed);
    };

    drawPlugins();
    const permission = (this.app as any).plugins;

    if (typeof permission?.on === "function" && typeof permission.offref === "function") {
      const ref = permission.on("changed", drawPlugins);

      this.offPlugins = () => permission.offref(ref);
    }
  }
}
