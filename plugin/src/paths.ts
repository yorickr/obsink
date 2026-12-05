export function normalizePath(path: string): string {
  let text = path.replace(/\\/g, "/").normalize("NFC");

  text = text.replace(/\/+/g, "/");

  while (text.startsWith("./")) text = text.slice(2);

  text = text.replace(/^\/+/, "").replace(/\/+$/, "");
  const segs = text.split("/");

  if (text === "" || segs.some((seg) => seg === "" || seg === ".." || seg === ".")) throw new Error(`invalid path: ${path}`);

  return text;
}

export function foldPath(path: string): string {
  return normalizePath(path).toLowerCase().normalize("NFC");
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
