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
const LS = { deviceId: "obsink:device-id", method: "obsink:method", oidc: "obsink:oidc", refresh: "obsink:refresh", key: "obsink:key", vaultPin: "obsink:vault-pin" };
const LABELS: Record<Status, string> = { connected: "Sync: connected", syncing: "Sync: syncing", offline: "Sync: offline", error: "Sync: error", paused: "Sync: paused" };

function colorFor(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 70%, 50%)`;
}

export default class LiveVaultSync extends Plugin {
  settings: Settings = { ...DEFAULTS };
  engine: SyncEngine | null = null;
  private kv: KV | null = null;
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

  async onload(): Promise<void> {
    await this.loadSettings();
    if (!this.settings.vaultId) {
      this.settings.vaultId = toHex(crypto.getRandomValues(new Uint8Array(8)));
      await this.saveSettings();
    }
    if (!this.settings.deviceName) {
      this.settings.deviceName = Platform.isMobile ? "mobile" : "desktop";
      await this.saveSettings();
    }
    this.reloader = new PluginReloader(
      this.app,
      this.manifest.id,
      () => ({ syncPluginCode: this.settings.syncPluginCode, runs: (id) => this.runsHere(id) }),
      () => this.engine,
    );
    for (const ev of ["keydown", "pointerdown"] as const) this.registerDomEvent(document, ev, () => this.reloader?.touch(), { capture: true });
    this.statusEl = this.addStatusBarItem();
    this.statusEl.style.cursor = "pointer";
    this.registerDomEvent(this.statusEl, "click", () => this.showActivity());
    this.renderStatus();
    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.registerObsidianProtocolHandler("obsink/oauth", (params) => {
      this.finishOidcLogin(params as { code?: string; state?: string; error?: string })
        .then(() => new Notice("Logged in"))
        .catch((e) => new Notice((e as Error).message))
        .finally(() => this.tab?.display());
    });
    this.addCommand({ id: "restore-version", name: "Restore file to an earlier version", callback: () => void this.restoreCommand() });
    this.addCommand({ id: "restore-deleted", name: "Restore a deleted file", callback: () => this.restoreDeletedCommand() });
    this.addCommand({ id: "resolve-conflicts", name: "Resolve sync conflicts", callback: () => this.showConflicts() });
    this.addCommand({ id: "resolve-old-copies", name: "Decide on possible old copies", callback: () => this.showOldCopies() });
    this.addCommand({ id: "show-activity", name: "Show sync activity", callback: () => this.showActivity("local") });
    this.addCommand({ id: "show-audit", name: "Show shared audit log", callback: () => this.showActivity("shared") });
    this.addCommand({ id: "file-info", name: "Sync info for this file", callback: () => void this.fileInfoCommand() });
    this.addCommand({ id: "pause-sync", name: "Pause sync", callback: () => void this.pauseSync() });
    this.addCommand({ id: "resume-sync", name: "Resume sync", callback: () => void this.resumeSync() });
    this.registerEditorExtension([
      bindingHost,
      editorHost(
        () => this.engine,
        (v) => (isNestedEditor(v) ? null : v.state.field(editorInfoField, false)?.file?.path ?? null),
        () => ({ name: this.settings.deviceName, color: colorFor(this.settings.deviceName) }),
      ),
    ]);

    const v = this.app.vault;
    this.registerEvent(v.on("modify", (f) => this.engine?.notifyModified(f.path)));
    this.registerEvent(v.on("create", (f) => this.engine?.notifyCreated(f.path)));
    this.registerEvent(v.on("delete", (f) => this.engine?.notifyDeleted(f.path)));
    this.registerEvent(v.on("rename", (f, old) => this.engine?.notifyRenamed(old, f.path)));
    this.registerEvent(
      (v as any).on("raw", (path: string) => {
        if (path.startsWith(".obsidian/")) this.engine?.notifyModified(path);
      }),
    );
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!Platform.isMobile || !this.engine) return;
      if (document.visibilityState === "visible") this.engine.resume();
      else this.engine.pause();
    });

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

  private ls(key: string): string | null {
    return this.app.loadLocalStorage(key) ?? null;
  }

  get deviceId(): string | null {
    return this.ls(LS.deviceId);
  }

  get method(): string | null {
    return this.ls(LS.method);
  }

  get masterKey(): Uint8Array | null {
    const h = this.ls(LS.key);
    return h ? fromHex(h) : null;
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
      const client = JSON.parse(this.ls(LS.oidc) ?? "null") as OidcClient | null;
      if (!client) return null;
      const tokens = { get: () => this.ls(LS.refresh), set: (v: string) => this.app.saveLocalStorage(LS.refresh, v) };
      return new OidcAuth(obsidianHttp, base, client, id, this.settings.deviceName, tokens);
    }
    const kv = await this.keyStore();
    try {
      const key = await kv.get<CryptoKey>("auth:key");
      return key ? new DeviceKeyAuth(obsidianHttp, base, id, key) : null;
    } finally {
      kv.close();
    }
  }

  async pair(code: string): Promise<void> {
    const { deviceId, key } = await pairDevice(obsidianHttp, this.settings.serverUrl, code.trim(), this.settings.deviceName);
    const kv = await this.keyStore();
    await kv.set("auth:key", key);
    kv.close();
    this.app.saveLocalStorage(LS.deviceId, deviceId);
    this.app.saveLocalStorage(LS.method, "device_key");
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
    if (this.method !== "oidc" || !this.deviceId) this.app.saveLocalStorage(LS.deviceId, toHex(crypto.getRandomValues(new Uint8Array(16))));
    this.app.saveLocalStorage(LS.method, "oidc");
    this.app.saveLocalStorage(LS.oidc, JSON.stringify(req.client));
    this.app.saveLocalStorage(LS.refresh, refresh);
    this.loginNeeded = false;
    await (await this.makeAuth())!.session();
    if (this.masterKey) await this.startEngine();
  }

  async unlock(passphrase: string): Promise<void> {
    const auth = await this.makeAuth();
    if (!auth) throw new Error("pair or log in first");
    const api = new Api(obsidianHttp, this.settings.serverUrl, auth);
    const { master, pin } = await unlockVault(api, passphrase, this.ls(LS.vaultPin));
    this.app.saveLocalStorage(LS.vaultPin, pin);
    this.app.saveLocalStorage(LS.key, toHex(master));
  }

  async forget(): Promise<void> {
    await this.stopEngine();
    for (const k of Object.values(LS)) this.app.saveLocalStorage(k, null);
    const kv = await this.keyStore();
    await kv.del("auth:key");
    kv.close();
    this.loginNeeded = false;
    this.setStatus("offline");
  }

  /** Drops all local sync state but keeps the pairing and the passphrase. The next start uploads the whole vault again.
   *  With `pull`, synced files outside `.obsidian` go to the system trash first, so the next start downloads the server copy. */
  async resetSyncState(pull = false): Promise<void> {
    await this.stopEngine();
    if (pull) {
      const opts = this.classifyOptions();
      for (const f of this.app.vault.getFiles()) if (classify(f.path, opts)) await this.app.vault.trash(f, true);
    }
    const old = this.settings.vaultId;
    const oldKv = await this.keyStore();
    const key = await oldKv.get<CryptoKey>("auth:key");
    oldKv.close();
    this.settings.vaultId = toHex(crypto.getRandomValues(new Uint8Array(8)));
    await this.saveSettings();
    if (key) {
      const kv = await this.keyStore();
      await kv.set("auth:key", key);
      kv.close();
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
    this.kv = await KV.open(`obsink:${this.settings.vaultId}`);
    this.engine = new SyncEngine({
      fs: new ObsidianFS(this.app),
      kv: this.kv,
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
      onStatus: (s, d) => this.setStatus(s, d),
      onActivity: (e) => {
        if (e.kind === "conflict" && e.oldCopy) this.oldCopyNotice(e.path ?? "");
        else if (e.kind === "conflict" && e.pending) this.conflictNotice(e.path ?? "");
        this.scheduleRender();
        for (const fn of this.activityListeners) fn();
      },
    });
    await this.engine.start();
  }

  async stopEngine(): Promise<void> {
    const e = this.engine;
    this.engine = null;
    await e?.stop();
    this.kv?.close();
    this.kv = null;
  }

  private setStatus(s: Status, detail?: string): void {
    this.status = s;
    if (s === "error" && detail === "log in again" && !this.loginNeeded) {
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

  private renderStatus(): void {
    if (!this.statusEl) return;
    this.lastRender = Date.now();
    const detail = this.statusDetail;
    const sum = this.engine?.summary();
    let label = LABELS[this.status];
    if (this.status === "error" && detail) label = `${LABELS.error}: ${detail}`;
    else if (sum && this.status === "syncing" && sum.working > 0) label = `Sync: syncing ${sum.working} ${sum.working === 1 ? "file" : "files"}`;
    else if (sum && this.status === "connected") {
      if (sum.unsynced > 0) label = `Sync: ${sum.unsynced} unsynced`;
      else if (sum.lastSync) label = `Sync: synced ${new Date(sum.lastSync).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    }
    this.statusEl.setText(label);
    const tip: string[] = [];
    if (detail) tip.push(detail);
    try {
      tip.push(`Server: ${new URL(this.settings.serverUrl).host}`);
    } catch {}
    tip.push(`Device: ${this.settings.deviceName}`);
    if (sum) {
      tip.push(`Known files: ${sum.known}`);
      if (sum.lastError) tip.push(`Last error: ${sum.lastError.message} (${new Date(sum.lastError.time).toLocaleTimeString()})`);
    }
    this.statusEl.setAttr("title", tip.join("\n"));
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
    const n = new Notice("", 0);
    n.messageEl.createDiv({ text: `Possible old copy of a deleted file: ${path}` });
    n.messageEl.createEl("button", { text: "Decide" }).addEventListener("click", () => {
      n.hide();
      this.showOldCopies();
    });
  }

  private conflictNotice(path: string): void {
    const n = new Notice("", 0);
    n.messageEl.createDiv({ text: `Sync conflict: ${path}` });
    n.messageEl.createEl("button", { text: "Resolve" }).addEventListener("click", () => {
      n.hide();
      this.showConflicts();
    });
  }

  private showActivity(tab: "local" | "shared" = "local"): void {
    const engine = this.engine;
    if (!engine) return void new Notice("Sync is not running");
    new ActivityModal(
      this.app,
      () => engine.activity(),
      (fn) => {
        this.activityListeners.add(fn);
        return () => this.activityListeners.delete(fn);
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
    } catch (e) {
      return void new Notice("Cannot list versions: " + (e as Error).message);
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
    const el = this.containerEl;
    el.empty();
    const p = this.plugin;
    this.offPlugins?.();
    this.offPlugins = null;

    new Setting(el).setName("Server").setHeading();
    new Setting(el).setName("Server URL").setDesc("Address of the relay server, for example https://sync.example.com").addText((t) =>
      t.setValue(p.settings.serverUrl).onChange(async (v) => {
        p.settings.serverUrl = v.trim();
        p.authConfig = null;
        await p.saveSettings();
        if (this.urlTimer) clearTimeout(this.urlTimer);
        this.urlTimer = setTimeout(() => this.loadConfig(authEl), 600);
      }),
    );
    new Setting(el).setName("Device name").addText((t) =>
      t.setValue(p.settings.deviceName).onChange(async (v) => {
        p.settings.deviceName = v.trim();
        await p.saveSettings();
      }),
    );
    const authEl = el.createDiv();
    this.renderAuth(authEl);
    if (!p.authConfig && p.settings.serverUrl && (!p.deviceId || p.loginNeeded)) this.loadConfig(authEl);
    if (!p.deviceId || p.loginNeeded || !p.masterKey) return;
    this.renderSync(el);
    this.renderPlugins(el);
    this.renderDanger(el);
  }

  private loadConfig(authEl: HTMLElement): void {
    const p = this.plugin;
    if (!p.settings.serverUrl) return;
    p.loadAuthConfig()
      .then(() => (this.authError = ""))
      .catch((e) => (this.authError = `Cannot read the login methods: ${(e as Error).message}`))
      .finally(() => this.renderAuth(authEl));
  }

  private renderAuth(el: HTMLElement): void {
    el.empty();
    const p = this.plugin;
    const paired = !!p.deviceId;
    if (paired && !p.loginNeeded) return this.renderUnlock(el);
    if (this.authError) el.createEl("p", { text: this.authError });
    const cfg = p.authConfig;
    if (!cfg) return;
    if (!paired && cfg.methods.includes("device_key")) {
      new Setting(el).setName("Pairing code").setDesc("Printed by the server on start, or from `obsink-server pairing-code`").addText((t) => t.onChange((v) => (this.pairingCode = v)));
      new Setting(el).addButton((b) =>
        b.setButtonText("Pair with code").setCta().onClick(async () => {
          try {
            await p.pair(this.pairingCode);
            new Notice("Paired");
            this.display();
          } catch (e) {
            new Notice((e as Error).message);
          }
        }),
      );
    }
    if (cfg.oidc && (!paired || p.method === "oidc")) {
      const desc = p.loginNeeded ? "The login ended. Log in again." : "Log in at your identity provider.";
      new Setting(el).setName("Single sign-on").setDesc(desc).addButton((b) =>
        b.setButtonText(`Log in with ${new URL(cfg.oidc!.issuer).host}`).setCta().onClick(async () => {
          try {
            await p.startOidcLogin();
          } catch (e) {
            new Notice((e as Error).message);
          }
        }),
      );
    }
    if (paired) {
      new Setting(el).setName("This device").setDesc("The server refused this device.").addButton((b) =>
        b.setButtonText("Forget this device").setWarning().onClick(async () => {
          await p.forget();
          this.display();
        }),
      );
    }
  }

  private renderUnlock(el: HTMLElement): void {
    const p = this.plugin;
    if (p.masterKey) return;
    new Setting(el)
      .setName("Passphrase")
      .setDesc("Encrypts your vault. The first device sets it. The server never receives it. Losing it means losing the data.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.onChange((v) => (this.passphrase = v));
      });
    new Setting(el).addButton((b) =>
      b.setButtonText("Unlock and start sync").setCta().onClick(async () => {
        try {
          await p.unlock(this.passphrase);
          await p.startEngine();
          new Notice("Sync started");
          this.display();
        } catch (e) {
          new Notice((e as Error).message);
        }
      }),
    );
  }

  private renderSync(el: HTMLElement): void {
    const p = this.plugin;
    new Setting(el).setName("Sync").setHeading();
    const how = p.method === "oidc" ? "Logged in with single sign-on" : "Paired with a device key";
    const device = new Setting(el).setName("This device").setDesc(`${how} and unlocked.`);
    void crypto.subtle.digest("SHA-256", new Uint8Array(p.masterKey!)).then((h) => {
      device.setDesc(`${how} and unlocked. Key fingerprint: ${toHex(new Uint8Array(h)).slice(0, 16)}`);
    });
    device.addButton((b) =>
      b.setButtonText(p.settings.paused ? "Resume sync" : "Pause sync").onClick(async () => {
        if (p.settings.paused) await p.resumeSync();
        else await p.pauseSync();
        this.display();
      }),
    ).addButton((b) =>
      b.setButtonText("Reconnect").onClick(() => {
        if (p.settings.paused) return;
        if (p.engine) p.engine.reconnectNow();
        else void p.startEngine();
      }),
    );
  }

  private renderDanger(el: HTMLElement): void {
    const p = this.plugin;
    new Setting(el).setName("Danger zone").setHeading();
    new Setting(el)
      .setName("Reset sync state")
      .setDesc("Deletes the local sync state and uploads the whole vault again. Use this after the server data was deleted. Keeps the pairing and the passphrase.")
      .addButton((b) =>
        b.setButtonText("Reset sync state").setWarning().onClick(async () => {
          if (!(await ask(this.app, "Delete the local sync state and upload the whole vault again?", "Reset sync state"))) return;
          try {
            await p.resetSyncState();
            new Notice("Sync state reset");
          } catch (e) {
            new Notice((e as Error).message);
          }
          this.display();
        }),
      );
    new Setting(el)
      .setName("Download vault from server")
      .setDesc("Moves the synced files of this vault to the system trash, deletes the local sync state and downloads the whole vault from the server. Use this to start a new vault from the server. Keeps the pairing and the passphrase.")
      .addButton((b) =>
        b.setButtonText("Download vault").setWarning().onClick(async () => {
          if (!(await ask(this.app, "Move the synced files of this vault to the system trash and download the whole vault from the server?", "Download vault"))) return;
          try {
            await p.resetSyncState(true);
            new Notice("Downloading vault from server");
          } catch (e) {
            new Notice((e as Error).message);
          }
          this.display();
        }),
      );
    new Setting(el)
      .setName("Forget this device")
      .setDesc("Deletes the pairing and the passphrase from this device.")
      .addButton((b) =>
        b.setButtonText("Forget this device").setWarning().onClick(async () => {
          await p.forget();
          this.display();
        }),
      );
  }

  private renderPlugins(el: HTMLElement): void {
    const p = this.plugin;
    new Setting(el).setName("Plugins").setHeading();
    new Setting(el)
      .setName("Install and update plugins from other devices")
      .setDesc("Off by default. When on, this device sends and receives the files of the community plugins that run on it. A device with the passphrase can then run code on this device.")
      .addToggle((t) =>
        t.setValue(p.settings.syncPluginCode).onChange(async (v) => {
          p.settings.syncPluginCode = v;
          await p.saveSettings();
          drawPlugins();
          await p.engine?.ensureSharedPlugins();
          await changed(p.engine?.remotePlugins() ?? []);
        }),
      );
    const list = el.createDiv();
    const changed = async (ids: string[]) => {
      await p.engine?.pluginToggled(ids);
      await (this.app as any).plugins?.loadManifests?.();
      p.reloader?.refresh();
      drawPlugins();
    };
    const drawPlugins = () => {
      list.empty();
      if (!p.settings.syncPluginCode) return;
      const manifests: Record<string, { name: string; version: string }> = (this.app as any).plugins?.manifests ?? {};
      const shared = p.engine?.sharedPlugins() ?? new Set<string>();
      const ids = new Set([...Object.keys(manifests), ...(p.engine?.remotePlugins() ?? []), ...shared]);
      ids.delete(PLUGIN_ID);
      const name = (id: string) => manifests[id]?.name ?? id;
      for (const id of [...ids].sort((a, b) => name(a).localeCompare(name(b)))) {
        const m = manifests[id];
        new Setting(list)
          .setName(m ? m.name : id)
          .setDesc(m ? `${m.version} · ${id}` : "not installed on this device")
          .addToggle((t) =>
            t
              .setTooltip("Enabled on all devices")
              .setValue(shared.has(id))
              .onChange(async (v) => {
                if (!p.engine) return;
                const next = new Set(p.engine.sharedPlugins());
                if (v) next.add(id);
                else next.delete(id);
                await p.engine.setSharedPlugins(next);
                await changed([id]);
              }),
          )
          .addDropdown((d) => {
            d.selectEl.title = "On this device";
            d.addOptions({ follow: "Follow shared", on: "Always on here", off: "Always off here" })
              .setValue(p.settings.pluginOverrides[id] ?? "follow")
              .onChange(async (v) => {
                if (v === "on" || v === "off") p.settings.pluginOverrides[id] = v;
                else delete p.settings.pluginOverrides[id];
                await p.saveSettings();
                await changed([id]);
              });
          })
          .addButton((b) =>
            b
              .setButtonText("Delete")
              .setWarning()
              .onClick(async () => {
                if (!p.engine || !(await ask(this.app, `Delete ${name(id)} from all devices?`, "Delete"))) return;
                await p.engine.deletePlugin(id);
                await (this.app as any).plugins?.uninstallPlugin?.(id);
                delete p.settings.pluginOverrides[id];
                await p.saveSettings();
                await changed([]);
              }),
          );
      }
    };
    drawPlugins();
    const pm = (this.app as any).plugins;
    if (typeof pm?.on === "function" && typeof pm.offref === "function") {
      const ref = pm.on("changed", drawPlugins);
      this.offPlugins = () => pm.offref(ref);
    }
  }
}
