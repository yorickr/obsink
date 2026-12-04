import { extOf, normalizePath } from "./paths";
import type { FileType, Format } from "./models";

export const PLUGIN_ID = "obsink";

/** The plugin IDs that run on all devices. Syncs as a config file. */
export const SHARED_PLUGINS = ".obsidian/obsink-plugins.json";
/** The plugins that run on this device. Per device: Obsink writes it from the shared list and the overrides. */
export const ENABLED_PLUGINS = ".obsidian/community-plugins.json";

export type PluginOverride = "on" | "off";

/** True when a plugin runs on this device: "on" here, or no override and in the shared list. `blocked`: a desktop-only plugin on mobile. */
export function runsHere(id: string, shared: ReadonlySet<string>, overrides: Record<string, PluginOverride>, blocked = false): boolean {
  if (blocked) return false;
  const o = overrides[id];
  return o === "on" || (o !== "off" && shared.has(id));
}

export const PLUGIN_FILE_MAX = 50 * 1024 * 1024;
const PLUGIN_SKIP_DIRS = new Set(["node_modules", ".git", "cache", "index"]);

export interface ClassifyOptions {
  /** Plugin code sync is on: the bundle files of every installed plugin classify, for upload. */
  pluginSync(id: string): boolean;
  /** The plugin runs on this device: its bundle downloads and installs here. */
  pluginRuns(id: string): boolean;
}

export interface Classified {
  type: FileType;
  format: Format | null;
}

const PER_DEVICE = new Set([
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json",
  ".obsidian/workspaces.json",
  ".obsidian/cache",
  ENABLED_PLUGINS,
  ".obsidian/graph.json",
]);

const SUPPORTED: Set<FileType> = new Set<FileType>(["note", "canvas", "data", "blob", "config"]);

export function enableTypes(...t: FileType[]): void {
  for (const x of t) SUPPORTED.add(x);
}

export function classify(rawPath: string, opts: ClassifyOptions): Classified | null {
  let p: string;
  try {
    p = normalizePath(rawPath);
  } catch {
    return null;
  }
  const r = classifyInner(p, opts);
  return r && SUPPORTED.has(r.type) ? r : null;
}

function classifyInner(p: string, opts: ClassifyOptions): Classified | null {
  const segs = p.split("/");
  const name = segs[segs.length - 1];
  if (name === ".DS_Store" || name === "Thumbs.db" || name.endsWith(".tmp")) return null;
  if (segs[0] === ".obsidian") return classifyConfig(p, segs, opts);
  if (segs.some((s) => s.startsWith("."))) return null;
  switch (extOf(p)) {
    case "md":
      return { type: "note", format: "md" };
    case "canvas":
      return { type: "canvas", format: "canvas" };
    case "base":
    case "yaml":
    case "yml":
      return { type: "data", format: "yaml" };
    case "json":
      return { type: "data", format: "json" };
    default:
      return { type: "blob", format: null };
  }
}

function classifyConfig(p: string, segs: string[], opts: ClassifyOptions): Classified | null {
  if (PER_DEVICE.has(p)) return null;
  const ext = extOf(p);
  if (segs[1] === "plugins") {
    const id = segs[2];
    if (!id || segs.length < 4 || id === PLUGIN_ID) return null;
    if (segs.slice(3, -1).some((s) => PLUGIN_SKIP_DIRS.has(s))) return null;
    if (segs.slice(3).join("/") === "data.json") return { type: "config", format: "json" };
    return opts.pluginSync(id) ? { type: "blob", format: null } : null;
  }
  if (segs.length === 2 && ext === "json") return { type: "config", format: "json" };
  if ((segs[1] === "snippets" || segs[1] === "themes") && ext === "css") return { type: "config", format: "text" };
  if (segs[1] === "themes" && ext === "json") return { type: "config", format: "json" };
  return null;
}

/** A file in a plugin folder other than `data.json`: part of the plugin bundle. */
export function pluginFileOf(p: string): { id: string; file: string } | null {
  const m = /^\.obsidian\/plugins\/([^/]+)\/(.+)$/.exec(p);
  return m && m[1] !== PLUGIN_ID && m[2] !== "data.json" ? { id: m[1], file: m[2] } : null;
}

/** The plugin ID of `.obsidian/plugins/<id>/data.json`. */
export function pluginSettingsOf(p: string): string | null {
  const m = /^\.obsidian\/plugins\/([^/]+)\/data\.json$/.exec(p);
  return m && m[1] !== PLUGIN_ID ? m[1] : null;
}
