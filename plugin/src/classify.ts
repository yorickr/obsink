import { Ext, extOf, normalizePath, type Allowlist } from "./paths";
import { FileType, Format } from "./models";
import { SETTINGS_FILE } from "./protocol-constants";

export const PLUGIN_ID = "obsink";
export const CONFIG_DIR = ".obsidian";

const ENABLED_PLUGINS_FILE = "community-plugins.json";

/** The plugin IDs that run on all devices. Syncs as a config file. */
export const sharedPluginsPath = (configDir: string): string => `${configDir}/obsink-plugins.json`;
/** The plugins that run on this device. Per device: Obsink writes it from the shared list and the overrides. */
export const enabledPluginsPath = (configDir: string): string => `${configDir}/${ENABLED_PLUGINS_FILE}`;

export type PluginOverride = "on" | "off";

/** True when a plugin runs on this device: "on" here, or no override and in the shared list. `blocked`: a desktop-only plugin on mobile. */
export function runsHere(
  id: string,
  shared: ReadonlySet<string>,
  overrides: Record<string, PluginOverride>,
  blocked = false,
): boolean {
  if (blocked) return false;

  const pluginOverride = overrides[id];

  return pluginOverride === "on" || (pluginOverride !== "off" && shared.has(id));
}

export const PLUGIN_FILE_MAX = 50 * 1024 * 1024;
const PLUGIN_SKIP_DIRS = new Set(["node_modules", ".git", "cache", "index"]);

export interface ClassifyOptions {
  configDir: string;
  /** Only these paths sync. */
  allowlist: Allowlist;
  /** Note, canvas and data files above this size are blobs. */
  largeFileBytes(): number;
  /** Plugin code sync is on: the bundle files of every installed plugin classify, for upload. */
  pluginSync(id: string): boolean;
  /** The plugin runs on this device: its bundle downloads and installs here. */
  pluginRuns(id: string): boolean;
}

export interface Classified {
  type: FileType;
  format: Format | null;
}

/** Names in the config folder that stay on the device. */
const PER_DEVICE = new Set(["cache", ENABLED_PLUGINS_FILE]);

/** True for a path in a hidden folder, or a hidden file. The config folder at the top level and the names
 *  that the allowlist gives are not hidden. */
export function hiddenSkipped(path: string, opts: ClassifyOptions): boolean {
  return path
    .split("/")
    .some(
      (segment, i) =>
        segment.startsWith(".") && !(i === 0 && segment === opts.configDir) && !opts.allowlist.namesHidden(segment),
    );
}

/** Matches the path against the allowlist, where `.obsidian` stands for the config folder. */
function allowed(path: string, opts: ClassifyOptions): boolean {
  const [first, ...rest] = path.split("/");

  if (rest.length && first === opts.configDir) return opts.allowlist.matches([CONFIG_DIR, ...rest].join("/"));

  if (rest.length && first === CONFIG_DIR) return false;

  return opts.allowlist.matches(path);
}

/** Without `size`, the type that the path alone gives. */
export function classify(rawPath: string, opts: ClassifyOptions, size = 0): Classified | null {
  let path: string;

  try {
    path = normalizePath(rawPath);
  } catch {
    return null;
  }

  const byPath = classifyInner(path, opts);

  if (!byPath) return null;

  const type = SIZE_LIMITED.has(byPath) && size > opts.largeFileBytes() ? FileType.Blob : byPath;

  return { type, format: formatFor(path, type) };
}

const SIZE_LIMITED = new Set<FileType>([FileType.Note, FileType.Canvas, FileType.Data]);

const BY_EXTENSION = new Map<string, FileType>([
  [Ext.Md, FileType.Note],
  [Ext.Canvas, FileType.Canvas],
  [Ext.Base, FileType.Data],
  [Ext.Yaml, FileType.Data],
  [Ext.Yml, FileType.Data],
  [Ext.Json, FileType.Data],
]);

/** True for a type change that a local edit makes. The server accepts the same changes. */
export function typeChangeAllowed(from: FileType, to: FileType): boolean {
  return (
    from !== to &&
    (from === FileType.Blob || to === FileType.Blob || (from === FileType.Data && to === FileType.Config))
  );
}

/** The format of a synced file, from its path and type. */
export function formatFor(path: string, type: FileType): Format | null {
  switch (type) {
    case FileType.Blob:
      return null;
    case FileType.Note:
      return Format.Markdown;
    case FileType.Canvas:
      return Format.Canvas;
    case FileType.Data:
      return extOf(path) === Ext.Json ? Format.Json : Format.Yaml;
    case FileType.Config:
      return extOf(path) === Ext.Css ? Format.Text : Format.Json;
  }
}

function classifyInner(path: string, opts: ClassifyOptions): FileType | null {
  if (path === `${opts.configDir}/${SETTINGS_FILE}`) return FileType.Config;

  if (!allowed(path, opts)) return null;

  const segs = path.split("/");

  if (segs.length > 1 && segs[0] === opts.configDir) return classifyConfig(path, segs, opts);

  return BY_EXTENSION.get(extOf(path)) ?? FileType.Blob;
}

function classifyPlugin(segs: string[], opts: ClassifyOptions): FileType | null {
  const id = segs[2];

  if (!id || segs.length < 4 || id === PLUGIN_ID) return null;

  if (segs.slice(3, -1).some((segment) => PLUGIN_SKIP_DIRS.has(segment))) return null;

  if (segs.slice(3).join("/") === "data.json") return FileType.Config;

  return opts.pluginSync(id) ? FileType.Blob : null;
}

function classifyConfig(path: string, segs: string[], opts: ClassifyOptions): FileType | null {
  if (segs.length === 2 && PER_DEVICE.has(segs[1])) return null;

  if (segs[1] === "plugins") return classifyPlugin(segs, opts);

  const ext = extOf(path);

  if (ext === Ext.Json && (segs.length === 2 || segs[1] === "themes")) return FileType.Config;

  if ((segs[1] === "snippets" || segs[1] === "themes") && ext === Ext.Css) return FileType.Config;

  return null;
}

/** The plugin ID and the file of a path in a plugin folder. Null for the folder of this plugin. */
function pluginPathOf(path: string, configDir: string): { id: string; file: string } | null {
  const prefix = `${configDir}/plugins/`;

  if (!path.startsWith(prefix)) return null;

  const [id, ...rest] = path.slice(prefix.length).split("/");
  const file = rest.join("/");

  return id && file && id !== PLUGIN_ID ? { id, file } : null;
}

/** A file in a plugin folder other than `data.json`: part of the plugin bundle. */
export function pluginFileOf(path: string, configDir: string): { id: string; file: string } | null {
  const found = pluginPathOf(path, configDir);

  return found && found.file !== "data.json" ? found : null;
}

/** The plugin ID of `<config folder>/plugins/<id>/data.json`. */
export function pluginSettingsOf(path: string, configDir: string): string | null {
  const found = pluginPathOf(path, configDir);

  return found?.file === "data.json" ? found.id : null;
}
