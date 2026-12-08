import type { App, EventRef } from "obsidian";

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  isDesktopOnly?: boolean;
}

type PluginManagerMethod = "loadManifests" | "enablePlugin" | "disablePlugin" | "uninstallPlugin";

/** The calls into Obsidian that are not in its public API. */
export class ObsidianInternals {
  constructor(private app: App) {}

  private get manager(): any {
    return (this.app as any).plugins;
  }

  supports(...methods: PluginManagerMethod[]): boolean {
    const manager = this.manager;

    return !!manager && methods.every((method) => typeof manager[method] === "function");
  }

  manifests(): Record<string, PluginManifest> {
    return this.manager?.manifests ?? {};
  }

  runningIds(): string[] {
    return Object.keys(this.manager?.plugins ?? {});
  }

  isRunning(id: string): boolean {
    return !!this.manager?.plugins?.[id];
  }

  async loadManifests(): Promise<void> {
    await this.manager?.loadManifests?.();
  }

  async enable(id: string): Promise<void> {
    await this.manager.enablePlugin(id);
  }

  async disable(id: string): Promise<void> {
    await this.manager.disablePlugin(id);
  }

  async uninstall(id: string): Promise<void> {
    await this.manager?.uninstallPlugin?.(id);
  }

  /** Obsidian saves this in-memory set on each toggle. */
  setEnabledPlugins(ids: Set<string>): void {
    const enabled: Set<string> | undefined = this.manager?.enabledPlugins;

    if (!(enabled instanceof Set)) return;

    enabled.clear();

    for (const id of ids) enabled.add(id);
  }

  /** Returns the function that removes the listener, or null when Obsidian has no such event. */
  onPluginsChanged(listener: () => void): (() => void) | null {
    const manager = this.manager;

    if (typeof manager?.on !== "function" || typeof manager.offref !== "function") return null;

    const ref = manager.on("changed", listener);

    return () => manager.offref(ref);
  }

  settingsTabOpen(id: string): boolean {
    try {
      const setting = (this.app as any).setting;

      return setting?.activeTab?.id === id && !!setting.containerEl?.isConnected;
    } catch {
      return false;
    }
  }

  fullPath(path: string): string | null {
    const adapter = this.app.vault.adapter as unknown as { getFullPath?: (vaultPath: string) => string };

    return adapter.getFullPath?.(path) ?? null;
  }

  onRawChange(listener: (path: string) => void): EventRef {
    return (this.app.vault as any).on("raw", listener);
  }

  /** Returns false when Obsidian did not run the reload command. */
  reloadApp(): boolean {
    const commands = (this.app as any).commands;

    return typeof commands?.executeCommandById === "function" && !!commands.executeCommandById("app:reload");
  }
}
