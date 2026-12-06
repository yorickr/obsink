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

  const pluginOverride = overrides[id];

  return pluginOverride === "on" || (pluginOverride !== "off" && shared.has(id));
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

export function enableTypes(...fileTypes: FileType[]): void {
  for (const fileType of fileTypes) SUPPORTED.add(fileType);
}

export function classify(rawPath: string, opts: ClassifyOptions): Classified | null {
  let path: string;

  try {
    path = normalizePath(rawPath);
  } catch {
    return null;
  }

  const classified = classifyInner(path, opts);

  return classified && SUPPORTED.has(classified.type) ? classified : null;
}

const BY_EXTENSION = new Map<string, Classified>([
  ["md", { type: "note", format: "md" }],
  ["canvas", { type: "canvas", format: "canvas" }],
  ["base", { type: "data", format: "yaml" }],
  ["yaml", { type: "data", format: "yaml" }],
  ["yml", { type: "data", format: "yaml" }],
  ["json", { type: "data", format: "json" }],
]);

const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db"]);

function classifyInner(path: string, opts: ClassifyOptions): Classified | null {
  const segs = path.split("/");
  const seg = segs[segs.length - 1];

  if (IGNORED_NAMES.has(seg) || seg.endsWith(".tmp")) return null;

  if (segs[0] === ".obsidian") return classifyConfig(path, segs, opts);

  if (segs.some((segment) => segment.startsWith("."))) return null;

  return BY_EXTENSION.get(extOf(path)) ?? { type: "blob", format: null };
}

function classifyPlugin(segs: string[], opts: ClassifyOptions): Classified | null {
  const id = segs[2];

  if (!id || segs.length < 4 || id === PLUGIN_ID) return null;

  if (segs.slice(3, -1).some((segment) => PLUGIN_SKIP_DIRS.has(segment))) return null;

  if (segs.slice(3).join("/") === "data.json") return { type: "config", format: "json" };

  return opts.pluginSync(id) ? { type: "blob", format: null } : null;
}

function classifyConfig(path: string, segs: string[], opts: ClassifyOptions): Classified | null {
  if (PER_DEVICE.has(path)) return null;

  if (segs[1] === "plugins") return classifyPlugin(segs, opts);

  const ext = extOf(path);

  if (ext === "json" && (segs.length === 2 || segs[1] === "themes")) return { type: "config", format: "json" };

  if ((segs[1] === "snippets" || segs[1] === "themes") && ext === "css") return { type: "config", format: "text" };

  return null;
}

/** A file in a plugin folder other than `data.json`: part of the plugin bundle. */
export function pluginFileOf(path: string): { id: string; file: string } | null {
  const match = /^\.obsidian\/plugins\/([^/]+)\/(.+)$/.exec(path);

  return match && match[1] !== PLUGIN_ID && match[2] !== "data.json" ? { id: match[1], file: match[2] } : null;
}

/** The plugin ID of `.obsidian/plugins/<id>/data.json`. */
export function pluginSettingsOf(path: string): string | null {
  const match = /^\.obsidian\/plugins\/([^/]+)\/data\.json$/.exec(path);

  return match && match[1] !== PLUGIN_ID ? match[1] : null;
}
