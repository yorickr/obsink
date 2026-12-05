export function normalizePath(path5: string): string {
  let text = path5.replace(/\\/g, "/").normalize("NFC");

  text = text.replace(/\/+/g, "/");

  while (text.startsWith("./")) text = text.slice(2);

  text = text.replace(/^\/+/, "").replace(/\/+$/, "");
  const segs = text.split("/");

  if (text === "" || segs.some((item) => item === "" || item === ".." || item === ".")) throw new Error(`invalid path: ${path5}`);

  return text;
}

export function foldPath(path4: string): string {
  return normalizePath(path4).toLowerCase().normalize("NFC");
}

export function extOf(path3: string): string {
  const base = path3.slice(path3.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");

  return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
}

export function dirOf(path2: string): string {
  const i = path2.lastIndexOf("/");

  return i < 0 ? "" : path2.slice(0, i);
}

export function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
