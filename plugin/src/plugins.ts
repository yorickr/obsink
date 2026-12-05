import { Notice, type App } from "obsidian";
import type { PluginHooks, SyncEngine } from "./engine";
import { pluginSettingsOf } from "./classify";

const CORE_CONFIG = new Set([".obsidian/core-plugins.json", ".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/hotkeys.json"]);
const SETTLE_MS = 1000;
const TAB_RETRY_MS = 2000;
const IDLE_MS = 60_000;
const LOOP_MAX = 3;
const LOOP_WINDOW_MS = 5 * 60_000;

/** Applies synced plugin and config changes to the running Obsidian. Uses internal `app.plugins` and `app.commands` calls.
 *  Each call has a feature check; without the call the user gets a "restart needed" notice. */
export class PluginReloader implements PluginHooks {
  private caught = false;
  private changedEarly = false;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private reloads = new Map<string, number[]>();
  private stuck = new Set<string>();
  private told = new Set<string>();
  private lastInput = Date.now();

  constructor(
    private app: App,
    private selfId: string,
    private settings: () => { syncPluginCode: boolean; runs(id: string): boolean },
    private engine: () => SyncEngine | null,
  ) {}

  /** Call on user input, so app reloads wait while the user works. */
  touch(): void {
    this.lastInput = Date.now();
  }

  destroy(): void {
    for (const timeout of this.timers.values()) clearTimeout(timeout);

    this.timers.clear();
  }

  private get pluginManager(): any {
    return (this.app as any).plugins;
  }

  private has(...names: string[]): boolean {
    const pluginManager = this.pluginManager;

    return !!pluginManager && names.every((name) => typeof pluginManager[name] === "function");
  }

  private running(id: string): boolean {
    return !!this.pluginManager?.plugins?.[id];
  }

  private schedule(taskKey: string, func: () => Promise<void>, millis = SETTLE_MS): void {
    const timeout = this.timers.get(taskKey);

    if (timeout) clearTimeout(timeout);

    this.timers.set(
      taskKey,
      setTimeout(() => {
        this.timers.delete(taskKey);
        func().catch((error) => {
          console.error("obsink: plugin reload failed", taskKey, error);
          this.restartNeeded(taskKey);
        });
      }, millis),
    );
  }

  private noticeOnce(noticeKey: string, message: string | DocumentFragment): void {
    if (this.told.has(noticeKey)) return;

    this.told.add(noticeKey);
    new Notice(message, 0);
  }

  private restartNeeded(what: string): void {
    this.noticeOnce("restart:" + what, `Obsink: restart Obsidian to apply the synced changes (${what}).`);
  }

  async removing(id: string): Promise<void> {
    if (id === this.selfId || !this.running(id) || !this.has("disablePlugin")) return;

    await this.pluginManager.disablePlugin(id);
  }

  bundleWritten(id: string, info: { version: string; from: string | null; update: boolean } | null): void {
    if (info) new Notice(`Obsink: ${info.update ? "updated" : "installed"} ${id} ${info.version}${info.from ? ` from ${info.from}` : ""}`);

    if (!this.caught) return void (this.changedEarly = true);

    this.schedule("bundle:" + id, () => this.applyBundle(id));
  }

  configWritten(path: string): void {
    if (!this.caught) return void (this.changedEarly = true);

    if (CORE_CONFIG.has(path)) return this.appReload();

    const id = pluginSettingsOf(path);

    if (id) this.schedule("settings:" + id, () => this.reloadSettings(id));
  }

  sharedChanged(): void {
    if (this.caught) this.refresh();
  }

  caughtUp(): void {
    if (this.caught) return;

    this.caught = true;

    if (this.changedEarly) this.runAppReload();
    else if (this.settings().syncPluginCode) this.refresh();
  }

  private async applyBundle(id: string): Promise<void> {
    if (!this.has("loadManifests", "enablePlugin", "disablePlugin")) return this.restartNeeded(id);

    await this.pluginManager.loadManifests();

    if (this.running(id)) await this.reload(id);
    else await this.syncEnabled();
  }

  /** Call after a change of the plugin sync settings. */
  refresh(): void {
    this.schedule("enabled", () => this.syncEnabled(), 0);
  }

  /** With plugin code sync on: enables the installed plugins that run here, disables the others,
   *  and writes `community-plugins.json` with the running set. With it off: does nothing. */
  private async syncEnabled(): Promise<void> {
    const settings = this.settings();

    if (!settings.syncPluginCode) return;

    if (!this.has("loadManifests", "enablePlugin", "disablePlugin")) return this.restartNeeded("community plugins");

    await this.pluginManager.loadManifests();
    const want = new Set(Object.keys(this.pluginManager.manifests ?? {}).filter((id) => id !== this.selfId && settings.runs(id)));

    await this.applyRunning(want);
    want.add(this.selfId);
    await this.engine()?.writeEnabled(want);
    this.resetEnabledSet(want);
  }

  private async applyRunning(want: Set<string>): Promise<void> {
    for (const id of want) if (!this.running(id)) await this.pluginManager.enablePlugin(id);

    for (const id of Object.keys(this.pluginManager.plugins ?? {})) if (id !== this.selfId && !want.has(id)) await this.pluginManager.disablePlugin(id);
  }

  /** Obsidian saves this in-memory set on each toggle; a stale set writes plugins that do not run here. */
  private resetEnabledSet(want: Set<string>): void {
    const enabled: Set<string> | undefined = this.pluginManager.enabledPlugins;

    if (!(enabled instanceof Set)) return;

    enabled.clear();

    for (const id of want) enabled.add(id);
  }

  private settingsTabOpen(id: string): boolean {
    try {
      const setting = (this.app as any).setting;

      return setting?.activeTab?.id === id && !!setting.containerEl?.isConnected;
    } catch {
      return false;
    }
  }

  private async reloadSettings(id: string): Promise<void> {
    if (id === this.selfId || !this.running(id)) return;

    if (this.settingsTabOpen(id)) return this.schedule("settings:" + id, () => this.reloadSettings(id), TAB_RETRY_MS);

    await this.reload(id);
  }

  /** Disables and enables a plugin, so it loads its code and `data.json` again. Stops after LOOP_MAX reloads in LOOP_WINDOW_MS. */
  private async reload(id: string): Promise<void> {
    if (this.stuck.has(id)) return;

    if (!this.has("enablePlugin", "disablePlugin")) return this.restartNeeded(id);

    const now = Date.now();
    const times = (this.reloads.get(id) ?? []).filter((time) => now - time < LOOP_WINDOW_MS);

    if (times.length >= LOOP_MAX) {
      this.stuck.add(id);

      return this.restartNeeded(id);
    }

    times.push(now);
    this.reloads.set(id, times);
    await this.pluginManager.disablePlugin(id);
    await this.pluginManager.enablePlugin(id);
  }

  private appReload(): void {
    if (document.visibilityState === "hidden" || Date.now() - this.lastInput > IDLE_MS) return this.runAppReload();

    const frag = document.createDocumentFragment();

    frag.append("Obsink: synced app settings changed. ");
    const btn = document.createElement("button");

    btn.textContent = "Reload now";
    btn.onclick = () => this.runAppReload();
    frag.append(btn);
    this.noticeOnce("app-reload", frag);
  }

  private runAppReload(): void {
    const commands = (this.app as any).commands;

    if (typeof commands?.executeCommandById === "function" && commands.executeCommandById("app:reload")) return;

    this.restartNeeded("app settings");
  }
}
