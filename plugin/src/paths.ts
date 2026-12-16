export function normalizePath(path: string): string {
  let normalizedPath = path.replace(/\\/g, "/").normalize("NFC");

  normalizedPath = normalizedPath.replace(/\/+/g, "/");

  while (normalizedPath.startsWith("./")) normalizedPath = normalizedPath.slice(2);

  normalizedPath = normalizedPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const segs = normalizedPath.split("/");

  if (normalizedPath === "" || segs.some((seg) => seg === "" || seg === ".." || seg === "."))
    throw new Error(`invalid path: ${path}`);

  return normalizedPath;
}

export function foldPath(path: string): string {
  return normalizePath(path).toLowerCase().normalize("NFC");
}

export interface Allowlist {
  /** True when one pattern matches the whole path. */
  matches(path: string): boolean;
  /** True when a pattern segment that starts with `.` matches this name. */
  namesHidden(name: string): boolean;
}

/** `*` is any run of characters, `?` is one. A wildcard does not match a name that starts with `.`. */
function segmentMatches(pattern: string, name: string): boolean {
  if (name.startsWith(".") && !pattern.startsWith(".")) return false;

  const wanted = [...pattern];
  const chars = [...name];
  let at = 0;
  let next = 0;
  let star = -1;
  let from = 0;

  while (next < chars.length) {
    if (wanted[at] === "*") {
      star = at++;
      from = next;
    } else if (wanted[at] === "?" || wanted[at] === chars[next]) {
      at++;
      next++;
    } else if (star >= 0) {
      at = star + 1;
      next = ++from;
    } else {
      return false;
    }
  }

  return wanted.slice(at).every((chr) => chr === "*");
}

function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
  if (!pattern.length) return !path.length;

  const [first, ...rest] = pattern;

  if (first === "**")
    return (
      matchSegments(rest, path) || (!!path.length && !path[0].startsWith(".") && matchSegments(pattern, path.slice(1)))
    );

  return !!path.length && segmentMatches(first, path[0]) && matchSegments(rest, path.slice(1));
}

const INVALID_SEGMENTS = new Set(["", ".", ".."]);
const folded = (text: string): string => text.toLowerCase().normalize("NFC");

/** Throws on an invalid pattern. */
export function compileAllowlist(patterns: readonly string[]): Allowlist {
  const compiled = patterns.map((pattern) => {
    if (pattern.split("/").some((segment) => INVALID_SEGMENTS.has(segment)))
      throw new Error(`invalid pattern ${JSON.stringify(pattern)}`);

    return folded(pattern).split("/");
  });

  return {
    matches(path) {
      let segments: string[];

      try {
        segments = foldPath(path).split("/");
      } catch {
        return false;
      }

      return compiled.some((pattern) => matchSegments(pattern, segments));
    },
    namesHidden(name) {
      return compiled.some((pattern) =>
        pattern.some((segment) => segment.startsWith(".") && segmentMatches(segment, folded(name))),
      );
    },
  };
}

export enum Ext {
  Md = "md",
  Canvas = "canvas",
  Base = "base",
  Yaml = "yaml",
  Yml = "yml",
  Json = "json",
  Css = "css",
}

export function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");

  return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
}

/** The path without the characters that Obsidian refuses in a file name. */
export function cleanPath(path: string): string {
  return path
    .split("/")
    .map((part) => part.replace(/[*"\\<>:|?]/g, ""))
    .join("/");
}

export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");

  return i < 0 ? "" : path.slice(0, i);
}

export function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
