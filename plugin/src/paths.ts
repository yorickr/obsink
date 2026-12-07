export function normalizePath(path: string): string {
  let normalizedPath = path.replace(/\\/g, "/").normalize("NFC");

  normalizedPath = normalizedPath.replace(/\/+/g, "/");

  while (normalizedPath.startsWith("./")) normalizedPath = normalizedPath.slice(2);

  normalizedPath = normalizedPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const segs = normalizedPath.split("/");

  if (normalizedPath === "" || segs.some((seg) => seg === "" || seg === ".." || seg === ".")) throw new Error(`invalid path: ${path}`);

  return normalizedPath;
}

export function foldPath(path: string): string {
  return normalizePath(path).toLowerCase().normalize("NFC");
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

export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");

  return i < 0 ? "" : path.slice(0, i);
}

export function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
