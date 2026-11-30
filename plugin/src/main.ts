import { FuzzySuggestModal, MarkdownView, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, editorInfoField, type App } from "obsidian";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { SyncEngine, type Status } from "./engine";
import { SodiumCodec, defaultKdf, deriveMasterKey, randomSalt } from "./crypto";
import { Api } from "./http";
import { KV } from "./store";
import { ObsidianFS, obsidianHttp } from "./obsidian-fs";
import { bindingHost } from "./editor";
import { b64dec, b64enc, fromHex, toHex } from "./util";

interface Settings {
  serverUrl: string;
  deviceName: string;
  vaultId: string;
  syncPluginCode: boolean;
  pinnedPlugins: string;
  paused: boolean;
}

const DEFAULTS: Settings = { serverUrl: "", deviceName: "", vaultId: "", syncPluginCode: false, pinnedPlugins: "", paused: false };
const LABELS: Record<Status, string> = { connected: "Sync: connected", syncing: "Sync: syncing", offline: "Sync: offline", error: "Sync: error", paused: "Sync: paused" };

function parsePinned(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*([^@\s]+)@(\S+)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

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
  private fetchTimer: ReturnType<typeof setTimeout> | null = null;

  async onload(): Promise<void> {
    this.settings = { ...DEFAULTS, ...(await this.loadData()) };
    if (!this.settings.vaultId) {
      this.settings.vaultId = toHex(crypto.getRandomValues(new Uint8Array(8)));
      await this.saveSettings();
    }
    if (!this.settings.deviceName) {
      this.settings.deviceName = Platform.isMobile ? "mobile" : "desktop";
      await this.saveSettings();
    }
    this.statusEl = this.addStatusBarItem();
    this.renderStatus();
    this.addSettingTab(new SyncSettingTab(this.app, this));
    this.addCommand({ id: "restore-version", name: "Restore file to an earlier version", callback: () => void this.restoreCommand() });
    this.addCommand({ id: "pause-sync", name: "Pause sync", callback: () => void this.pauseSync() });
    this.addCommand({ id: "resume-sync", name: "Resume sync", callback: () => void this.resumeSync() });
    this.registerEditorExtension([bindingHost, this.editorHost()]);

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
    this.registerEvent(this.app.metadataCache.on("resolved", () => this.scheduleAttachmentFetch()));
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!Platform.isMobile || !this.engine) return;
      if (document.visibilityState === "visible") this.engine.resume();
      else this.engine.pause();
    });

    this.app.workspace.onLayoutReady(() => void this.startEngine());
  }

  async onunload(): Promise<void> {
    await this.stopEngine();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  get token(): string | null {
    return this.app.loadLocalStorage("live-vault-sync:token") ?? null;
  }

  get masterKey(): Uint8Array | null {
    const h = this.app.loadLocalStorage("live-vault-sync:key");
    return h ? fromHex(h) : null;
  }

  async pair(code: string): Promise<void> {
    const api = new Api(obsidianHttp, this.settings.serverUrl, null);
    const r = await api.pair(code.trim(), this.settings.deviceName);
    this.app.saveLocalStorage("live-vault-sync:token", r.token);
  }

  async unlock(passphrase: string): Promise<void> {
    const api = new Api(obsidianHttp, this.settings.serverUrl, this.token);
    const vault = await api.getVault();
    let master: Uint8Array;
    if (!vault.initialized) {
      const salt = await randomSalt();
      const kdf = await defaultKdf();
      master = await deriveMasterKey(passphrase, salt, kdf);
      const codec = await SodiumCodec.create(master);
      const ok = await api.putVault({ salt: b64enc(salt), kdf, key_check: codec.makeKeyCheck() });
      if (!ok) return this.unlock(passphrase);
    } else {
      master = await deriveMasterKey(passphrase, b64dec(vault.salt!), vault.kdf!);
      const codec = await SodiumCodec.create(master);
      if (!codec.verifyKeyCheck(vault.key_check!)) throw new Error("wrong passphrase");
    }
    this.app.saveLocalStorage("live-vault-sync:key", toHex(master));
  }

  async forget(): Promise<void> {
    await this.stopEngine();
    this.app.saveLocalStorage("live-vault-sync:token", null);
    this.app.saveLocalStorage("live-vault-sync:key", null);
    this.setStatus("offline");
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
    const token = this.token;
    const master = this.masterKey;
    if (!token || !master || !this.settings.serverUrl) return;
    const codec = await SodiumCodec.create(master);
    this.kv = await KV.open(`live-vault-sync:${this.settings.vaultId}`);
    this.engine = new SyncEngine({
      fs: new ObsidianFS(this.app),
      kv: this.kv,
      codec,
      http: obsidianHttp,
      baseUrl: this.settings.serverUrl,
      token,
      deviceName: this.settings.deviceName,
      vaultId: this.settings.vaultId,
      settings: () => ({ syncPluginCode: this.settings.syncPluginCode, pinnedPlugins: parsePinned(this.settings.pinnedPlugins) }),
      onStatus: (s, d) => this.setStatus(s, d),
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
    this.renderStatus(detail);
  }

  private renderStatus(detail?: string): void {
    if (!this.statusEl) return;
    this.statusEl.setText(LABELS[this.status]);
    this.statusEl.setAttr("title", detail ?? "");
  }

  private scheduleAttachmentFetch(): void {
    if (this.fetchTimer) clearTimeout(this.fetchTimer);
    this.fetchTimer = setTimeout(() => void this.fetchAttachments(), 2000);
  }

  private async fetchAttachments(): Promise<void> {
    const e = this.engine;
    if (!e) return;
    const seen = new Set<string>();
    for (const links of Object.values(this.app.metadataCache.unresolvedLinks)) {
      for (const link of Object.keys(links)) {
        if (seen.has(link) || /\.md$/i.test(link) || !/\.[A-Za-z0-9]+$/.test(link)) continue;
        seen.add(link);
        await e.fetchBlobByLink(link).catch(() => false);
      }
    }
  }

  private editorHost() {
    const plugin = this;
    return ViewPlugin.fromClass(
      class {
        path: string | null = null;
        detach: (() => void) | null = null;
        token = 0;
        constructor(view: EditorView) {
          this.sync(view);
        }
        update(u: ViewUpdate) {
          this.sync(u.view);
        }
        sync(view: EditorView) {
          const engine = plugin.engine;
          const path = view.state.field(editorInfoField, false)?.file?.path ?? null;
          if (path === this.path && (this.detach || !engine)) return;
          if (path === this.path && this.path === null) return;
          this.teardown();
          this.path = path;
          if (!engine || !path || !path.endsWith(".md")) return;
          const t = ++this.token;
          const stillValid = () => t === this.token && view.state.field(editorInfoField, false)?.file?.path === path;
          void engine
            .attachEditor(path, view, { name: plugin.settings.deviceName, color: colorFor(plugin.settings.deviceName) }, stillValid)
            .then((d) => {
              if (t !== this.token || !d) return d?.();
              this.detach = d;
            })
            .catch(() => {});
        }
        teardown() {
          this.token++;
          this.detach?.();
          this.detach = null;
        }
        destroy() {
          this.teardown();
        }
      },
    );
  }

  private async restoreCommand(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    const engine = this.engine;
    if (!file || !engine) return void new Notice("Open a synced file first");
    let versions;
    try {
      versions = await engine.listVersions(file.path);
    } catch (e) {
      return void new Notice("Cannot list versions: " + (e as Error).message);
    }
    if (!versions.length) return void new Notice("No earlier versions yet");
    new VersionModal(this.app, versions, async (v) => {
      try {
        await engine.restoreVersion(file.path, v.upto);
        new Notice("Restored " + file.name);
      } catch (e) {
        new Notice("Restore failed: " + (e as Error).message);
      }
    }).open();
  }
}

class VersionModal extends FuzzySuggestModal<{ upto: number; created: number; size: number }> {
  constructor(app: App, private versions: { upto: number; created: number; size: number }[], private onPick: (v: { upto: number; created: number; size: number }) => void) {
    super(app);
    this.setPlaceholder("Pick a version to restore");
  }
  getItems() {
    return [...this.versions].reverse();
  }
  getItemText(v: { upto: number; created: number; size: number }): string {
    return `${new Date(v.created * 1000).toLocaleString()} (${v.size} bytes)`;
  }
  onChooseItem(v: { upto: number; created: number; size: number }): void {
    this.onPick(v);
  }
}

class SyncSettingTab extends PluginSettingTab {
  private pairingCode = "";
  private passphrase = "";

  constructor(app: App, private plugin: LiveVaultSync) {
    super(app, plugin);
  }

  display(): void {
    const el = this.containerEl;
    el.empty();
    const p = this.plugin;
    const paired = !!p.token;
    const unlocked = !!p.masterKey;

    new Setting(el).setName("Server URL").setDesc("Address of the relay server, for example https://sync.example.com").addText((t) =>
      t.setValue(p.settings.serverUrl).onChange(async (v) => {
        p.settings.serverUrl = v.trim();
        await p.saveSettings();
      }),
    );
    new Setting(el).setName("Device name").addText((t) =>
      t.setValue(p.settings.deviceName).onChange(async (v) => {
        p.settings.deviceName = v.trim();
        await p.saveSettings();
      }),
    );

    if (!paired) {
      new Setting(el).setName("Pairing code").setDesc("Printed by the server on start, or from `obsync-server pairing-code`").addText((t) => t.onChange((v) => (this.pairingCode = v)));
      new Setting(el).addButton((b) =>
        b.setButtonText("Pair this device").setCta().onClick(async () => {
          try {
            await p.pair(this.pairingCode);
            new Notice("Paired");
            this.display();
          } catch (e) {
            new Notice((e as Error).message);
          }
        }),
      );
    } else if (!unlocked) {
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
    } else {
      new Setting(el).setName("This device").setDesc("Paired and unlocked.").addButton((b) =>
        b.setButtonText("Reconnect").onClick(() => {
          if (p.settings.paused) return;
          if (p.engine) p.engine.reconnectNow();
          else void p.startEngine();
        }),
      ).addButton((b) =>
        b.setButtonText(p.settings.paused ? "Resume sync" : "Pause sync").onClick(async () => {
          if (p.settings.paused) await p.resumeSync();
          else await p.pauseSync();
          this.display();
        }),
      ).addButton((b) =>
        b.setButtonText("Forget this device").setWarning().onClick(async () => {
          await p.forget();
          this.display();
        }),
      );
    }

    new Setting(el).setName("Sync community plugin code").setDesc("Off by default. Only plugins listed below with an exact version are synced.").addToggle((t) =>
      t.setValue(p.settings.syncPluginCode).onChange(async (v) => {
        p.settings.syncPluginCode = v;
        await p.saveSettings();
      }),
    );
    new Setting(el).setName("Pinned plugin versions").setDesc("One per line as plugin-id@version").addTextArea((t) =>
      t.setValue(p.settings.pinnedPlugins).onChange(async (v) => {
        p.settings.pinnedPlugins = v;
        await p.saveSettings();
      }),
    );
  }
}
