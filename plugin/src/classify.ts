import { extOf, normalizePath } from "./paths";
import type { FileType, Format } from "./models";

export const PLUGIN_ID = "live-vault-sync";

export interface ClassifyOptions {
  syncPluginCode: boolean;
  pinnedPlugins: Record<string, string>;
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
    const file = segs.slice(3).join("/");
    if (file === "data.json") return { type: "config", format: "json" };
    if (["main.js", "manifest.json", "styles.css"].includes(file) && opts.syncPluginCode && opts.pinnedPlugins[id]) {
      return { type: "blob", format: null };
    }
    return null;
  }
  if (segs.length === 2 && ext === "json") return { type: "config", format: "json" };
  if ((segs[1] === "snippets" || segs[1] === "themes") && ext === "css") return { type: "config", format: "text" };
  if (segs[1] === "themes" && ext === "json") return { type: "config", format: "json" };
  return null;
}

export function isPluginCodePath(p: string): { id: string; file: string } | null {
  const m = /^\.obsidian\/plugins\/([^/]+)\/(main\.js|manifest\.json|styles\.css)$/.exec(p);
  return m ? { id: m[1], file: m[2] } : null;
}
